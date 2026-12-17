import type { Request, Response } from "express";
import { nanoid } from "nanoid";
import { WebSocket, type RawData } from "ws";
import { setTimeout as delay } from "node:timers/promises";
import {
  ControlErrorCode,
  canPreviewImageAsWebp,
  isUsefulImagePreview,
  MAX_RELAY_UPLOAD_CHUNK_BYTES,
  DELEGATION_STREAM_PREFIX,
  isDelegationFileMessage,
  decodeFileStreamFrame,
  encodeFileStreamFrame,
  encodeContentDisposition,
  RelayControlSchema,
  type FileVersion,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { ControlErrorCode as ControlErrorCodeType } from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import type { DelegationFileRoutes } from "./delegation-file-routes.js";
import type { RelayRegistry } from "./registry.js";

const REMOTE_FILE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_IMAGE_TOKENS_PER_BINDING = 128;
const REMOTE_FILE_METADATA_TIMEOUT_MS = 30 * 1000;
const REMOTE_FILE_UPLOAD_RESPONSE_TIMEOUT_MS = 30_000;
const REMOTE_FILE_STREAM_IDLE_MS = 30_000;
const FILE_SOCKET_TICKET_MS = 15_000;
const FILE_SOCKET_HANDSHAKE_MS = 5_000;
const FILE_SOCKET_RECONNECT_MS = 1_000;
const FILE_SOCKET_WAIT_MS = 8_000;
const MAX_RELAY_TRANSFERS = 16;
const UPLOAD_CHUNK_BYTES = 256 * 1024;
const UPLOAD_WINDOW_BYTES = 1024 * 1024;

type RemoteFileDisposition = "inline" | "download";
type RemoteFileUploadKind = "clipboard_image" | "file";

function isHtml(path: string, mimeType?: string) {
  return (
    /\.html?$/i.test(path) ||
    /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i.test(mimeType ?? "")
  );
}

interface RemoteFileAccess {
  imageBindingId?: string;
  clientId: string;
  proxyId: string;
  sessionId: string;
  path: string;
  disposition: RemoteFileDisposition;
  version?: FileVersion;
}

interface RemoteFileToken extends RemoteFileAccess {
  token: string;
  html: boolean;
  allowArt: boolean;
  expiresAt: number;
}

type RemoteFileUrlResult =
  | {
      success: true;
      path: string;
      url: string;
      size?: number;
      mtimeMs?: number;
      previewUrl?: string;
      mimeType?: string;
      expiresAt: number;
    }
  | { success: false; path: string; error: string; errorCode?: ControlErrorCodeType };

interface PendingUrlMetadata extends RemoteFileAccess {
  requestId: string;
  timer: NodeJS.Timeout;
  resolve: (result: RemoteFileUrlResult) => void;
}

interface PendingHttpStream {
  streamId: string;
  token: RemoteFileToken;
  res: Response;
  timer: NodeJS.Timeout;
  headersSent: boolean;
  finished: boolean;
  head: boolean;
  art: boolean;
  socket: WebSocket;
  writes: Promise<void>;
  queuedWrites: number;
}

interface RemoteFileUploadToken {
  token: string;
  uploadId: string;
  bindingId: string;
  writer?: string;
  discarding?: boolean;
  clientId: string;
  proxyId: string;
  sessionId: string;
  kind: RemoteFileUploadKind;
  fileName?: string;
  mimeType: string;
  size: number;
  expiresAt: number;
}

type UploadAction = ControlMessage<"remote_file_upload_stream_request">["action"];

interface PendingHttpUpload {
  requestId: string;
  token: RemoteFileUploadToken;
  action: UploadAction;
  req: Request;
  res: Response;
  chunkSeq: number;
  finished: boolean;
  timer: NodeJS.Timeout;
  socket: WebSocket;
  sentOffset: number;
  acknowledgedOffset: number;
  releaseWindow?: () => void;
}

function uploadAction(req: Request, res: Response, size: number): UploadAction | undefined {
  switch (req.method) {
    case "GET":
    case "HEAD":
      return { type: "status", takeover: req.get("Upload-Takeover") === "direct" || undefined };
    case "DELETE":
      return { type: "discard" };
    case "POST":
      return { type: "finish" };
  }
  const header = req.get("Upload-Offset");
  const offset = Number(header);
  const length = Number(req.get("Content-Length"));
  if (length > MAX_RELAY_UPLOAD_CHUNK_BYTES) {
    res.status(413).json({ error: "上传分块过大" });
    return;
  }
  if (
    !header ||
    !/^\d+$/.test(header) ||
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > size - offset
  ) {
    res.status(400).json({ error: "上传分块范围无效" });
    return;
  }
  return { type: "append", offset, length };
}

interface RemoteFileBridgeDeps {
  delegationFiles?: DelegationFileRoutes;
  streamIdleTimeoutMs?: number;
  registry: RelayRegistry;
  logger: Logger;
}

interface FileChannel {
  control: WebSocket;
  file?: WebSocket;
  retry?: NodeJS.Timeout;
  waiters: Set<() => void>;
}

function statusForErrorCode(errorCode?: string): number {
  switch (errorCode) {
    case ControlErrorCode.OPERATION_CONFLICT:
      return 409;
    case ControlErrorCode.SESSION_NOT_FOUND:
    case ControlErrorCode.PATH_NOT_FOUND:
      return 404;
    case ControlErrorCode.INVALID_PATH:
    case ControlErrorCode.PATH_NOT_DIRECTORY:
      return 400;
    case ControlErrorCode.PATH_ACCESS_DENIED:
      return 403;
    default:
      return 500;
  }
}

export class RemoteFileBridge {
  private readonly tokens = new Map<string, RemoteFileToken>();
  private readonly uploadTokens = new Map<string, RemoteFileUploadToken>();
  private readonly pendingUrlMetadata = new Map<string, PendingUrlMetadata>();
  private readonly pendingStreams = new Map<string, PendingHttpStream>();
  private readonly waitingImages = new Map<() => void, string>();
  private readonly pendingUploads = new Map<string, PendingHttpUpload>();
  private readonly fileChannels = new Map<string, FileChannel>();
  private readonly fileTickets = new Map<
    string,
    { proxyId: string; socket: WebSocket; expiresAt: number }
  >();
  private nextRelayFileSlot = 0;
  private readonly bitsPerSecond = (() => {
    const value = Number(process.env.DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  })();

  constructor(private readonly deps: RemoteFileBridgeDeps) {
    deps.registry.onBindingCleared = (bindingId) => this.revokeImages(bindingId);
  }

  private currentBinding(access: RemoteFileAccess): boolean {
    const { clientId, imageBindingId: bindingId, proxyId } = access;
    if (!bindingId) return true;
    const socket = this.deps.registry.getClientBinding(clientId)?.ws;
    return (
      socket?.readyState === WebSocket.OPEN &&
      this.deps.registry.isCurrentClientBinding(clientId, socket, { proxyId, bindingId })
    );
  }

  private revokeImages(bindingId: string): void {
    for (const [id, token] of this.tokens) {
      if (token.imageBindingId === bindingId) this.tokens.delete(id);
    }
    for (const [id, pending] of this.pendingUrlMetadata) {
      if (pending.imageBindingId !== bindingId) continue;
      this.pendingUrlMetadata.delete(id);
      clearTimeout(pending.timer);
      pending.resolve({ success: false, path: pending.path, error: "图片授权已失效" });
    }
    for (const [cancel, scope] of this.waitingImages) {
      if (scope === bindingId) cancel();
    }
    for (const [id, pending] of this.pendingStreams) {
      if (pending.token.imageBindingId === bindingId) this.failStream(id, 410, "图片授权已失效");
    }
  }

  registerFileChannel(proxyId: string, control: WebSocket): void {
    this.fileChannels.set(proxyId, { control, waiters: new Set() });
  }

  issueFileChannel(proxyId: string, control: WebSocket): void {
    if (this.deps.registry.getProxy(proxyId) !== control || control.readyState !== WebSocket.OPEN)
      return;
    const channel = this.fileChannels.get(proxyId);
    if (channel?.control !== control) return;
    if (channel.file?.readyState === WebSocket.OPEN || channel.retry) return;
    const now = Date.now();
    for (const [ticket, pending] of this.fileTickets) {
      if (pending.expiresAt <= now || pending.proxyId === proxyId) this.fileTickets.delete(ticket);
    }
    const ticket = nanoid(32);
    this.fileTickets.set(ticket, {
      proxyId,
      socket: control,
      expiresAt: now + FILE_SOCKET_TICKET_MS,
    });
    control.send(serializeControl({ type: "remote_file_channel_response", ticket }));
    this.scheduleFileChannel(proxyId, channel, FILE_SOCKET_HANDSHAKE_MS);
  }

  private scheduleFileChannel(proxyId: string, channel: FileChannel, delayMs: number): void {
    clearTimeout(channel.retry);
    channel.retry = setTimeout(() => {
      channel.retry = undefined;
      if (this.fileChannels.get(proxyId) === channel) {
        this.issueFileChannel(proxyId, channel.control);
      }
    }, delayMs).unref();
  }

  takeFileChannelTicket(ticket: string): { proxyId: string; socket: WebSocket } | undefined {
    const pending = this.fileTickets.get(ticket);
    this.fileTickets.delete(ticket);
    if (
      !pending ||
      pending.expiresAt <= Date.now() ||
      this.deps.registry.getProxy(pending.proxyId) !== pending.socket ||
      pending.socket.readyState !== WebSocket.OPEN
    )
      return;
    return pending;
  }

  openFileChannel(proxyId: string, control: WebSocket, file: WebSocket): void {
    const channel = this.fileChannels.get(proxyId);
    if (channel?.control !== control) {
      file.terminate();
      return;
    }
    clearTimeout(channel.retry);
    channel.retry = undefined;
    const previous = channel.file;
    channel.file = file;
    this.deps.delegationFiles?.connected(control, file);
    previous?.close();
    for (const wake of channel.waiters) wake();
    this.deps.logger.info({ proxyId }, "Relay file connection opened");
    file.on("error", (err) => {
      this.deps.logger.warn(
        { proxyId, code: (err as NodeJS.ErrnoException).code },
        "Relay file connection error",
      );
      file.terminate();
    });
    file.on("close", (code) => {
      if (this.fileChannels.get(proxyId) === channel && channel.file === file) {
        channel.file = undefined;
        this.deps.logger.info({ proxyId, code }, "Relay file connection closed");
        this.scheduleFileChannel(proxyId, channel, FILE_SOCKET_RECONNECT_MS);
      }
      this.deps.delegationFiles?.disconnected(control, file);
      this.failSocketTransfers(file);
    });
    file.on("message", (data: RawData, binary: boolean) => {
      if (channel.file !== file || this.deps.registry.getProxy(proxyId) !== control) {
        file.close();
        return;
      }
      if (binary) {
        if (Buffer.isBuffer(data)) this.handleProxyBinary(proxyId, file, data);
        return;
      }
      try {
        const message = RelayControlSchema.safeParse(JSON.parse(data.toString()));
        if (!message.success) return;
        if (isDelegationFileMessage(message.data)) {
          this.deps.delegationFiles?.handle(file, message.data);
          return;
        }
        switch (message.data.type) {
          case "remote_file_stream_response":
          case "remote_file_stream_complete":
            this.handleStreamControl(proxyId, message.data);
            break;
          case "remote_file_upload_stream_response":
            this.handleUploadResponse(file, message.data);
            break;
          case "remote_file_upload_stream_ack":
            this.acknowledgeUpload(file, message.data.requestId, message.data.offset);
            break;
        }
      } catch {
        file.close();
      }
    });
  }

  private failSocketTransfers(socket: WebSocket): void {
    for (const [id, pending] of this.pendingStreams) {
      if (pending.socket === socket) this.failStream(id, 502, "文件中转连接已断开");
    }
    for (const [id, pending] of this.pendingUploads) {
      if (pending.socket === socket) this.failUpload(id, 502, "文件中转连接已断开");
    }
  }

  private async fileSocket(
    proxyId: string,
    res: Response,
    imageBindingId?: string,
  ): Promise<WebSocket | undefined> {
    const control = this.deps.registry.getProxy(proxyId);
    if (control?.readyState !== WebSocket.OPEN) {
      res.status(502).json({ error: "proxy_offline" });
      return;
    }
    const channel = this.fileChannels.get(proxyId);
    if (channel?.control !== control) {
      res.status(502).json({ error: "开发机连接已断开" });
      return;
    }
    if (channel.file?.readyState === WebSocket.OPEN) return channel.file;

    // Keep the HTTP body unread while the file socket recovers. Never enqueue it on the terminal socket.
    await new Promise<void>((resolve) => {
      const cancel = () => {
        if (!res.destroyed) res.status(410).json({ error: "图片授权已失效" });
        wake();
      };
      const wake = () => {
        clearTimeout(timer);
        this.waitingImages.delete(cancel);
        channel.waiters.delete(wake);
        res.off("close", wake);
        resolve();
      };
      const timer = setTimeout(wake, FILE_SOCKET_WAIT_MS);
      channel.waiters.add(wake);
      if (imageBindingId) this.waitingImages.set(cancel, imageBindingId);
      res.once("close", wake);
    });
    if (res.destroyed || res.writableEnded) return;
    const current = this.fileChannels.get(proxyId);
    if (current !== channel || control.readyState !== WebSocket.OPEN) {
      res.status(502).json({ error: "开发机连接已断开" });
      return;
    }
    if (current.file?.readyState === WebSocket.OPEN) return current.file;
    res.status(503).json({ error: "文件中转连接尚未恢复，请稍后重试" });
  }

  private async paceRelayFile(bytes: number): Promise<void> {
    if (this.bitsPerSecond === undefined) return;
    const now = performance.now();
    const start = Math.max(this.nextRelayFileSlot, now);
    this.nextRelayFileSlot = start + (bytes * 8000) / this.bitsPerSecond;
    if (start > now) await delay(start - now);
  }

  private acknowledgeUpload(socket: WebSocket, requestId: string, offset: number): void {
    const pending = this.pendingUploads.get(requestId);
    if (
      !pending ||
      pending.socket !== socket ||
      offset <= pending.acknowledgedOffset ||
      offset > pending.sentOffset
    )
      return;
    pending.acknowledgedOffset = offset;
    pending.timer.refresh();
    if (pending.sentOffset - offset < UPLOAD_WINDOW_BYTES) pending.releaseWindow?.();
  }

  private async forwardUpload(pending: PendingHttpUpload, data: Buffer): Promise<void> {
    const { requestId, socket } = pending;
    for (let offset = 0; offset < data.length && !pending.finished; offset += UPLOAD_CHUNK_BYTES) {
      const chunk = data.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
      await this.paceRelayFile(chunk.length);
      if (pending.finished) return;
      const frame = encodeFileStreamFrame(requestId, pending.chunkSeq++, chunk);
      pending.sentOffset += chunk.length;
      await new Promise<void>((resolve) => {
        socket.send(frame, { binary: true, compress: false }, (err) => {
          if (err) this.failUpload(requestId, 502, "文件中转连接已断开");
          resolve();
        });
      });
      if (pending.finished || pending.sentOffset - pending.acknowledgedOffset < UPLOAD_WINDOW_BYTES)
        continue;
      // Only Proxy writes grant credit. Local TCP buffering does not count.
      await new Promise<void>((resolve) => {
        pending.releaseWindow = () => {
          pending.releaseWindow = undefined;
          resolve();
        };
      });
    }
  }

  disconnectProxy(proxyId: string): void {
    const channel = this.fileChannels.get(proxyId);
    if (channel) {
      this.fileChannels.delete(proxyId);
      clearTimeout(channel.retry);
      for (const wake of channel.waiters) wake();
      channel.file?.terminate();
    }
    for (const [ticket, pending] of this.fileTickets) {
      if (pending.proxyId === proxyId) this.fileTickets.delete(ticket);
    }
    for (const [streamId, pending] of this.pendingStreams) {
      if (pending.token.proxyId === proxyId) this.failStream(streamId, 502, "开发机连接已断开");
    }
    for (const [requestId, pending] of this.pendingUploads) {
      if (pending.token.proxyId === proxyId) this.failUpload(requestId, 502, "开发机连接已断开");
    }
  }

  revokeProxy(proxyId: string): void {
    let revokedTokens = 0;
    let rejectedMetadata = 0;
    let failedStreams = 0;
    let failedUploads = 0;

    for (const [token, metadata] of this.tokens) {
      if (metadata.proxyId !== proxyId) continue;
      this.tokens.delete(token);
      revokedTokens += 1;
    }
    for (const [token, metadata] of this.uploadTokens) {
      if (metadata.proxyId !== proxyId) continue;
      this.uploadTokens.delete(token);
      revokedTokens += 1;
    }
    for (const [requestId, pending] of this.pendingUrlMetadata) {
      if (pending.proxyId !== proxyId) continue;
      this.pendingUrlMetadata.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({
        success: false,
        path: pending.path,
        error: "开发机已删除",
        errorCode: ControlErrorCode.PROXY_NOT_FOUND,
      });
      rejectedMetadata += 1;
    }
    for (const [streamId, pending] of this.pendingStreams) {
      if (pending.token.proxyId !== proxyId) continue;
      this.failStream(streamId, 410, "开发机已删除", ControlErrorCode.PROXY_NOT_FOUND);
      failedStreams += 1;
    }
    for (const [requestId, pending] of this.pendingUploads) {
      if (pending.token.proxyId !== proxyId) continue;
      this.failUpload(requestId, 410, "开发机已删除", ControlErrorCode.PROXY_NOT_FOUND);
      failedUploads += 1;
    }

    this.deps.logger.info(
      { proxyId, revokedTokens, rejectedMetadata, failedStreams, failedUploads },
      "Remote file access revoked for removed proxy",
    );
  }

  createUrl(input: RemoteFileAccess): Promise<RemoteFileUrlResult> {
    this.cleanupExpiredTokens();
    const proxyWs = this.deps.registry.getProxy(input.proxyId);
    if (!proxyWs || proxyWs.readyState !== WebSocket.OPEN) {
      return Promise.resolve({
        success: false,
        path: input.path,
        error: "当前未连接开发机",
        errorCode: ControlErrorCode.PROXY_OFFLINE,
      });
    }

    if (input.imageBindingId) {
      let count = 0;
      for (const pending of this.pendingUrlMetadata.values()) {
        if (
          pending.imageBindingId === input.imageBindingId &&
          ++count >= MAX_IMAGE_TOKENS_PER_BINDING
        ) {
          return Promise.resolve({
            success: false,
            path: input.path,
            error: "当前图片请求过多，请稍后重试",
            errorCode: ControlErrorCode.STREAM_CAPACITY_EXCEEDED,
          });
        }
      }
    }
    const requestId = nanoid(21);
    return new Promise<RemoteFileUrlResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingUrlMetadata.delete(requestId);
        resolve({
          success: false,
          path: input.path,
          error: "读取文件元数据超时",
          errorCode: ControlErrorCode.UNKNOWN,
        });
      }, REMOTE_FILE_METADATA_TIMEOUT_MS);

      this.pendingUrlMetadata.set(requestId, {
        requestId,
        imageBindingId: input.imageBindingId,
        clientId: input.clientId,
        proxyId: input.proxyId,
        sessionId: input.sessionId,
        path: input.path,
        disposition: input.disposition,
        version: input.version,
        timer,
        resolve,
      });

      proxyWs.send(
        serializeControl({
          type: "remote_file_metadata_request",
          requestId,
          sessionId: input.sessionId,
          path: input.path,
        }),
      );
      this.deps.logger.info(
        { requestId, proxyId: input.proxyId, sessionId: input.sessionId, path: input.path },
        "Remote file URL metadata requested",
      );
    });
  }

  createUploadUrl(input: {
    bindingId: string;
    uploadId: string;
    clientId: string;
    proxyId: string;
    sessionId: string;
    kind: RemoteFileUploadKind;
    fileName?: string;
    mimeType: string;
    size: number;
  }): { uploadUrl: string; expiresAt: number } {
    this.cleanupExpiredTokens();
    const token = nanoid(32);
    const expiresAt = Date.now() + REMOTE_FILE_TOKEN_TTL_MS;
    this.uploadTokens.set(token, {
      token,
      uploadId: input.uploadId,
      bindingId: input.bindingId,
      clientId: input.clientId,
      proxyId: input.proxyId,
      sessionId: input.sessionId,
      kind: input.kind,
      fileName: input.fileName,
      mimeType: input.mimeType,
      size: input.size,
      expiresAt,
    });
    return { uploadUrl: `/api/remote-uploads/${token}`, expiresAt };
  }

  async handleHttpRequest(req: Request, res: Response): Promise<void> {
    res.setHeader("X-Accel-Buffering", "no");
    const tokenValue = req.params.token;
    const token = typeof tokenValue === "string" ? this.tokens.get(tokenValue) : undefined;
    if (!token || token.expiresAt <= Date.now() || !this.currentBinding(token)) {
      if (typeof tokenValue === "string") this.tokens.delete(tokenValue);
      res.status(404).json({ error: "remote_file_url_expired" });
      return;
    }

    // Only this exact representation is addressable. Do not coerce an array
    // of duplicate query parameters, or forward encoder options from HTTP.
    const queryAt = req.originalUrl.indexOf("?");
    const art = queryAt !== -1;
    if (
      art &&
      (req.originalUrl.slice(queryAt) !== "?variant=art" ||
        !token.allowArt ||
        req.method !== "GET" ||
        req.headers.range !== undefined)
    ) {
      res.status(400).json({ error: "invalid_file_representation" });
      return;
    }
    if (token.imageBindingId && this.waitingImages.size >= MAX_RELAY_TRANSFERS) {
      res.status(503).json({ error: "当前中转文件过多，请稍后重试" });
      return;
    }
    const proxyWs = await this.fileSocket(token.proxyId, res, token.imageBindingId);
    if (!proxyWs || res.destroyed) return;
    if (
      this.tokens.get(token.token) !== token ||
      !this.currentBinding(token) ||
      token.expiresAt <= Date.now()
    ) {
      res.status(410).json({ error: "remote_file_url_expired" });
      return;
    }

    if (this.pendingStreams.size + this.pendingUploads.size >= MAX_RELAY_TRANSFERS) {
      res.status(503).json({ error: "当前中转文件过多，请稍后重试" });
      return;
    }
    const streamId = nanoid(21);
    const metadataTimer = setTimeout(() => {
      this.failStream(streamId, 504, "读取文件元数据超时");
    }, REMOTE_FILE_METADATA_TIMEOUT_MS);
    const pending: PendingHttpStream = {
      streamId,
      token,
      res,
      timer: metadataTimer,
      headersSent: false,
      finished: false,
      head: req.method === "HEAD",
      art,
      socket: proxyWs,
      writes: Promise.resolve(),
      queuedWrites: 0,
    };
    this.pendingStreams.set(streamId, pending);

    res.on("close", () => {
      if (pending.finished) return;
      pending.finished = true;
      this.pendingStreams.delete(streamId);
      clearTimeout(pending.timer);
      this.sendCancel(proxyWs, streamId);
      this.deps.logger.info({ streamId, proxyId: token.proxyId }, "Remote file HTTP stream closed");
    });

    proxyWs.send(
      serializeControl({
        type: "remote_file_stream_request",
        streamId,
        sessionId: token.sessionId,
        path: token.path,
        disposition: token.disposition,
        version: token.version,
        ...(token.imageBindingId && {
          representation: art ? ("webp95" as const) : ("original" as const),
        }),
        ...(req.method === "HEAD" ? { head: true } : {}),
        ...(req.method !== "HEAD" && req.headers.range ? { range: req.headers.range } : {}),
      }),
    );
    this.deps.logger.info(
      { streamId, proxyId: token.proxyId, sessionId: token.sessionId, path: token.path },
      "Remote file HTTP stream requested",
    );
  }

  async handleUploadHttpRequest(req: Request, res: Response): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    const key = req.params.token;
    const token = typeof key === "string" ? this.uploadTokens.get(key) : undefined;
    if (!token || token.expiresAt <= Date.now() || (token.discarding && req.method !== "DELETE")) {
      res.status(404).json({ error: "remote_file_upload_url_expired" });
      return;
    }
    const action = uploadAction(req, res, token.size);
    if (!action) return;
    if (action.type === "discard") {
      token.discarding = true;
      if (token.writer) this.failUpload(token.writer, 409, "上传已取消");
    }
    const socket = await this.fileSocket(token.proxyId, res);
    if (!socket || res.destroyed) return;
    if (
      this.uploadTokens.get(token.token) !== token ||
      (token.discarding && action.type !== "discard")
    ) {
      res.status(410).json({ error: "上传已取消" });
      return;
    }

    const writing = action.type === "append" || action.type === "finish";
    if (writing && token.writer) {
      res.status(409).json({ error: "上传正在写入" });
      return;
    }
    if (
      this.pendingStreams.size + this.pendingUploads.size >= MAX_RELAY_TRANSFERS &&
      action.type !== "discard"
    ) {
      res.status(503).json({ error: "当前中转文件过多，请稍后重试" });
      return;
    }

    const requestId = nanoid(21);
    // Only byte streams hold the HTTP writer slot. Concurrent finish retries join
    // the same publication at the Proxy and get the same receipt.
    if (action.type === "append") token.writer = requestId;
    const offset = action.type === "append" ? action.offset : 0;
    const pending: PendingHttpUpload = {
      requestId,
      token,
      action,
      req,
      res,
      socket,
      chunkSeq: 0,
      finished: false,
      sentOffset: offset,
      acknowledgedOffset: offset,
      timer: setTimeout(() => {
        this.failUpload(requestId, 504, "等待开发机确认上传进度超时");
      }, REMOTE_FILE_UPLOAD_RESPONSE_TIMEOUT_MS).unref(),
    };
    this.pendingUploads.set(requestId, pending);
    res.once("close", () => {
      if (!pending.finished) this.failUpload(requestId, 499, "上传请求已断开");
    });
    socket.send(
      serializeControl({
        type: "remote_file_upload_stream_request",
        requestId,
        uploadId: token.uploadId,
        bindingId: token.bindingId,
        sessionId: token.sessionId,
        kind: token.kind,
        fileName: token.fileName,
        mimeType: token.mimeType,
        size: token.size,
        action,
      }),
      (err) => {
        if (err) this.failUpload(requestId, 502, "文件中转连接已断开");
      },
    );
    if (action.type !== "append") return;

    // A broken HTTP connection detaches this writer only. A later GET asks the
    // receiver for the exact prefix it managed to write, even within a chunk.
    let write = Promise.resolve();
    req.on("data", (chunk: Buffer) => {
      if (pending.finished) return;
      req.pause();
      write = this.forwardUpload(pending, chunk)
        .then(() => {
          if (!pending.finished) req.resume();
        })
        .catch(() => this.failUpload(requestId, 502, "文件中转连接已断开"));
    });
    req.once("end", () => {
      void write.then(() => {
        if (pending.finished) return;
        if (pending.sentOffset !== action.offset + action.length) {
          this.failUpload(requestId, 400, "上传分块长度不一致");
          return;
        }
        socket.send(serializeControl({ type: "remote_file_upload_stream_complete", requestId }));
      });
    });
    req.once("error", () => this.failUpload(requestId, 400, "上传请求已断开"));
    req.once("close", () => {
      if (!req.complete) this.failUpload(requestId, 499, "上传请求已断开");
    });
  }

  private handleStreamControl(
    proxyId: string,
    msg: ControlMessage<"remote_file_stream_response" | "remote_file_stream_complete">,
  ): void {
    const pending = this.pendingStreams.get(msg.streamId);
    if (!pending) return;
    if (pending.token.proxyId !== proxyId) {
      this.deps.logger.warn(
        { streamId: msg.streamId, expectedProxyId: pending.token.proxyId, proxyId },
        "Remote file stream control ignored: proxy mismatch",
      );
      return;
    }

    if (msg.type === "remote_file_stream_response") {
      this.handleStreamResponse(pending, msg);
      return;
    }

    void pending.writes.then(() => {
      if (!pending.finished) this.handleStreamComplete(pending, msg);
    });
  }

  private issueUrlToken(access: RemoteFileAccess & { html: boolean; allowArt: boolean }): {
    url: string;
    previewUrl?: string;
    expiresAt: number;
  } {
    if (access.imageBindingId) {
      // Explicit opens re-stat on every click, including Blob cache hits.
      // Bound outstanding capabilities without disturbing unrelated downloads.
      const ids: string[] = [];
      for (const [id, token] of this.tokens) {
        if (token.imageBindingId === access.imageBindingId) ids.push(id);
      }
      for (const id of ids.slice(0, Math.max(0, ids.length - MAX_IMAGE_TOKENS_PER_BINDING + 1))) {
        this.tokens.delete(id);
      }
    }
    const token = nanoid(32);
    const expiresAt = Date.now() + REMOTE_FILE_TOKEN_TTL_MS;
    this.tokens.set(token, { ...access, token, expiresAt });
    const url = `/api/remote-files/${token}`;
    return { url, expiresAt, ...(access.allowArt && { previewUrl: url + "?variant=art" }) };
  }

  handleUrlMetadataResponse(
    proxyId: string,
    msg: ControlMessage<"remote_file_metadata_response">,
  ): void {
    const pending = this.pendingUrlMetadata.get(msg.requestId);
    if (!pending) return;
    if (pending.proxyId !== proxyId) {
      this.deps.logger.warn(
        { requestId: msg.requestId, expectedProxyId: pending.proxyId, proxyId },
        "Remote file metadata ignored: proxy mismatch",
      );
      return;
    }

    this.pendingUrlMetadata.delete(msg.requestId);
    clearTimeout(pending.timer);

    if (!msg.success) {
      pending.resolve({
        success: false,
        path: pending.path,
        error: msg.error ?? "读取文件失败",
        ...(msg.errorCode ? { errorCode: msg.errorCode } : {}),
      });
      return;
    }

    const html = isHtml(msg.path, msg.mimeType) || isHtml(pending.path);
    if (
      pending.version &&
      (pending.version.size !== msg.size ||
        pending.version.mtimeMs !== msg.mtimeMs ||
        ((pending.imageBindingId || html) && pending.path !== msg.path))
    ) {
      pending.resolve({
        success: false,
        path: pending.path,
        error: "文件版本已改变",
        errorCode: ControlErrorCode.OPERATION_CONFLICT,
      });
      return;
    }
    // Pin the resolved path so later seeks survive a change in the session's working directory.
    const path = msg.path;
    const { clientId, sessionId, disposition, imageBindingId } = pending;
    let version = pending.version;
    if (imageBindingId) {
      if (
        html ||
        disposition !== "inline" ||
        !this.currentBinding(pending) ||
        msg.sessionId !== sessionId ||
        msg.size === undefined ||
        msg.mtimeMs === undefined ||
        !msg.mimeType?.startsWith("image/")
      ) {
        pending.resolve({ success: false, path, error: "图片授权或元数据无效" });
        return;
      }
      version = { size: msg.size, mtimeMs: msg.mtimeMs };
    } else if (html) {
      if (msg.sessionId !== sessionId || msg.size === undefined || msg.mtimeMs === undefined) {
        pending.resolve({ success: false, path, error: "HTML 文件元数据无效" });
        return;
      }
      // An embedded fragment is cached by this exact version, even on a cold Relay GET.
      version = { size: msg.size, mtimeMs: msg.mtimeMs };
    }
    const urls = this.issueUrlToken({
      clientId,
      proxyId,
      sessionId,
      disposition: html ? "download" : disposition,
      imageBindingId,
      path,
      version,
      html,
      allowArt: !!imageBindingId && !!version && canPreviewImageAsWebp(msg.mimeType, version.size),
    });
    pending.resolve({
      success: true,
      path,
      ...urls,
      size: msg.size,
      mtimeMs: msg.mtimeMs,
      mimeType: msg.mimeType,
    });
  }

  private handleProxyBinary(proxyId: string, file: WebSocket, data: Buffer): void {
    const decoded = decodeFileStreamFrame(data);
    if (!decoded) return;
    if (decoded.streamId.startsWith(DELEGATION_STREAM_PREFIX)) {
      this.deps.delegationFiles?.binary(file, decoded, data);
      return;
    }

    const pending = this.pendingStreams.get(decoded.streamId);
    if (!pending) return;
    if (pending.token.proxyId !== proxyId) {
      this.deps.logger.warn(
        { streamId: decoded.streamId, expectedProxyId: pending.token.proxyId, proxyId },
        "Remote file stream chunk ignored: proxy mismatch",
      );
      return;
    }
    if (!pending.headersSent || pending.finished || !decoded.data.byteLength) return;

    // The Proxy can only send a bounded window. While any write waits on our
    // rate limiter or the browser, absence of more upstream data is expected.
    clearTimeout(pending.timer);
    pending.queuedWrites++;
    pending.writes = pending.writes
      .then(async () => {
        if (pending.finished || pending.res.destroyed) return;
        await this.paceRelayFile(decoded.data.byteLength);
        if (pending.finished || pending.res.destroyed) return;
        const { res } = pending;
        await new Promise<void>((resolve) => {
          let drained = false;
          let written = false;
          const finish = () => {
            res.off("drain", drain);
            res.off("close", finish);
            resolve();
          };
          const drain = () => {
            drained = true;
            if (written) finish();
          };
          res.once("close", finish);
          drained = res.write(decoded.data, (error?: Error | null) => {
            if (error) this.failStream(pending.streamId, 502, "文件流传输失败");
            written = true;
            if (drained || error) finish();
          });
          if (!drained) res.once("drain", drain);
        });
        if (pending.finished || pending.socket.readyState !== WebSocket.OPEN) return;
        pending.socket.send(
          serializeControl({
            type: "remote_file_stream_ack",
            streamId: pending.streamId,
            chunkSeq: decoded.chunkSeq,
          }),
        );
        if (--pending.queuedWrites === 0) this.watchStream(pending);
      })
      .catch(() => this.failStream(pending.streamId, 502, "文件流传输失败"));
  }

  private watchStream(pending: PendingHttpStream): void {
    pending.timer = setTimeout(() => {
      this.failStream(pending.streamId, 504, "等待开发机发送文件数据超时");
    }, this.deps.streamIdleTimeoutMs ?? REMOTE_FILE_STREAM_IDLE_MS).unref();
  }

  private handleStreamResponse(
    pending: PendingHttpStream,
    msg: ControlMessage<"remote_file_stream_response">,
  ): void {
    if (pending.headersSent) return;
    clearTimeout(pending.timer);
    if (msg.statusCode === 416) {
      pending.finished = true;
      this.pendingStreams.delete(pending.streamId);
      pending.res.status(416);
      pending.res.setHeader("Accept-Ranges", "bytes");
      if (msg.contentRange) pending.res.setHeader("Content-Range", msg.contentRange);
      pending.res.setHeader("Content-Length", "0");
      pending.res.setHeader("Cache-Control", "no-store");
      pending.res.end();
      return;
    }
    if (!msg.success) {
      this.failStream(
        pending.streamId,
        statusForErrorCode(msg.errorCode),
        msg.error ?? "读取文件失败",
        msg.errorCode,
      );
      return;
    }

    if (!msg.statusCode) {
      this.failStream(pending.streamId, 502, "文件下载响应无效");
      return;
    }
    try {
      if (
        pending.token.html &&
        (msg.sessionId !== pending.token.sessionId ||
          msg.path !== pending.token.path ||
          (msg.statusCode === 200 && msg.size !== pending.token.version?.size))
      ) {
        this.failStream(pending.streamId, 502, "HTML 响应与请求不匹配");
        return;
      }
      if (pending.token.imageBindingId) {
        const representation = msg.actualRepresentation;
        if (
          !representation ||
          msg.sessionId !== pending.token.sessionId ||
          msg.path !== pending.token.path ||
          msg.size === undefined ||
          (pending.art && msg.statusCode !== 200) ||
          (representation === "webp95" &&
            (!pending.art ||
              msg.mimeType !== "image/webp" ||
              !isUsefulImagePreview(pending.token.version?.size ?? 0, msg.size))) ||
          (representation === "original" &&
            msg.statusCode === 200 &&
            msg.size !== pending.token.version?.size)
        ) {
          this.failStream(pending.streamId, 502, "图片响应与请求不匹配");
          return;
        }
        pending.res.setHeader("X-File-Representation", representation);
      }
      pending.res.status(msg.statusCode);
      pending.res.setHeader("Accept-Ranges", pending.art ? "none" : "bytes");
      if (msg.statusCode === 206 && msg.contentRange) {
        pending.res.setHeader("Content-Range", msg.contentRange);
      }
      // Never serve an executable document on the Relay origin, even if the
      // stream MIME differs from metadata or the client requested inline.
      const html =
        pending.token.html || isHtml(msg.path ?? "", msg.mimeType) || isHtml(msg.fileName ?? "");
      if (html) {
        pending.res.setHeader(
          "Content-Security-Policy",
          "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        );
      }
      pending.res.setHeader("Content-Type", msg.mimeType ?? "application/octet-stream");
      pending.res.setHeader("Cache-Control", "no-store");
      pending.res.setHeader("X-Content-Type-Options", "nosniff");
      if (msg.size !== undefined) {
        pending.res.setHeader("Content-Length", String(msg.size));
      }
      pending.res.setHeader(
        "Content-Disposition",
        encodeContentDisposition(
          html ? "download" : pending.token.disposition,
          msg.fileName ?? "download",
        ),
      );
      pending.res.flushHeaders();
      pending.headersSent = true;
      if (pending.head) {
        pending.finished = true;
        this.pendingStreams.delete(pending.streamId);
        pending.res.end();
      } else {
        this.watchStream(pending);
      }
    } catch (error) {
      pending.headersSent = pending.res.headersSent;
      this.deps.logger.error(
        { err: error, streamId: pending.streamId, fileName: msg.fileName },
        "Remote file response headers rejected",
      );
      this.failStream(pending.streamId, 500, "文件下载响应无效");
    }
  }

  private handleStreamComplete(
    pending: PendingHttpStream,
    msg: ControlMessage<"remote_file_stream_complete">,
  ): void {
    clearTimeout(pending.timer);
    pending.finished = true;
    this.pendingStreams.delete(pending.streamId);
    if (!msg.success) {
      if (!pending.headersSent) {
        this.writeJsonError(
          pending.res,
          statusForErrorCode(msg.errorCode),
          msg.error ?? "读取文件失败",
          msg.errorCode,
        );
      } else {
        pending.res.destroy(new Error(msg.error ?? "Remote file stream failed"));
      }
      return;
    }
    pending.res.end();
  }

  private releaseUpload(pending: PendingHttpUpload): void {
    pending.finished = true;
    this.pendingUploads.delete(pending.requestId);
    if (pending.token.writer === pending.requestId) pending.token.writer = undefined;
    clearTimeout(pending.timer);
    pending.releaseWindow?.();
    if (!pending.req.complete) pending.req.resume();
  }

  private handleUploadResponse(
    socket: WebSocket,
    msg: ControlMessage<"remote_file_upload_stream_response">,
  ): void {
    const pending = this.pendingUploads.get(msg.requestId);
    if (!pending || pending.socket !== socket) return;
    const { token, action, res } = pending;
    this.releaseUpload(pending);
    if (!msg.success) {
      this.writeJsonError(
        res,
        statusForErrorCode(msg.errorCode),
        msg.error ?? "上传文件失败",
        msg.errorCode,
      );
      return;
    }
    if (
      msg.offset > token.size ||
      (msg.path && msg.offset !== token.size) ||
      (action.type === "append" && (msg.offset !== action.offset + action.length || msg.path)) ||
      (action.type === "finish" && !msg.path)
    ) {
      this.writeJsonError(res, 502, "开发机返回的上传确认无效");
      return;
    }
    if (action.type === "discard") {
      this.uploadTokens.delete(token.token);
    }
    res
      .status(200)
      .json({ sessionId: token.sessionId, success: true, offset: msg.offset, path: msg.path });
  }

  private failStream(streamId: string, status: number, error: string, errorCode?: string): void {
    const pending = this.pendingStreams.get(streamId);
    if (!pending) return;
    pending.finished = true;
    this.pendingStreams.delete(streamId);
    clearTimeout(pending.timer);
    this.sendCancel(pending.socket, streamId);
    if (!pending.headersSent) {
      this.writeJsonError(pending.res, status, error, errorCode);
    } else {
      pending.res.destroy(new Error(error));
    }
  }

  private failUpload(requestId: string, status: number, error: string, errorCode?: string): void {
    const pending = this.pendingUploads.get(requestId);
    if (!pending) return;
    this.releaseUpload(pending);
    if (pending.action.type === "append" && pending.socket.readyState === WebSocket.OPEN) {
      pending.socket.send(
        serializeControl({ type: "remote_file_upload_stream_cancel", requestId }),
      );
    }
    this.deps.logger.info(
      { requestId, proxyId: pending.token.proxyId, status, offset: pending.acknowledgedOffset },
      "Remote file HTTP upload interrupted",
    );
    if (pending.res.destroyed) return;
    this.writeJsonError(pending.res, status, error, errorCode);
  }

  private writeJsonError(res: Response, status: number, error: string, errorCode?: string): void {
    res.status(status).json({
      error,
      ...(errorCode ? { errorCode } : {}),
    });
  }

  private sendCancel(proxyWs: WebSocket, streamId: string): void {
    if (proxyWs.readyState !== WebSocket.OPEN) return;
    proxyWs.send(serializeControl({ type: "remote_file_stream_cancel", streamId }));
  }

  private cleanupExpiredTokens(): void {
    const now = Date.now();
    for (const [token, meta] of this.tokens) {
      if (meta.expiresAt <= now) this.tokens.delete(token);
    }
    for (const [token, meta] of this.uploadTokens) {
      if (meta.expiresAt <= now) this.uploadTokens.delete(token);
    }
  }
}
