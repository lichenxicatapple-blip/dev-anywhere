import { createHash, type Hash } from "node:crypto";
import { lstatSync, rmdirSync, unlinkSync } from "node:fs";
import { mkdir, open, statfs, type FileHandle } from "node:fs/promises";
import { receiveDirectFile, type FileUpload, type DirectFileChannel } from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import { REMOTE_UPLOAD_DIR, stageUpload } from "./upload-storage.js";

// Only a target Proxy may construct the delegation variant. Web file requests
// have a Relay binding and cannot select a delivery or a destination directory.
type Upload = { sessionId: string } & (
  | (FileUpload & { bindingId: string })
  | (Omit<FileUpload, "kind"> & {
      kind: "delegate";
      deliveryId: string;
      fileName: string;
      sha256?: string;
    })
);
export type DelegatedUpload = Extract<Upload, { kind: "delegate" }>;
type Receipt = { offset: number; path?: string };
type Source = {
  consume(write: (chunk: Uint8Array) => Promise<number>): Promise<void>;
  interrupt(): void;
};
type Session = {
  upload: Upload;
  staged: ReturnType<typeof stageUpload>;
  file?: FileHandle;
  digest?: Hash;
  offset: number;
  idle?: NodeJS.Timeout;
  writer?: { transport: "direct" | "relay"; source?: Source; done: Promise<Receipt> };
  discarding?: Promise<void>;
};

const MAX_PARTIAL_UPLOADS = 32;
const PARTIAL_IDLE_MS = 5 * 60_000;

export class UploadConflict extends Error {}
export class DelegationIntegrityError extends Error {}

// Keep the original Web key stable. A delivery and a browser binding with
// identical IDs never share a writer, reservation or committed receipt.
function uploadKey(transfer: Upload): string {
  if (transfer.kind === "delegate")
    return JSON.stringify(["delegate", transfer.deliveryId, transfer.sessionId, transfer.uploadId]);
  return JSON.stringify([transfer.bindingId, transfer.sessionId, transfer.uploadId]);
}

function staging(transfer: Upload, directory: string) {
  const suffix = createHash("sha256").update(uploadKey(transfer)).digest("base64url").slice(0, 24);
  return stageUpload(transfer, directory, suffix);
}

export class FileUploadReceiver {
  private readonly sessions = new Map<string, Session>();
  private reservedBytes = 0n;

  constructor(private readonly directory = REMOTE_UPLOAD_DIR) {}

  private find(transfer: Upload): Session | undefined {
    const session = this.sessions.get(uploadKey(transfer));
    if (session) {
      const { upload } = session;
      if (
        upload.sessionId !== transfer.sessionId ||
        upload.size !== transfer.size ||
        upload.kind !== transfer.kind ||
        upload.fileName !== transfer.fileName ||
        upload.mimeType !== transfer.mimeType ||
        (upload.kind === "delegate" &&
          transfer.kind === "delegate" &&
          upload.sha256 !== transfer.sha256)
      )
        throw new UploadConflict("上传信息不一致");
    }
    return session;
  }

  // The Relay may legitimately need more than a partial-upload lease to
  // release a single record. A pacing notice cannot claim a written offset.
  delegationThrottled(transfer: DelegatedUpload) {
    const session = this.find(transfer);
    if (session?.writer?.transport === "relay" && !session.discarding) session.idle?.refresh();
  }

  status(transfer: Upload): Receipt {
    const session = this.find(transfer);
    if (session) return { offset: session.offset };
    const { folder, path } = staging(transfer, this.directory);
    if (folder) {
      const parent = lstatSync(folder, { throwIfNoEntry: false });
      if (!parent) return { offset: 0 };
      if (!parent.isDirectory()) throw new UploadConflict("上传目录无效");
    }
    const saved = lstatSync(path, { throwIfNoEntry: false });
    if (!saved && !folder) return { offset: 0 };
    if (!saved?.isFile() || saved.size !== transfer.size)
      throw new UploadConflict("已保存的上传文件发生变化");
    return { offset: saved.size, path };
  }

  // A blackholed SCTP connection may retain its writer long after the browser
  // has closed it. Drain the in-flight write before exposing a resume offset.
  private async takeOver(session: Session): Promise<void> {
    const writer = session.writer;
    if (writer?.transport === "direct") {
      writer.source?.interrupt();
      await writer.done.catch(() => {});
    }
    // A simultaneous DELETE can already have removed the entry from the map.
    // Check this original session before treating a missing entry as offset 0.
    if (session.discarding) throw new UploadConflict("上传已取消");
  }

  async recover(transfer: Upload): Promise<Receipt> {
    const session = this.find(transfer);
    if (session) await this.takeOver(session);
    return this.status(transfer);
  }

  append(transfer: Upload, offset: number, source: Source): Promise<Receipt> {
    return this.run(transfer, offset, source);
  }

  finish(transfer: Upload): Promise<Receipt> {
    return this.run(transfer, transfer.size);
  }

