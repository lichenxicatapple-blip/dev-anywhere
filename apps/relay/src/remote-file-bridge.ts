import type { Request, Response } from "express";
import { nanoid } from "nanoid";
import { WebSocket, type RawData } from "ws";
import {
  ControlErrorCode,
  canPreviewImageAsWebp,
  isUsefulImagePreview,
  MAX_RELAY_UPLOAD_CHUNK_BYTES,
  RELAY_UPLOAD_ACK_BYTES,
  DELEGATION_STREAM_PREFIX,
  isDelegationFileMessage,
  decodeFileStreamFrame,
  encodeFileStreamFrame,
  encodeContentDisposition,
  fileSocketErrorCode,
  RelayControlSchema,
  type FileVersion,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { ControlErrorCode as ControlErrorCodeType } from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import type { DelegationFileRoutes } from "./delegation-file-routes.js";
import { FileSocket } from "./file-socket.js";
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
  authDeviceId?: string;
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
  controller: AbortController;
  streamId: string;
  token: RemoteFileToken;
  res: Response;
  timer: NodeJS.Timeout;
  headersSent: boolean;
  finished: boolean;
  head: boolean;
  art: boolean;
  connection: FileSocket;
  range?: string;
  retryable: boolean;
  cancelWait?: () => void;
  writes: Promise<void>;
  queuedWrites: number;
}

