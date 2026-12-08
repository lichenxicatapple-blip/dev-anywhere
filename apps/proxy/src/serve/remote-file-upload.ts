import { createWriteStream, mkdirSync, openSync, statfsSync, type WriteStream } from "node:fs";
import { nanoid } from "nanoid";
import {
  ControlErrorCode,
  decodeFileStreamFrame,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import { REMOTE_UPLOAD_DIR, stageUpload } from "./upload-storage.js";
import type { RelayConnection } from "./relay-connection.js";
import type { SessionManager } from "./session-manager.js";

const UPLOAD_ACK_INTERVAL_BYTES = 256 * 1024;

interface RemoteFileUploadManagerDeps {
  relayConnection: Pick<RelayConnection, "sendRaw">;
  sessionManager: SessionManager;
  dataDir?: string;
  randomSuffix?: () => string;
}

interface ActiveUpload {
  sessionId: string;
  file: ReturnType<typeof stageUpload>;
  stream: WriteStream;
  bytes: number;
  expectedBytes?: number;
  flowControl: boolean;
  acknowledgedBytes: number;
  completed: boolean;
}

export class RemoteFileUploadManager {
  private readonly activeUploads = new Map<string, ActiveUpload>();

  constructor(private readonly deps: RemoteFileUploadManagerDeps) {}

  start(msg: ControlMessage<"remote_file_upload_stream_request">): void {
    const { uploadId, sessionId } = msg;
    if (this.activeUploads.has(uploadId)) {
      this.sendResponse({
        uploadId,
        sessionId,
        success: false,
        error: "上传流已存在",
        errorCode: ControlErrorCode.UNKNOWN,
      });
      return;
    }

    const session = this.deps.sessionManager.getSession(sessionId);
    if (!session) {
      this.sendResponse({
        uploadId,
        sessionId,
        success: false,
        error: "会话不存在",
        errorCode: ControlErrorCode.SESSION_NOT_FOUND,
      });
      return;
    }

    try {
      const dataDir = this.deps.dataDir ?? REMOTE_UPLOAD_DIR;
      mkdirSync(dataDir, { recursive: true });
      if (msg.size !== undefined) {
        const disk = statfsSync(dataDir, { bigint: true });
        let reserved = BigInt(msg.size);
        for (const upload of this.activeUploads.values()) {
          reserved += BigInt(Math.max(0, (upload.expectedBytes ?? 0) - upload.bytes));
        }
        if (reserved > disk.bavail * disk.bsize) throw new Error("开发机磁盘空间不足");
      }
      const file = stageUpload(msg, dataDir, this.deps.randomSuffix?.() ?? nanoid(6));
      const path = file.path;
      const stream = createWriteStream(file.partial, { fd: openSync(file.partial, "wx", 0o600) });
      const active: ActiveUpload = {
        sessionId,
        file,
        stream,
        bytes: 0,
        expectedBytes: msg.size,
        flowControl: msg.flowControl === true,
        acknowledgedBytes: 0,
        completed: false,
      };
      this.activeUploads.set(uploadId, active);

      stream.on("error", (err) => {
        if (this.activeUploads.get(uploadId) === active) this.fail(uploadId, err.message);
      });

      stream.on("close", () => {
        if (
          !active.completed ||
          !stream.writableFinished ||
          this.activeUploads.get(uploadId) !== active
        )
          return;
        try {
          file.publish();
        } catch (err) {
          this.fail(uploadId, err instanceof Error ? err.message : String(err));
          return;
        }
        this.activeUploads.delete(uploadId);
        this.sendResponse({
          uploadId,
          sessionId,
          success: true,
          path,
        });
        serviceLogger.info(
          { uploadId, sessionId, path, bytes: active.bytes },
          "Remote file upload completed",
        );
      });

      serviceLogger.info(
        { uploadId, sessionId, path, kind: msg.kind },
        "Remote file upload started",
      );
    } catch (err) {
      this.sendResponse({
        uploadId,
        sessionId,
        success: false,
        error: err instanceof Error ? err.message : String(err),
        errorCode: ControlErrorCode.UNKNOWN,
      });
    }
  }

  handleBinary(data: Buffer): boolean {
    const frame = decodeFileStreamFrame(data);
    if (!frame) return false;
    const active = this.activeUploads.get(frame.streamId);
    if (!active || active.completed) return true;
    const chunk = Buffer.from(frame.data);
    active.bytes += chunk.length;
    if (active.expectedBytes !== undefined && active.bytes > active.expectedBytes) {
      this.fail(frame.streamId, "接收到的文件超出声明大小");
      return true;
    }
    if (!active.flowControl) {
      active.stream.write(chunk);
      return true;
    }
    const bytes = active.bytes;
    active.stream.write(chunk, (error) => {
      if (error || this.activeUploads.get(frame.streamId) !== active) return;
      if (bytes - active.acknowledgedBytes < UPLOAD_ACK_INTERVAL_BYTES) return;
      active.acknowledgedBytes = bytes;
      this.deps.relayConnection.sendRaw(
        serializeControl({
          type: "remote_file_upload_stream_ack",
          uploadId: frame.streamId,
          bytes,
        }),
      );
    });
    return true;
  }

  complete(msg: ControlMessage<"remote_file_upload_stream_complete">): void {
    const active = this.activeUploads.get(msg.uploadId);
    if (!active || active.completed) return;
    if (active.expectedBytes !== undefined && active.bytes !== active.expectedBytes) {
      this.fail(msg.uploadId, "接收到的文件大小不一致");
      return;
    }
    active.completed = true;
    active.stream.end();
  }

  cancel(msg: ControlMessage<"remote_file_upload_stream_cancel">): void {
    const active = this.activeUploads.get(msg.uploadId);
    if (!active) return;
    this.discard(msg.uploadId, active);
    serviceLogger.info({ uploadId: msg.uploadId }, "Remote file upload canceled");
  }

  cancelAll(): void {
    for (const [uploadId, active] of this.activeUploads) this.discard(uploadId, active);
  }

  private fail(uploadId: string, error: string): void {
    const active = this.activeUploads.get(uploadId);
    if (!active) return;
    this.discard(uploadId, active);
    this.sendResponse({
      uploadId,
      sessionId: active.sessionId,
      success: false,
      error,
      errorCode: ControlErrorCode.UNKNOWN,
    });
  }

  private discard(uploadId: string, active: ActiveUpload): void {
    this.activeUploads.delete(uploadId);
    const removePartialFile = () => {
      try {
        active.file.discard();
      } catch (err) {
        serviceLogger.warn(
          { uploadId, path: active.file.partial, error: String(err) },
          "Failed to remove partial upload",
        );
      }
    };
    if (active.stream.closed) {
      removePartialFile();
      return;
    }
    active.stream.once("close", removePartialFile);
    active.stream.destroy();
  }

  private sendResponse(
    payload: Omit<ControlMessage<"remote_file_upload_stream_response">, "type">,
  ): void {
    this.deps.relayConnection.sendRaw(
      serializeControl({
        type: "remote_file_upload_stream_response",
        ...payload,
      }),
    );
  }
}