  private async run(
    transfer: Upload,
    offset: number,
    source?: Source,
    transport: "direct" | "relay" = "relay",
  ): Promise<Receipt> {
    let session = this.find(transfer);
    if (transport === "relay" && session?.writer?.transport === "direct") {
      await this.takeOver(session);
      session = this.find(transfer);
    }
    if (session?.discarding) throw new UploadConflict("上传已取消");
    if (session?.writer) {
      if (!source && !session.writer.source) return session.writer.done;
      throw new UploadConflict("上传正在写入");
    }
    if (!session) {
      const receipt = this.status(transfer);
      if (receipt.path) {
        if (!source) return receipt;
        throw new UploadConflict("上传已经完成");
      }
      if (offset !== 0) throw new UploadConflict("上传偏移不一致");
      if (this.sessions.size >= MAX_PARTIAL_UPLOADS) throw new Error("开发机上传任务过多");
      session = { upload: transfer, staged: staging(transfer, this.directory), offset: 0 };
      if (transfer.kind === "delegate" && transfer.sha256) session.digest = createHash("sha256");
      this.sessions.set(uploadKey(transfer), session);
    }
    if (session.offset !== offset) throw new UploadConflict("上传偏移不一致");
    // Also cover a writer whose WebSocket stays open but silently stops delivering data.
    session.idle ??= setTimeout(() => {
      void this.discard(transfer).catch((err) =>
        serviceLogger.warn({ err }, "Failed to discard idle upload"),
      );
    }, PARTIAL_IDLE_MS).unref();
    // Own the writer before any asynchronous open/write can race a second request.
    const current = session;
    const done = Promise.resolve().then(() => this.writeOrPublish(current, source));
    session.writer = { transport, source, done };
    try {
      return await done;
    } finally {
      session.writer = undefined;
      if (!session.file) {
        clearTimeout(session.idle);
        this.sessions.delete(uploadKey(transfer));
      }
    }
  }

  private async writeOrPublish(session: Session, source?: Source): Promise<Receipt> {
    const { upload, staged } = session;
    if (!session.file) {
      await mkdir(this.directory, { recursive: true });
      const disk = await statfs(this.directory, { bigint: true });
      const bytes = BigInt(upload.size);
      if (bytes + this.reservedBytes > disk.bavail * disk.bsize)
        throw new Error("开发机磁盘空间不足");
      this.reservedBytes += bytes;
      try {
        session.file = await open(staged.partial, "wx", 0o600);
      } catch (error) {
        this.reservedBytes -= bytes;
        throw error;
      }
    }
    const file = session.file;
    if (session.discarding) throw new Error("上传已取消");
    if (source) {
      await source.consume(async (chunk) => {
        if (chunk.byteLength > upload.size - session.offset)
          throw new Error("接收到的文件超出声明大小");
        for (let cursor = 0; cursor < chunk.byteLength; ) {
          if (session.discarding) throw new Error("上传已取消");
          const { bytesWritten } = await file.write(
            chunk,
            cursor,
            chunk.byteLength - cursor,
            session.offset,
          );
          if (!bytesWritten) throw new Error("无法写入上传文件");
          // The digest belongs to the staged file, across retries and a
          // direct-to-Relay takeover, and advances only with successful writes.
          session.digest?.update(chunk.subarray(cursor, cursor + bytesWritten));
          cursor += bytesWritten;
          session.offset += bytesWritten;
          this.reservedBytes -= BigInt(bytesWritten);
          if (!session.discarding) session.idle?.refresh();
        }
        return session.offset;
      });
      return { offset: session.offset };
    }
    try {
      // A chunk ACK covers completed writes. Sync the entire file once before publication.
      try {
        if (
          upload.kind === "delegate" &&
          upload.sha256 &&
          session.digest?.digest("hex") !== upload.sha256
        )
          throw new DelegationIntegrityError("委派文件摘要验证失败");
        await file.datasync();
      } finally {
        await file.close();
      }
      if (session.discarding) throw new Error("上传已取消");
      const path = staged.publish();
      serviceLogger.info(
        { sessionId: upload.sessionId, bytes: session.offset, path },
        "Remote file upload completed",
      );
      return { offset: session.offset, path };
    } catch (error) {
      staged.discard();
      throw error;
    } finally {
      session.file = undefined;
    }
  }

  async discard(transfer: Upload): Promise<void> {
    const session = this.find(transfer);
    if (!session) return;
    if (session.discarding) return session.discarding;
    clearTimeout(session.idle);
    session.discarding = this.remove(session);
    session.writer?.source?.interrupt();
    await session.discarding;
  }

  discardBinding(bindingId: string): void {
    for (const session of this.sessions.values()) {
      if ("bindingId" in session.upload && session.upload.bindingId === bindingId) {
        void this.discard(session.upload).catch(() => {});
      }
    }
  }

  // Called only for a delivery proven not to have reached its recipient.
  // Derive the exact destination from the local scope. Never accept a path
  // from a control frame or recursively remove a directory.
  async discardDelegation(transfer: DelegatedUpload): Promise<void> {
    await this.discard(transfer);
    const { path } = this.status(transfer);
    if (!path) return;
    const { folder } = staging(transfer, this.directory);
    unlinkSync(path);
    if (folder) rmdirSync(folder);
  }

  private async remove(session: Session): Promise<void> {
    await session.writer?.done.catch(() => {});
    try {
      if (session.file) {
        this.reservedBytes -= BigInt(session.upload.size - session.offset);
        try {
          await session.file.close();
        } finally {
          session.staged.discard();
        }
      }
    } finally {
      this.sessions.delete(uploadKey(session.upload));
    }
  }

  async receive(
    channel: DirectFileChannel,
    transfer: Upload,
    observer?: { written(offset: number): void; published(path: string): void },
  ): Promise<void> {
    await this.run(
      transfer,
      0,
      {
        interrupt: () => channel.close(),
        async consume(write) {
          channel.send({ type: "ready", size: transfer.size });
          await receiveDirectFile(channel, transfer.size, async (chunk) => {
            const offset = await write(chunk);
            observer?.written(offset);
          });
        },
      },
      "direct",
    );
    const { path } = await this.run(transfer, transfer.size, undefined, "direct");
    if (path) observer?.published(path);
    // A lost receipt must never undo a successful publication.
    // Only the target needs the local path of a delegated attachment.
    channel.send(transfer.kind === "delegate" ? { type: "saved" } : { type: "saved", path });
  }
}
