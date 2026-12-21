import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Socket } from "node:net";
import type { DataChannel } from "node-datachannel";
import {
  ControlErrorCode,
  DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX,
  REMOTE_DESKTOP_INPUT_PREFIX,
  REMOTE_DESKTOP_MEDIA_PREFIX,
  DEVICE_PREVIEW_INPUT_CHANNEL_PREFIX,
  type DirectFileChannel,
  FilePeerRequestSchema,
  FilePeerTraffic,
  FileVersionConflict,
  IdSchema,
  expectFileControl,
  sendDirectFile,
  type DirectTransfer,
  type FilePeerRequest,
  type FilePeerResponse,
  type PreviewScope,
} from "@dev-anywhere/shared";
import type { DesktopChannelHandler } from "./remote-desktop/desktop-media.js";
import { nativeFileChannel } from "./native-file-channel.js";
import type { DirectPreviewChannel } from "../ipc/preview-worker-protocol.js";
import { forwardDirectInput } from "./device-preview/direct-preview-input.js";
import { forwardDirectPreview } from "./device-preview/direct-preview-media.js";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import { resolveRemoteFilePath } from "./remote-file-path.js";
import { readRemoteFileMetadata } from "./remote-file-stream.js";
import type { SessionManager } from "./session-manager.js";

export type PreviewSource = (request: DirectPreviewChannel) => Socket | undefined;

type Peer = {
  peerId: string;
  clientId: string;
  scope: PreviewScope;
  valid(): boolean;
  close(): void;
};
type Open = Extract<FilePeerRequest, { type: "open" }>;
const MAX_TRANSFERS = 8;
const GRANT_MS = 2_000;
const TRANSFER_IDLE_MS = 60_000;

/** Per-peer grants are one-use, short-lived and never addressable over HTTP.
 * Capacity accounts for both pending grants and active streams across peers. */
export class FilePeerControl {
  private load = 0;
  private media = 0;
  private inputs = 0;

  constructor(
    private readonly sessions: Pick<SessionManager, "getSession">,
    private readonly uploads: FileUploadReceiver,
    private readonly previewSource?: PreviewSource,
    private readonly desktop?: DesktopChannelHandler,
  ) {}

  attach(peer: Peer, control: DataChannel, lifetime: AbortSignal) {
    const traffic = new FilePeerTraffic();
    let retiring = false;
    let active = 0;
    const drained = () => {
      if (--active === 0 && retiring) peer.close();
    };
    const grants = new Map<string, { request: Open; timer: NodeJS.Timeout }>();
    const release = (id: string) => {
      const grant = grants.get(id);
      if (!grant) return;
      grants.delete(id);
      clearTimeout(grant.timer);
      this.load--;
      return grant.request;
    };
    lifetime.addEventListener(
      "abort",
      () => {
        for (const id of grants.keys()) release(id);
        control.close();
      },
      { once: true },
    );

    const reply = (message: FilePeerResponse) => {
      if (!peer.valid()) return;
      try {
        if (!control.isOpen() || control.bufferedAmount() > 256 * 1024) return peer.close();
        control.sendMessage(JSON.stringify(message));
        traffic.controlSent();
      } catch {
        peer.close();
      }
    };

    const handle = async (request: FilePeerRequest) => {
      const { requestId } = request;
      if (request.type === "ping") return reply({ type: "pong", requestId });
      const { sessionId } = request;
      if (request.type === "metadata") {
        const meta = readRemoteFileMetadata(this.sessions, {
          ...request,
          type: "remote_file_metadata_request",
        });
        if (
          !meta.success ||
          meta.size === undefined ||
          meta.mtimeMs === undefined ||
          !meta.mimeType
        ) {
          return reply({
            type: "error",
            requestId,
            error: meta.error ?? "读取文件失败",
            errorCode: meta.errorCode,
          });
        }
        return reply({
          type: "metadata",
          requestId,
          path: meta.path,
          mimeType: meta.mimeType,
          version: { size: meta.size, mtimeMs: meta.mtimeMs },
        });
      }
      if (!this.sessions.getSession(sessionId)) {
        return reply({
          type: "error",
          requestId,
          error: "会话不存在",
          errorCode: ControlErrorCode.SESSION_NOT_FOUND,
        });
      }
      if (request.type === "discard") {
        for (const [id, grant] of grants) {
          const transfer = grant.request.transfer;
          if (
            transfer.direction === "upload" &&
            transfer.uploadId === request.upload.uploadId &&
            grant.request.sessionId === sessionId
          )
            release(id);
        }
        await this.uploads.discard({
          ...request.upload,
          sessionId,
          bindingId: peer.scope.bindingId,
        });
        return reply({ type: "discarded", requestId });
      }
      if (this.load >= MAX_TRANSFERS) {
        return reply({
          type: "error",
          requestId,
          error: "文件直连暂不可用",
          errorCode: ControlErrorCode.STREAM_CAPACITY_EXCEEDED,
        });
      }
      const channelId = randomUUID();
      this.load++;
      grants.set(channelId, {
        request,
        timer: setTimeout(() => release(channelId), GRANT_MS).unref(),
      });
      reply({ type: "opened", requestId, channelId });
    };

    control.onMessage((frame) => {
      if (retiring || !peer.valid() || !control.isOpen()) return;
      try {
        if (typeof frame !== "string" || frame.length > 64 * 1024) return peer.close();
        const request = FilePeerRequestSchema.parse(JSON.parse(frame));
        void handle(request).catch((error: unknown) =>
          reply({
            type: "error",
            requestId: request.requestId,
            error: (error instanceof Error ? error.message : "文件请求失败").slice(0, 4096),
          }),
        );
      } catch {
        peer.close();
      }
    });

    const accept = (data: DataChannel) => {
      if (retiring || !peer.valid() || !control.isOpen()) return data.close();
      const label = data.getLabel();
      const desktop =
        label.startsWith(REMOTE_DESKTOP_INPUT_PREFIX) ||
        label.startsWith(REMOTE_DESKTOP_MEDIA_PREFIX);
      const inputPrefix = desktop
        ? REMOTE_DESKTOP_INPUT_PREFIX
        : DEVICE_PREVIEW_INPUT_CHANNEL_PREFIX;
      const mediaPrefix = desktop
        ? REMOTE_DESKTOP_MEDIA_PREFIX
        : DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX;
      const input = label.startsWith(inputPrefix);
      if (input || label.startsWith(mediaPrefix)) {
        const prefix = input ? inputPrefix : mediaPrefix;
        const leaseId = label.slice(prefix.length);
        const source = this.previewSource;
        const count = input ? "inputs" : "media";
        if (
          (desktop ? !this.desktop : !source) ||
          !IdSchema.safeParse(leaseId).success ||
          this[count] >= MAX_TRANSFERS
        )
          return data.close();
        this[count]++;
        if (!input) traffic.previews++;
        active++;
        const done = () => {
          this[count]--;
          if (!input) traffic.previews--;
          drained();
        };
        if (desktop) return this.desktop!(peer, leaseId, input, data, lifetime, done);
        const forward = input ? forwardDirectInput : forwardDirectPreview;
        forward(
          data,
          () =>
            peer.valid()
              ? source!({
                  type: input ? "serve_preview_input" : "serve_preview_media",
                  leaseId,
                  clientId: peer.clientId,
                  peerId: peer.peerId,
                  scope: peer.scope,
                })
              : undefined,
          lifetime,
          done,
        );
        return;
      }
      const request = release(label);
      if (!request) return data.close();
      active++;
      this.openTransfer(data, peer, lifetime, request, traffic, drained);
    };
    // A new ICE generation cannot use this peer's grants. Let existing files
    // and simulator streams finish before closing their shared connection.
    const retire = () => {
      retiring = true;
      for (const id of grants.keys()) release(id);
      if (!active) peer.close();
    };
    return { accept, retire };
  }