interface RemoteFileUploadToken {
  authDeviceId?: string;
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
  controller: AbortController;
  requestId: string;
  token: RemoteFileUploadToken;
  action: UploadAction;
  req: Request;
  res: Response;
  chunkSeq: number;
  finished: boolean;
  timer: NodeJS.Timeout;
  connection: FileSocket;
  bodyForwarded?: boolean;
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
  file?: FileSocket;
  generation: number;
  ticket?: string;
  issuedAt: number;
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
  private nextGeneration = 0;
  private readonly fileTickets = new Map<
    string,
    { proxyId: string; socket: WebSocket; expiresAt: number; generation: number }
  >();
  private nextRelayFileSlot = 0;
  private readonly paced = new Set<() => void>();
  private nextGrant?: NodeJS.Timeout;
  private readonly bitsPerSecond = (() => {
    const value = Number(process.env.DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  })();

  constructor(private readonly deps: RemoteFileBridgeDeps) {
    deps.delegationFiles?.shareBudget({
      available: () => this.hasCapacity(),
      pace: (bytes, signal) => this.paceRelayFile(bytes, signal),
    });
    deps.registry.onBindingCleared((bindingId) => this.revokeImages(bindingId));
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
    this.fileChannels.set(proxyId, {
      control,
      waiters: new Set(),
      generation: 0,
      issuedAt: -Infinity,
    });
  }

  private isCurrent(proxyId: string, channel: FileChannel): boolean {
    return (
      this.fileChannels.get(proxyId) === channel &&
      this.deps.registry.getProxy(proxyId) === channel.control &&
      channel.control.readyState === WebSocket.OPEN
    );
  }

  // A repeated request can be either a half-open socket or a delayed retry
  // from the previous generation. Challenge the current socket before evicting it.
  requestFileChannel(proxyId: string, control: WebSocket): void {
    const channel = this.fileChannels.get(proxyId);
    if (channel?.control !== control || !this.isCurrent(proxyId, channel)) return;
    if (!channel.file) this.issueFileChannel(proxyId, channel);
    else if (channel.file.open) channel.file.probe("replacement-request");
    else this.retireFileChannel(proxyId, channel, channel.file, "closing");
  }

  private issueFileChannel(proxyId: string, channel: FileChannel): void {
    if (!this.isCurrent(proxyId, channel) || channel.file || channel.retry) return;
    const now = Date.now();
    const cooldown = channel.issuedAt + FILE_SOCKET_RECONNECT_MS - now;
    if (cooldown > 0) {
      this.scheduleFileChannel(proxyId, channel, Math.min(cooldown, FILE_SOCKET_RECONNECT_MS));
      return;
    }
    if (channel.ticket) this.fileTickets.delete(channel.ticket);
    const ticket = nanoid(32);
    channel.ticket = ticket;
    channel.issuedAt = now;
    const generation = ++this.nextGeneration;
    channel.generation = generation;
    this.fileTickets.set(ticket, {
      proxyId,
      generation,
      socket: channel.control,
      expiresAt: now + FILE_SOCKET_TICKET_MS,
    });
    this.scheduleFileChannel(proxyId, channel, FILE_SOCKET_HANDSHAKE_MS);
    const failed = (error: unknown) => {
      if (error && channel.generation === generation && !channel.file)
        this.deps.logger.warn(
          { proxyId, generation, code: fileSocketErrorCode(error) },
          "File ticket write failed",
        );
    };
    try {
      channel.control.send(
        serializeControl({ type: "remote_file_channel_response", ticket }),
        failed,
      );
    } catch (error) {
      failed(error);
    }
  }

  private scheduleFileChannel(proxyId: string, channel: FileChannel, delayMs: number): void {
    const timer = setTimeout(() => {
      if (channel.retry !== timer) return;
      channel.retry = undefined;
      this.issueFileChannel(proxyId, channel);
    }, delayMs).unref();
    channel.retry = timer;
  }

  takeFileChannelTicket(ticket: string) {
    const pending = this.fileTickets.get(ticket);
    this.fileTickets.delete(ticket);
    if (!pending) return;
    const channel = this.fileChannels.get(pending.proxyId);
    if (
      !channel ||
      channel.ticket !== ticket ||
      pending.expiresAt <= Date.now() ||
      channel.control !== pending.socket ||
      !this.isCurrent(pending.proxyId, channel)
    )
      return;
    channel.ticket = undefined;
    return pending;
  }

  openFileChannel(proxyId: string, control: WebSocket, file: WebSocket, generation: number): void {
    const channel = this.fileChannels.get(proxyId);
    if (
      channel?.control !== control ||
      !this.isCurrent(proxyId, channel) ||
      channel.generation !== generation ||
      channel.file ||
      channel.ticket
    ) {
      file.terminate();
      return;
    }
    clearTimeout(channel.retry);
    channel.retry = undefined;
    const retire = (reason: string, code?: number | string) =>
      this.retireFileChannel(proxyId, channel, connection, reason, code);
    const connection = new FileSocket(file, generation, proxyId, this.deps.logger, retire);
    channel.file = connection;
    file.on("error", (error) => retire("error", fileSocketErrorCode(error)));
    file.on("close", (code) => retire("close", code));
    file.on("message", (data: RawData, binary: boolean) => {
      if (channel.file !== connection || !this.isCurrent(proxyId, channel)) return;
      if (binary) {
        if (Buffer.isBuffer(data)) this.handleProxyBinary(proxyId, connection, data);
        else connection.transport.drop("binary");
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(data.toString());
      } catch {
        return connection.transport.drop("control");
      }
      const message = RelayControlSchema.safeParse(raw);
      if (!message.success) return connection.transport.drop("control");
      try {
        if (isDelegationFileMessage(message.data)) {
          connection.progress();
          this.deps.delegationFiles?.handle(file, message.data);
          return;
        }
        switch (message.data.type) {
          case "remote_file_stream_response":
          case "remote_file_stream_complete":
            this.handleStreamControl(proxyId, connection, message.data);
            break;
          case "remote_file_upload_stream_response":
            this.handleUploadResponse(connection, message.data);
            break;
          case "remote_file_upload_stream_ack":
            this.acknowledgeUpload(connection, message.data.requestId, message.data.offset);
            break;
          default:
            connection.transport.drop("control");
        }
      } catch (error) {
        retire("handler", fileSocketErrorCode(error));
      }
    });
    this.deps.delegationFiles?.connected(control, file, connection.transport);
    this.deps.logger.info({ proxyId, generation }, "Relay file connection opened");
    for (const wake of [...channel.waiters]) wake();
  }

  private retireFileChannel(
    proxyId: string,
    channel: FileChannel,
    connection: FileSocket,
    reason: string,
    code?: number | string,
  ): void {
    if (channel.file !== connection) return;
    channel.file = undefined;
    const { socket, generation } = connection;
    connection.dispose();
    const diagnostics = connection.transport.diagnostics();
    if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    this.deps.delegationFiles?.disconnected(channel.control, socket);
    this.deps.logger.info(
      { proxyId, generation, reason, code, ...diagnostics },
      "Relay file connection closed",
    );
    // A control disconnect owns all cleanup, including existing repair waiters.
    if (!this.isCurrent(proxyId, channel)) return;
    for (const [id, pending] of this.pendingStreams) {
      if (pending.connection !== connection) continue;
      if (!this.retryRead(pending, channel)) this.failStream(id, 502, "文件中转连接已断开");
    }
    for (const [id, pending] of this.pendingUploads) {
      if (pending.connection === connection) this.failUpload(id, 502, "文件中转连接已断开");
    }
    this.issueFileChannel(proxyId, channel);
  }

  private async fileSocket(
    proxyId: string,
    res: Response,
    imageBindingId?: string,
  ): Promise<FileSocket | undefined> {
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
    if (channel.file?.open) return channel.file;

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
      const timer = setTimeout(wake, FILE_SOCKET_WAIT_MS).unref();
      channel.waiters.add(wake);
      if (imageBindingId) this.waitingImages.set(cancel, imageBindingId);
      res.once("close", wake);
    });
    if (res.destroyed || res.writableEnded) return;
    if (!this.isCurrent(proxyId, channel)) {
      res.status(502).json({ error: "开发机连接已断开" });
      return;
    }
    if (channel.file?.open) return channel.file;
    res.status(503).json({ error: "文件中转连接尚未恢复，请稍后重试" });
  }

  private hasCapacity() {
    return (
      this.pendingStreams.size +
        this.pendingUploads.size +
        (this.deps.delegationFiles?.active ?? 0) <
      MAX_RELAY_TRANSFERS
    );
  }

  // All three producers queue at most one chunk per stream. Reserve bandwidth
  // only on a grant, so a cancelled writer cannot leave debt behind for others.
  private paceRelayFile(bytes: number, signal: AbortSignal): Promise<void> | undefined {
    const rate = this.bitsPerSecond;
    if (!rate || signal.aborted) return;
    const charge = () => {
      this.nextRelayFileSlot = performance.now() + (bytes * 8000) / rate;
    };
    if (!this.paced.size && this.nextRelayFileSlot <= performance.now()) {
      charge();
      return;
    }
    return new Promise<void>((resolve) => {
      const cancel = () => {
        this.paced.delete(grant);
        if (!this.paced.size) {
          clearTimeout(this.nextGrant);
          this.nextGrant = undefined;
        }
        resolve();
      };
      const grant = () => {
        signal.removeEventListener("abort", cancel);
        this.paced.delete(grant);
        charge();
        resolve();
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.paced.add(grant);
      this.scheduleGrant();
    });
  }

  private scheduleGrant() {
    if (this.nextGrant || !this.paced.size) return;
    const remaining = Math.ceil(this.nextRelayFileSlot - performance.now());
    this.nextGrant = setTimeout(
      () => {
        this.nextGrant = undefined;
        if (this.nextRelayFileSlot <= performance.now()) this.paced.values().next().value?.();
        this.scheduleGrant();
      },
      Math.min(remaining, 0x7fffffff),
    ).unref();
  }

  private uploadTimeout(requestId: string) {
    return setTimeout(() => {
      this.failUpload(requestId, 504, "等待开发机确认上传进度超时");
    }, REMOTE_FILE_UPLOAD_RESPONSE_TIMEOUT_MS).unref();
  }

  private acknowledgeUpload(connection: FileSocket, requestId: string, offset: number): void {
    const pending = this.pendingUploads.get(requestId);
    if (
      !pending ||
      pending.connection !== connection ||
      offset <= pending.acknowledgedOffset ||
      offset > pending.sentOffset
    )
      return;
    pending.acknowledgedOffset = offset;
    connection.progress();
    if (!pending.bodyForwarded && pending.sentOffset - offset < RELAY_UPLOAD_ACK_BYTES)
      connection.stopWaiting(requestId);
    pending.timer.refresh();
    if (pending.sentOffset - offset < UPLOAD_WINDOW_BYTES) pending.releaseWindow?.();
  }

  private async forwardUpload(pending: PendingHttpUpload, data: Buffer): Promise<void> {
    const { requestId, connection } = pending;
    for (let offset = 0; offset < data.length && !pending.finished; offset += UPLOAD_CHUNK_BYTES) {
      const chunk = data.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
      const wait = this.paceRelayFile(chunk.length, pending.controller.signal);
      if (wait) {
        clearTimeout(pending.timer);
        await wait;
        if (!pending.finished) pending.timer = this.uploadTimeout(requestId);
      }
      if (pending.finished) return;
      const frame = encodeFileStreamFrame(requestId, pending.chunkSeq++, chunk);
      pending.sentOffset += chunk.length;
      // The Proxy emits cumulative ACKs every 256 KiB. Before that, the
      // browser (or our rate limiter) can be the only party owing us bytes.
      if (pending.sentOffset - pending.acknowledgedOffset >= RELAY_UPLOAD_ACK_BYTES)
        connection.expectReply(requestId);
      await new Promise<void>((resolve) => {
        connection.transport.send(frame, () => resolve());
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
      if (channel.file) this.retireFileChannel(proxyId, channel, channel.file, "control-offline");
      for (const wake of [...channel.waiters]) wake();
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

  revokeClientDevice(deviceId: string): void {
    for (const [token, metadata] of this.tokens) {
      if (metadata.authDeviceId === deviceId) this.tokens.delete(token);
    }
    for (const [token, metadata] of this.uploadTokens) {
      if (metadata.authDeviceId === deviceId) this.uploadTokens.delete(token);
    }
    for (const [requestId, pending] of this.pendingUrlMetadata) {
      if (pending.authDeviceId !== deviceId) continue;
      this.pendingUrlMetadata.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({
        success: false,
        path: pending.path,
        error: "此浏览器授权已失效",
      });
    }
    for (const [streamId, pending] of this.pendingStreams) {
      if (pending.token.authDeviceId === deviceId) {
        this.failStream(streamId, 401, "此浏览器授权已失效");
      }
    }
    for (const [requestId, pending] of this.pendingUploads) {
      if (pending.token.authDeviceId === deviceId) {
        this.failUpload(requestId, 401, "此浏览器授权已失效");
      }
    }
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
        { requestId, proxyId: input.proxyId, sessionId: input.sessionId },
        "Remote file URL metadata requested",
      );
    });
  }

  createUploadUrl(input: {
    authDeviceId?: string;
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
      authDeviceId: input.authDeviceId,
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
    const connection = await this.fileSocket(token.proxyId, res, token.imageBindingId);
    if (!connection || res.destroyed || res.writableEnded) return;
    if (!this.validToken(token)) {
      res.status(410).json({ error: "remote_file_url_expired" });
      return;
    }
    if (!connection.open) {
      res.status(503).json({ error: "文件中转连接尚未恢复，请稍后重试" });
      return;
    }
    if (!this.hasCapacity()) {
      res.status(503).json({ error: "当前中转文件过多，请稍后重试" });
      return;
    }

    // The HTTP request owns the slot and deadline. A socket attempt only owns
    // its stream ID and cannot extend the deadline or install a second close handler.
    const pending: PendingHttpStream = {
      controller: new AbortController(),
      streamId: nanoid(21),
      token,
      res,
      connection,
      timer: setTimeout(() => {
        this.failStream(pending.streamId, 504, "等待开发机响应文件流超时");
      }, REMOTE_FILE_METADATA_TIMEOUT_MS).unref(),
      headersSent: false,
      finished: false,
      head: req.method === "HEAD",
      range: req.method === "HEAD" ? undefined : req.headers.range,
      retryable:
        (req.method === "GET" || req.method === "HEAD") &&
        (req.headers.range === undefined || !!token.version),
      art,
      writes: Promise.resolve(),
      queuedWrites: 0,
    };
    res.once("close", () => {
      if (pending.finished) return;
      const { streamId, connection } = pending;
      this.releaseStream(pending);
      this.sendCancel(connection, streamId);
      this.deps.logger.info(
        {
          streamId,
          proxyId: token.proxyId,
          generation: connection.generation,
          source: "http",
          headersSent: pending.headersSent,
        },
        "Remote file HTTP stream closed",
      );
    });
    this.sendRead(pending);
  }

  private validToken(token: RemoteFileToken): boolean {
    return (
      this.tokens.get(token.token) === token &&
      this.currentBinding(token) &&
      token.expiresAt > Date.now()
    );
  }

  private sendRead(pending: PendingHttpStream): void {
    const { streamId, connection, token, head, range, art } = pending;
    this.pendingStreams.set(streamId, pending);
    connection.expectReply(streamId);
    const trace = { streamId, proxyId: token.proxyId, generation: connection.generation };
    this.deps.logger.info(
      { ...trace, sessionId: token.sessionId },
      "Remote file HTTP stream requested",
    );
    connection.transport.send(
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
        ...(head ? { head: true } : {}),
        ...(range ? { range } : {}),
      }),
      (ok) =>
        this.deps.logger.debug(
          { ...trace, ok, bufferedAmount: connection.socket.bufferedAmount },
          "File request locally written",
        ),
    );
  }

  private retryRead(pending: PendingHttpStream, channel: FileChannel): boolean {
    const { res, token, streamId } = pending;
    if (
      !pending.retryable ||
      pending.finished ||
      pending.headersSent ||
      res.headersSent ||
      res.destroyed ||
      res.writableEnded
    )
      return false;
    pending.retryable = false;
    if (!this.validToken(token)) {
      this.failStream(streamId, 410, "remote_file_url_expired");
      return true;
    }
    const wake = () => {
      if (pending.finished) return;
      pending.cancelWait?.();
      if (res.destroyed || res.writableEnded) return this.releaseStream(pending);
      if (!this.isCurrent(token.proxyId, channel))
        return this.failStream(streamId, 502, "开发机连接已断开");
      if (!this.validToken(token)) return this.failStream(streamId, 410, "remote_file_url_expired");
      if (!channel.file?.open || res.headersSent)
        return this.failStream(streamId, 502, "文件中转连接已断开");
      this.pendingStreams.delete(streamId);
      pending.streamId = nanoid(21);
      pending.connection = channel.file;
      this.deps.logger.info(
        {
          proxyId: token.proxyId,
          previousStreamId: streamId,
          streamId: pending.streamId,
          generation: channel.file.generation,
        },
        "Retrying file read before HTTP headers",
      );
      this.sendRead(pending);
    };
    const timeout = setTimeout(() => {
      this.failStream(streamId, 503, "文件中转连接尚未恢复，请稍后重试");
    }, FILE_SOCKET_WAIT_MS).unref();
    channel.waiters.add(wake);
    pending.cancelWait = () => {
      clearTimeout(timeout);
      channel.waiters.delete(wake);
      pending.cancelWait = undefined;
    };
    return true;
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
    const connection = await this.fileSocket(token.proxyId, res);
    if (!connection || res.destroyed || res.writableEnded) return;
    if (!connection.open) {
      res.status(503).json({ error: "文件中转连接尚未恢复，请稍后重试" });
      return;
    }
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
    if (!this.hasCapacity() && action.type !== "discard") {
      res.status(503).json({ error: "当前中转文件过多，请稍后重试" });
      return;
    }

    const requestId = nanoid(21);
    // Only byte streams hold the HTTP writer slot. Concurrent finish retries join
    // the same publication at the Proxy and get the same receipt.
    if (action.type === "append") token.writer = requestId;
    const offset = action.type === "append" ? action.offset : 0;
    const pending: PendingHttpUpload = {
      controller: new AbortController(),
      requestId,
      token,
      action,
      req,
      res,
      connection,
      chunkSeq: 0,
      finished: false,
      sentOffset: offset,
      acknowledgedOffset: offset,
      timer: this.uploadTimeout(requestId),
    };
    this.pendingUploads.set(requestId, pending);
    res.once("close", () => {
      if (!pending.finished) this.failUpload(requestId, 499, "上传请求已断开");
    });
    if (action.type === "status" || action.type === "finish") connection.expectReply(requestId);
    connection.transport.send(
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
    );
    if (action.type !== "append" || pending.finished) return;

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
        pending.bodyForwarded = true;
        connection.expectReply(requestId);
        connection.transport.send(
          serializeControl({ type: "remote_file_upload_stream_complete", requestId }),
        );
      });
    });
    req.once("error", () => this.failUpload(requestId, 400, "上传请求已断开"));
    req.once("close", () => {
      if (!req.complete) this.failUpload(requestId, 499, "上传请求已断开");
    });
  }

  private handleStreamControl(
    proxyId: string,
    connection: FileSocket,
    msg: ControlMessage<"remote_file_stream_response" | "remote_file_stream_complete">,
  ): void {
    const pending = this.pendingStreams.get(msg.streamId);
    if (!pending || pending.connection !== connection || pending.cancelWait) return;
    if (pending.token.proxyId !== proxyId) {
      this.deps.logger.warn(
        { streamId: msg.streamId, expectedProxyId: pending.token.proxyId, proxyId },
        "Remote file stream control ignored: proxy mismatch",
      );
      return;
    }

    connection.progress();
    if (msg.type === "remote_file_stream_response") {
      this.handleStreamResponse(pending, msg);
      return;
    }

    void pending.writes.then(() => {
      if (!pending.finished && !pending.cancelWait && pending.connection === connection)
        this.handleStreamComplete(pending, msg);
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

  private handleProxyBinary(proxyId: string, connection: FileSocket, data: Buffer): void {
    const decoded = decodeFileStreamFrame(data);
    if (!decoded) return connection.transport.drop("binary");
    if (decoded.streamId.startsWith(DELEGATION_STREAM_PREFIX)) {
      connection.progress();
      this.deps.delegationFiles?.binary(connection.socket, decoded, data);
      return;
    }

    const pending = this.pendingStreams.get(decoded.streamId);
    if (!pending || pending.connection !== connection || pending.cancelWait) return;
    if (pending.token.proxyId !== proxyId) {
      this.deps.logger.warn(
        { streamId: decoded.streamId, expectedProxyId: pending.token.proxyId, proxyId },
        "Remote file stream chunk ignored: proxy mismatch",
      );
      return;
    }
    if (!pending.headersSent || pending.finished || !decoded.data.byteLength) return;
    connection.progress();
    connection.stopWaiting(pending.streamId);

    // The Proxy can only send a bounded window. While any write waits on our
    // rate limiter or the browser, absence of more upstream data is expected.
    clearTimeout(pending.timer);
    pending.queuedWrites++;
    pending.writes = pending.writes
      .then(async () => {
        if (pending.finished || pending.res.destroyed) return;
        await this.paceRelayFile(decoded.data.byteLength, pending.controller.signal);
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
        if (pending.finished || !connection.open) return;
        connection.transport.send(
          serializeControl({
            type: "remote_file_stream_ack",
            streamId: pending.streamId,
            chunkSeq: decoded.chunkSeq,
          }),
        );
        if (!pending.finished && --pending.queuedWrites === 0) this.watchStream(pending);
      })
      .catch(() => this.failStream(pending.streamId, 502, "文件流传输失败"));
  }

  private watchStream(pending: PendingHttpStream): void {
    pending.connection.expectReply(pending.streamId);
    pending.timer = setTimeout(() => {
      this.failStream(pending.streamId, 504, "等待开发机发送文件数据超时");
    }, this.deps.streamIdleTimeoutMs ?? REMOTE_FILE_STREAM_IDLE_MS).unref();
  }

  private handleStreamResponse(
    pending: PendingHttpStream,
    msg: ControlMessage<"remote_file_stream_response">,
  ): void {
    if (pending.headersSent) return;
    this.deps.logger.debug(
      {
        streamId: pending.streamId,
        generation: pending.connection.generation,
        status: msg.statusCode,
      },
      "File stream response received",
    );
    clearTimeout(pending.timer);
    if (msg.statusCode === 416) {
      this.releaseStream(pending);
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
        this.releaseStream(pending);
        pending.res.end();
      } else {
        this.watchStream(pending);
      }
    } catch (error) {
      pending.headersSent = pending.res.headersSent;
      this.deps.logger.error(
        { code: fileSocketErrorCode(error), streamId: pending.streamId },
        "Remote file response headers rejected",
      );
      this.failStream(pending.streamId, 500, "文件下载响应无效");
    }
  }

  private handleStreamComplete(
    pending: PendingHttpStream,
    msg: ControlMessage<"remote_file_stream_complete">,
  ): void {
    this.releaseStream(pending);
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
    pending.controller.abort();
    pending.connection.stopWaiting(pending.requestId);
    this.pendingUploads.delete(pending.requestId);
    if (pending.token.writer === pending.requestId) pending.token.writer = undefined;
    clearTimeout(pending.timer);
    pending.releaseWindow?.();
    if (!pending.req.complete) pending.req.resume();
  }

  private handleUploadResponse(
    connection: FileSocket,
    msg: ControlMessage<"remote_file_upload_stream_response">,
  ): void {
    const pending = this.pendingUploads.get(msg.requestId);
    if (!pending || pending.connection !== connection) return;
    connection.progress();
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

  private releaseStream(pending: PendingHttpStream): void {
    pending.finished = true;
    pending.controller.abort();
    pending.cancelWait?.();
    this.pendingStreams.delete(pending.streamId);
    pending.connection.stopWaiting(pending.streamId);
    clearTimeout(pending.timer);
  }

  private failStream(streamId: string, status: number, error: string, errorCode?: string): void {
    const pending = this.pendingStreams.get(streamId);
    if (!pending) return;
    const { connection, res } = pending;
    this.deps.logger.info(
      {
        streamId,
        generation: connection.generation,
        status,
        errorCode,
        phase: pending.cancelWait ? "repair" : pending.headersSent ? "body" : "headers",
        bufferedAmount: connection.socket.bufferedAmount,
      },
      "Remote file stream interrupted",
    );
    this.releaseStream(pending);
    this.sendCancel(connection, streamId);
    if (res.destroyed || res.writableEnded) return;
    if (!pending.headersSent && !res.headersSent) {
      this.writeJsonError(pending.res, status, error, errorCode);
    } else {
      pending.res.destroy(new Error(error));
    }
  }

  private failUpload(requestId: string, status: number, error: string, errorCode?: string): void {
    const pending = this.pendingUploads.get(requestId);
    if (!pending) return;
    this.releaseUpload(pending);
    if (pending.action.type === "append" && pending.connection.open) {
      pending.connection.transport.send(
        serializeControl({ type: "remote_file_upload_stream_cancel", requestId }),
      );
    }
    this.deps.logger.info(
      {
        requestId,
        proxyId: pending.token.proxyId,
        generation: pending.connection.generation,
        status,
        action: pending.action.type,
        sent: pending.sentOffset,
        offset: pending.acknowledgedOffset,
      },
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

  private sendCancel(connection: FileSocket, streamId: string): void {
    if (!connection.open) return;
    connection.transport.send(
      serializeControl({ type: "remote_file_stream_cancel", streamId }),
      (ok) =>
        this.deps.logger.debug(
          { generation: connection.generation, streamId, ok },
          "File cancel locally written",
        ),
    );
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