  private openTransfer(
    data: DataChannel,
    peer: Peer,
    lifetime: AbortSignal,
    { sessionId, transfer }: Open,
    traffic: FilePeerTraffic,
    drained: () => void,
  ): void {
    let closed = false;
    let channel: DirectFileChannel | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      this.load--;
      clearTimeout(idle);
      lifetime.removeEventListener("abort", close);
      channel?.close();
      data.close();
      drained();
    };
    this.load++;
    const idle = setTimeout(close, TRANSFER_IDLE_MS).unref();
    lifetime.addEventListener("abort", close, { once: true });
    data.onClosed(close);
    data.onError(close);
    data.onMessage((value) => {
      if (closed || !peer.valid()) return;
      idle.refresh();
      channel?.receive(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
    });
    const run = async () => {
      if (closed || !peer.valid()) return;
      const session = this.sessions.getSession(sessionId);
      if (!session) return close();
      channel = nativeFileChannel(
        data,
        () => {
          if (!peer.valid()) throw new Error("文件直连已断开");
          idle.refresh();
        },
        traffic,
      );
      if (transfer.direction === "upload") {
        await this.uploads.receive(channel, {
          ...transfer,
          sessionId,
          bindingId: peer.scope.bindingId,
        });
      } else {
        await sendDownload(channel, session.cwd, transfer);
      }
    };
    const start = () => {
      void run().catch((error: unknown) => {
        try {
          if (!channel) return close();
          channel.send({
            type: "error",
            message: (error instanceof Error ? error.message : "文件传输失败").slice(0, 512),
            errorCode: error instanceof FileVersionConflict ? error.errorCode : undefined,
          });
        } catch {
          close();
        }
      });
    };
    if (data.isOpen()) start();
    else data.onOpen(start);
  }
}

async function sendDownload(
  channel: DirectFileChannel,
  cwd: string,
  { path, range, version }: Extract<DirectTransfer, { direction: "download" }>,
): Promise<void> {
  // An untrusted path may refer to a FIFO. Check the actual opened file
  // without waiting for a writer or re-opening a changed pathname.
  const resolved = resolveRemoteFilePath(path, cwd);
  if (resolved !== path) throw new FileVersionConflict();
  const file = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("路径不是普通文件");
    if (
      version.size !== stat.size ||
      version.mtimeMs !== stat.mtimeMs ||
      (range && range.size !== stat.size)
    ) {
      throw new FileVersionConflict();
    }
    const size = range ? range.end - range.start + 1 : stat.size;
    channel.send({ type: "ready", size });
    const ready = expectFileControl(await channel.read(), "ready");
    if (ready.size !== size) throw new Error("接收端的文件大小不一致");
    async function* verifiedChunks() {
      if (size)
        yield* file.createReadStream({
          autoClose: false,
          start: range?.start,
          end: range?.end ?? stat.size - 1,
          highWaterMark: channel.chunkBytes,
        });
      // sendDirectFile sends finish only after exhausting the generator.
      const end = await file.stat();
      if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs || end.ctimeMs !== stat.ctimeMs) {
        // sendDirectFile closes the channel as soon as the generator fails.
        const conflict = new FileVersionConflict();
        channel.send({ type: "error", message: conflict.message, errorCode: conflict.errorCode });
        throw conflict;
      }
    }
    await sendDirectFile(channel, verifiedChunks(), size);
  } finally {
    await file.close();
  }
}
