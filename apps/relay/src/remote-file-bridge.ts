import type { Request, Response } from "express";
import { nanoid } from "nanoid";
import { WebSocket, type RawData } from "ws";
import { setTimeout as delay } from "node:timers/promises";
import {
  CloudflareFileUrlSchema,
  ControlErrorCode,
  decodeFileStreamFrame,
  encodeFileStreamFrame,
  encodeContentDisposition,
  RELAY_UPLOAD_REASON_HEADER,
  RelayControlSchema,
  RelayUploadReasonSchema,
  RemoteFileDirectRangeSchema,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { ControlErrorCode as ControlErrorCodeType } from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import type { RelayRegistry } from "./registry.js";

const REMOTE_FILE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const REMOTE_FILE_METADATA_TIMEOUT_MS = 30 * 1000;
const REMOTE_FILE_UPLOAD_RESPONSE_TIMEOUT_MS = 60 * 1000;
const DIRECT_OFFER_TIMEOUT_MS = 10 * 1000;
const FILE_SOCKET_TICKET_MS = 15_000;
const FILE_SOCKET_HANDSHAKE_MS = 5_000;
const FILE_SOCKET_RECONNECT_MS = 1_000;
const FILE_SOCKET_WAIT_MS = 8_000;
const MAX_RELAY_TRANSFERS = 16;
const UPLOAD_CHUNK_BYTES = 256 * 1024;
const UPLOAD_WINDOW_BYTES = 1024 * 1024;

type RemoteFileDisposition = "inline" | "download";
type RemoteFileUploadKind = "clipboard_image" | "file";

interface RemoteFileToken {
  token: string;
  clientId: string;
  proxyId: string;
  sessionId: string;
  path: string;
  disposition: RemoteFileDisposition;
  expiresAt: number;
}

type RemoteFileUrlResult =
  | {
      success: true;
      path: string;
      url: string;
      size?: number;
      mimeType?: string;
      expiresAt: number;
    }
  | { success: false; path: string; error: string; errorCode?: ControlErrorCodeType };

interface PendingUrlMetadata {
  requestId: string;
  clientId: string;
  proxyId: string;
  sessionId: string;
  path: string;
  disposition: RemoteFileDisposition;
  timer: NodeJS.Timeout;
  resolve: (result: RemoteFileUrlResult) => void;
}

interface PendingHttpStream {
  streamId: string;
  token: RemoteFileToken;
  res: Response;
  metadataTimer: NodeJS.Timeout;
  headersSent: boolean;
  finished: boolean;
  head: boolean;
  flowControl: boolean;
  socket: WebSocket;
  writes: Promise<void>;
}

interface RemoteFileUploadToken {
  token: string;
  clientId: string;
  proxyId: string;
  sessionId: string;
  kind: RemoteFileUploadKind;
  fileName?: string;
  mimeType: string;
  size?: number;
  expiresAt: number;
}

interface PendingHttpUpload {
  uploadId: string;
  token: RemoteFileUploadToken;
  res: Response;
  chunkSeq: number;
  requestEnded: boolean;
  finished: boolean;
  responseTimer: NodeJS.Timeout | null;
  socket: WebSocket;
  receivedBytes: number;
  sentBytes: number;
  flowControl: boolean;
  acknowledgedBytes: number;
  releaseWindow?: () => void;
  write: Promise<void>;
}

interface RemoteFileBridgeDeps {
  registry: RelayRegistry;
  logger: Logger;
}

interface FileChannel {
  control: WebSocket;
  uploadFlowControl: boolean;
  file?: WebSocket;
  retry?: NodeJS.Timeout;
  waiters: Set<() => void>;
}

function statusForErrorCode(errorCode?: string): number {
  switch (errorCode) {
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
  private readonly pendingUploads = new Map<string, PendingHttpUpload>();
  private readonly fileNegotiations = new Map<
    string,
    { proxyId: string; socket: WebSocket; response: Response }
  >();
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

  constructor(private readonly deps: RemoteFileBridgeDeps) {}

  enableFileChannel(proxyId: string, control: WebSocket, uploadFlowControl = false): FileChannel {
    const existing = this.fileChannels.get(proxyId);
    if (existing?.control === control) return existing;
    const channel: FileChannel = { control, uploadFlowControl, waiters: new Set() };
    this.fileChannels.set(proxyId, channel);
    return channel;
  }

  issueFileChannel(proxyId: string, control: WebSocket): void {
    if (this.deps.registry.getProxy(proxyId) !== control || control.readyState !== WebSocket.OPEN)
      return;
    const channel = this.enableFileChannel(proxyId, control);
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
      this.failSocketTransfers(file);
    });
    file.on("message", (data: RawData, binary: boolean) => {
      if (this.deps.registry.getProxy(proxyId) !== control) {
        file.close();
        return;
      }
      if (binary) {
        if (Buffer.isBuffer(data)) this.handleProxyBinary(proxyId, data);
        return;
      }
      try {
        const message = RelayControlSchema.safeParse(JSON.parse(data.toString()));
        if (!message.success) return;
        switch (message.data.type) {
          case "remote_file_stream_response":
            this.handleProxyControl(proxyId, message.data);
            break;
          case "remote_file_stream_complete":
            this.handleProxyControl(proxyId, message.data);
            break;
          case "remote_file_upload_stream_response":
            this.handleProxyControl(proxyId, message.data);
            break;
          case "remote_file_upload_stream_ack":
            this.acknowledgeUpload(file, message.data.uploadId, message.data.bytes);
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

  private async fileSocket(proxyId: string, res: Response): Promise<WebSocket | undefined> {
    const control = this.deps.registry.getProxy(proxyId);
    if (control?.readyState !== WebSocket.OPEN) {
      res.status(502).json({ error: "proxy_offline" });
      return;
    }
    const channel = this.fileChannels.get(proxyId);
    if (channel?.control !== control) return control;
    if (channel.file?.readyState === WebSocket.OPEN) return channel.file;

    // Keep the HTTP body unread while the file socket recovers. Never enqueue it on the terminal socket.
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        channel.waiters.delete(wake);
        res.off("close", wake);
        resolve();
      };
      const timer = setTimeout(wake, FILE_SOCKET_WAIT_MS);
      channel.waiters.add(wake);
      res.once("close", wake);
    });
    if (res.destroyed) return;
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

  private acknowledgeUpload(socket: WebSocket, uploadId: string, bytes: number): void {
    const pending = this.pendingUploads.get(uploadId);
    if (
      !pending?.flowControl ||
      pending.socket !== socket ||
      bytes <= pending.acknowledgedBytes ||
      bytes > pending.sentBytes
    )
      return;
    pending.acknowledgedBytes = bytes;
    if (pending.sentBytes - bytes < UPLOAD_WINDOW_BYTES) pending.releaseWindow?.();
  }

  private async forwardUpload(pending: PendingHttpUpload, data: Buffer): Promise<void> {
    const { uploadId, socket } = pending;
    for (let offset = 0; offset < data.length && !pending.finished; offset += UPLOAD_CHUNK_BYTES) {
      const chunk = data.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
      await this.paceRelayFile(chunk.length);
      if (pending.finished) return;
      const frame = encodeFileStreamFrame(uploadId, pending.chunkSeq++, chunk);
      pending.sentBytes += chunk.length;
      await new Promise<void>((resolve) => {
        socket.send(frame, { binary: true, compress: false }, (err) => {
          if (err) this.failUpload(uploadId, 502, "文件中转连接已断开");
          resolve();
        });
      });
      if (
        pending.finished ||
        !pending.flowControl ||
        pending.sentBytes - pending.acknowledgedBytes < UPLOAD_WINDOW_BYTES
      )
        continue;
      // TCP write callbacks only report local buffering. Wait for the developer machine to
      // acknowledge disk writes before queuing more file bytes ahead of WebSocket heartbeats.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.failUpload(uploadId, 504, "等待开发机接收文件超时");
        }, REMOTE_FILE_UPLOAD_RESPONSE_TIMEOUT_MS);
        pending.releaseWindow = () => {
          clearTimeout(timer);
          pending.releaseWindow = undefined;
          resolve();
        };
      });
    }
  }

  handleFileNegotiation(req: Request, res: Response, direction: "upload" | "download"): void {
    const tokenKey = req.params.token;
    const token =
      typeof tokenKey === "string"
        ? (direction === "upload" ? this.uploadTokens : this.tokens).get(tokenKey)
        : undefined;
    if (!token || token.expiresAt <= Date.now()) {
      res.status(404).json({ error: "文件传输地址已失效" });
      return;
    }
    const socket = this.deps.registry.getProxy(token.proxyId);
    if (socket?.readyState !== WebSocket.OPEN) {
      res.status(502).json({ error: "当前未连接开发机" });
      return;
    }
    if (this.fileNegotiations.size >= 64) {
      res.status(503).json({ error: "当前文件传输连接过多" });
      return;
    }
    const requestId = nanoid(21);
    if (req.method === "DELETE") {
      const url = CloudflareFileUrlSchema.safeParse(req.body?.url);
      if (direction !== "upload" || !url.success) {
        res.status(400).json({ error: "文件上传地址无效" });
        return;
      }
      this.sendFileNegotiation(token.proxyId, socket, res, {
        type: "remote_file_tunnel_cancel_upload",
        requestId,
        sessionId: token.sessionId,
        grantId: new URL(url.data).pathname.slice("/files/".length),
      });
      return;
    }
    const peerId: unknown = req.body?.peerId;
    const tunnel = req.body?.transport === "cloudflare";
    if (
      !tunnel &&
      (req.body?.transport !== "direct" ||
        typeof peerId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(peerId))
    ) {
      res.status(400).json({ error: "文件直连请求无效" });
      return;
    }
    let transfer: ControlMessage<"remote_file_direct_request">["transfer"];
    if ("path" in token) {
      const range = RemoteFileDirectRangeSchema.optional().safeParse(req.body?.range);
      if (!range.success || (range.data && (tunnel || token.disposition !== "inline"))) {
        res.status(400).json({ error: "文件片段无效" });
        return;
      }
      transfer = {
        direction: "download",
        path: token.path,
        ...(tunnel && token.disposition === "inline" ? { disposition: token.disposition } : {}),
        ...(range.data ? { range: range.data } : {}),
      };
    } else if ("kind" in token && token.size !== undefined) {
      transfer = {
        direction: "upload",
        kind: token.kind,
        fileName: token.fileName,
        mimeType: token.mimeType,
        size: token.size,
      };
    } else {
      res.status(400).json({ error: "文件传输信息不完整" });
      return;
    }
    this.sendFileNegotiation(
      token.proxyId,
      socket,
      res,
      tunnel
        ? { type: "remote_file_tunnel_request", requestId, sessionId: token.sessionId, transfer }
        : {
            type: "remote_file_direct_request",
            requestId,
            sessionId: token.sessionId,
            clientId: token.clientId,
            peerId: peerId as string,
            transfer,
          },
    );
  }

  private sendFileNegotiation(
    proxyId: string,
    socket: WebSocket,
    res: Response,
    message: ControlMessage<
      | "remote_file_tunnel_request"
      | "remote_file_direct_request"
      | "remote_file_tunnel_cancel_upload"
    >,
  ): void {
    const { requestId } = message;
    const timeout = setTimeout(
      () => {
        res.status(504).json({ error: "文件传输连接超时" });
      },
      message.type === "remote_file_tunnel_request" ? 60_000 : DIRECT_OFFER_TIMEOUT_MS,
    );
    this.fileNegotiations.set(requestId, { proxyId, socket, response: res });
    res.once("close", () => {
      this.fileNegotiations.delete(requestId);
      clearTimeout(timeout);
    });
    socket.send(serializeControl(message), (error) => {
      if (error && !res.headersSent && !res.destroyed) {
        res.status(502).json({ error: "无法联系开发机" });
      }
    });
  }

  handleFileNegotiationResult(
    proxyId: string,
    socket: WebSocket,
    message: ControlMessage<"remote_file_direct_response" | "remote_file_tunnel_response">,
  ): void {
    const pending = this.fileNegotiations.get(message.requestId);
    if (pending?.proxyId !== proxyId || pending.socket !== socket) return;
    this.fileNegotiations.delete(message.requestId);
    if (pending.response.headersSent || pending.response.destroyed) return;
    if (message.type === "remote_file_tunnel_response" && message.cancelled) {
      pending.response.status(204).end();
    } else if (message.type === "remote_file_tunnel_response" && message.url) {
      pending.response.set("Cache-Control", "no-store").json({ url: message.url });
    } else if (message.type === "remote_file_direct_response" && message.channelId) {
      pending.response.set("Cache-Control", "no-store").json({ channelId: message.channelId });
    } else {
      pending.response.status(503).json({ error: message.error ?? "文件传输连接不可用" });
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
    for (const pending of this.fileNegotiations.values()) {
      if (
        pending.proxyId === proxyId &&
        !pending.response.headersSent &&
        !pending.response.destroyed
      ) {
        pending.response.status(502).json({ error: "开发机连接已断开" });
      }
    }
    for (const [streamId, pending] of this.pendingStreams) {
      if (pending.token.proxyId === proxyId) this.failStream(streamId, 502, "开发机连接已断开");
    }
    for (const [uploadId, pending] of this.pendingUploads) {
      if (pending.token.proxyId === proxyId) this.failUpload(uploadId, 502, "开发机连接已断开");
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
    for (const [uploadId, pending] of this.pendingUploads) {
      if (pending.token.proxyId !== proxyId) continue;
      this.failUpload(uploadId, 410, "开发机已删除", ControlErrorCode.PROXY_NOT_FOUND);
      failedUploads += 1;
    }

    this.deps.logger.info(
      { proxyId, revokedTokens, rejectedMetadata, failedStreams, failedUploads },
      "Remote file access revoked for removed proxy",
    );
  }

  createUrl(input: {
    clientId: string;
    proxyId: string;
    sessionId: string;
    path: string;
    disposition: RemoteFileDisposition;
  }): Promise<RemoteFileUrlResult> {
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
        clientId: input.clientId,
        proxyId: input.proxyId,
        sessionId: input.sessionId,
        path: input.path,
        disposition: input.disposition,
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
    clientId: string;
    proxyId: string;
    sessionId: string;
    kind: RemoteFileUploadKind;
    fileName?: string;
    mimeType: string;
    size?: number;
  }): { uploadUrl: string; expiresAt: number } {
    this.cleanupExpiredTokens();
    const token = nanoid(32);
    const expiresAt = Date.now() + REMOTE_FILE_TOKEN_TTL_MS;
    this.uploadTokens.set(token, {
      token,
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
    const tokenValue = req.params.token;
    const token = typeof tokenValue === "string" ? this.tokens.get(tokenValue) : undefined;
    if (!token || token.expiresAt <= Date.now()) {
      if (typeof tokenValue === "string") this.tokens.delete(tokenValue);
      res.status(404).json({ error: "remote_file_url_expired" });
      return;
    }

    const proxyWs = await this.fileSocket(token.proxyId, res);
    if (!proxyWs || res.destroyed) return;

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
      metadataTimer,
      headersSent: false,
      finished: false,
      head: req.method === "HEAD",
      flowControl: false,
      socket: proxyWs,
      writes: Promise.resolve(),
    };
    this.pendingStreams.set(streamId, pending);

    res.on("close", () => {
      if (pending.finished) return;
      pending.finished = true;
      this.pendingStreams.delete(streamId);
      clearTimeout(metadataTimer);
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
        ...(req.method === "HEAD" ? { head: true } : {}),
        ...(req.method !== "HEAD" && req.headers.range ? { range: req.headers.range } : {}),
        flowControl: true,
      }),
    );
    this.deps.logger.info(
      { streamId, proxyId: token.proxyId, sessionId: token.sessionId, path: token.path },
      "Remote file HTTP stream requested",
    );
  }

  async handleUploadHttpRequest(req: Request, res: Response): Promise<void> {
    const tokenValue = req.params.token;
    const token = typeof tokenValue === "string" ? this.uploadTokens.get(tokenValue) : undefined;
    if (!token || token.expiresAt <= Date.now()) {
      if (typeof tokenValue === "string") this.uploadTokens.delete(tokenValue);
      res.status(404).json({ error: "remote_file_upload_url_expired" });
      return;
    }

    const relayReason = RelayUploadReasonSchema.safeParse(req.get(RELAY_UPLOAD_REASON_HEADER)).data;
    const proxyWs = await this.fileSocket(token.proxyId, res);
    if (!proxyWs || res.destroyed) {
      this.deps.logger.info(
        {
          proxyId: token.proxyId,
          sessionId: token.sessionId,
          bytes: token.size,
          relayReason,
          status: res.headersSent ? res.statusCode : undefined,
        },
        "Remote file HTTP upload rejected before streaming",
      );
      return;
    }

    if (this.pendingStreams.size + this.pendingUploads.size >= MAX_RELAY_TRANSFERS) {
      res.status(503).json({ error: "当前中转文件过多，请稍后重试" });
      return;
    }
    const contentLength = req.headers["content-length"];
    if (
      token.size !== undefined &&
      contentLength !== undefined &&
      Number(contentLength) !== token.size
    ) {
      res.status(400).json({ error: "上传文件大小与声明不一致" });
      return;
    }
    const uploadId = nanoid(21);
    const fileChannel = this.fileChannels.get(token.proxyId);
    const flowControl = fileChannel?.file === proxyWs && fileChannel.uploadFlowControl;
    const pending: PendingHttpUpload = {
      uploadId,
      token,
      res,
      chunkSeq: 0,
      requestEnded: false,
      finished: false,
      responseTimer: null,
      socket: proxyWs,
      receivedBytes: 0,
      sentBytes: 0,
      flowControl,
      acknowledgedBytes: 0,
      write: Promise.resolve(),
    };
    this.pendingUploads.set(uploadId, pending);

    proxyWs.send(
      serializeControl({
        type: "remote_file_upload_stream_request",
        uploadId,
        sessionId: token.sessionId,
        kind: token.kind,
        mimeType: token.mimeType,
        ...(token.fileName ? { fileName: token.fileName } : {}),
        ...(token.size !== undefined ? { size: token.size } : {}),
        ...(flowControl ? { flowControl: true } : {}),
      }),
    );

    req.on("data", (chunk: Buffer) => {
      if (pending.finished) return;
      pending.receivedBytes += chunk.length;
      if (token.size !== undefined && pending.receivedBytes > token.size) {
        this.failUpload(uploadId, 400, "上传文件大小与声明不一致");
        return;
      }
      req.pause();
      pending.write = this.forwardUpload(pending, chunk).then(() => {
        if (!pending.finished) req.resume();
      });
    });

    req.on("end", () => {
      if (pending.finished) return;
      if (token.size !== undefined && pending.receivedBytes !== token.size) {
        this.failUpload(uploadId, 400, "上传文件大小与声明不一致");
        return;
      }
      pending.requestEnded = true;
      void pending.write.then(() => {
        if (pending.finished) return;
        pending.responseTimer = setTimeout(() => {
          this.failUpload(uploadId, 504, "等待上传写入结果超时");
        }, REMOTE_FILE_UPLOAD_RESPONSE_TIMEOUT_MS);
        proxyWs.send(serializeControl({ type: "remote_file_upload_stream_complete", uploadId }));
      });
    });

    req.on("error", (err) => {
      this.failUpload(uploadId, 400, err.message);
    });

    req.on("close", () => {
      if (pending.finished || pending.requestEnded) return;
      this.failUpload(uploadId, 499, "上传请求已断开");
    });
    res.once("close", () => {
      if (!pending.finished) this.failUpload(uploadId, 499, "上传已取消");
    });

    this.deps.logger.info(
      {
        uploadId,
        proxyId: token.proxyId,
        sessionId: token.sessionId,
        kind: token.kind,
        bytes: token.size,
        relayReason,
        dedicated: fileChannel?.file === proxyWs,
      },
      "Remote file HTTP upload requested",
    );
  }

  handleProxyControl(proxyId: string, msg: ControlMessage<"remote_file_stream_response">): boolean;
  handleProxyControl(proxyId: string, msg: ControlMessage<"remote_file_stream_complete">): boolean;
  handleProxyControl(
    proxyId: string,
    msg: ControlMessage<"remote_file_metadata_response">,
  ): boolean;
  handleProxyControl(
    proxyId: string,
    msg: ControlMessage<"remote_file_upload_stream_response">,
  ): boolean;
  handleProxyControl(
    proxyId: string,
    msg:
      | ControlMessage<"remote_file_stream_response">
      | ControlMessage<"remote_file_stream_complete">
      | ControlMessage<"remote_file_metadata_response">
      | ControlMessage<"remote_file_upload_stream_response">,
  ): boolean {
    if (msg.type === "remote_file_upload_stream_response") {
      return this.handleUploadResponse(proxyId, msg);
    }

    if (msg.type === "remote_file_metadata_response") {
      return this.handleUrlMetadataResponse(proxyId, msg);
    }

    const pending = this.pendingStreams.get(msg.streamId);
    if (!pending) return true;
    if (pending.token.proxyId !== proxyId) {
      this.deps.logger.warn(
        { streamId: msg.streamId, expectedProxyId: pending.token.proxyId, proxyId },
        "Remote file stream control ignored: proxy mismatch",
      );
      return true;
    }

    if (msg.type === "remote_file_stream_response") {
      this.handleStreamResponse(pending, msg);
      return true;
    }

    void pending.writes.then(() => {
      if (!pending.finished) this.handleStreamComplete(pending, msg);
    });
    return true;
  }

  private issueUrlToken(input: {
    clientId: string;
    proxyId: string;
    sessionId: string;
    path: string;
    disposition: RemoteFileDisposition;
  }): { url: string; expiresAt: number } {
    const token = nanoid(32);
    const expiresAt = Date.now() + REMOTE_FILE_TOKEN_TTL_MS;
    this.tokens.set(token, {
      token,
      clientId: input.clientId,
      proxyId: input.proxyId,
      sessionId: input.sessionId,
      path: input.path,
      disposition: input.disposition,
      expiresAt,
    });
    return { url: `/api/remote-files/${token}`, expiresAt };
  }

  private handleUrlMetadataResponse(
    proxyId: string,
    msg: ControlMessage<"remote_file_metadata_response">,
  ): boolean {
    const pending = this.pendingUrlMetadata.get(msg.requestId);
    if (!pending) return true;
    if (pending.proxyId !== proxyId) {
      this.deps.logger.warn(
        { requestId: msg.requestId, expectedProxyId: pending.proxyId, proxyId },
        "Remote file metadata ignored: proxy mismatch",
      );
      return true;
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
      return true;
    }

    // New proxies resolve relative paths once, so later seeks keep reading the
    // same file even if the session changes its working directory.
    const path = msg.path ?? pending.path;
    const { url, expiresAt } = this.issueUrlToken({ ...pending, path });
    pending.resolve({
      success: true,
      path,
      url,
      size: msg.size,
      mimeType: msg.mimeType,
      expiresAt,
    });
    return true;
  }

  handleProxyBinary(proxyId: string, data: Buffer): boolean {
    const decoded = decodeFileStreamFrame(data);
    if (!decoded) return false;

    const pending = this.pendingStreams.get(decoded.streamId);
    if (!pending) return true;
    if (pending.token.proxyId !== proxyId) {
      this.deps.logger.warn(
        { streamId: decoded.streamId, expectedProxyId: pending.token.proxyId, proxyId },
        "Remote file stream chunk ignored: proxy mismatch",
      );
      return true;
    }
    if (!pending.headersSent || pending.finished) return true;

    pending.writes = pending.writes.then(async () => {
      if (pending.finished || pending.res.destroyed) return;
      await this.paceRelayFile(decoded.data.byteLength);
      if (pending.finished || pending.res.destroyed) return;
      await new Promise<void>((resolve) => {
        pending.res.write(Buffer.from(decoded.data), (error?: Error | null) => {
          if (error) this.failStream(pending.streamId, 502, "文件流传输失败");
          if (
            !pending.finished &&
            pending.flowControl &&
            pending.socket.readyState === WebSocket.OPEN
          ) {
            pending.socket.send(
              serializeControl({
                type: "remote_file_stream_ack",
                streamId: pending.streamId,
                chunkSeq: decoded.chunkSeq,
              }),
            );
          }
          resolve();
        });
      });
    });
    return true;
  }

  private handleStreamResponse(
    pending: PendingHttpStream,
    msg: ControlMessage<"remote_file_stream_response">,
  ): void {
    clearTimeout(pending.metadataTimer);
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

    try {
      // Older proxies ignore the optional Range request. Their full response
      // must remain 200, never a fabricated partial response.
      pending.res.status(msg.statusCode ?? 200);
      if (msg.statusCode !== undefined) pending.res.setHeader("Accept-Ranges", "bytes");
      if (msg.statusCode === 206 && msg.contentRange) {
        pending.res.setHeader("Content-Range", msg.contentRange);
      }
      pending.res.setHeader("Content-Type", msg.mimeType ?? "application/octet-stream");
      pending.res.setHeader("Cache-Control", "no-store");
      pending.res.setHeader("X-Content-Type-Options", "nosniff");
      if (msg.size !== undefined) {
        pending.res.setHeader("Content-Length", String(msg.size));
      }
      pending.res.setHeader(
        "Content-Disposition",
        encodeContentDisposition(pending.token.disposition, msg.fileName ?? "download"),
      );
      pending.res.flushHeaders();
      pending.headersSent = true;
      pending.flowControl = msg.flowControl === true;
      if (pending.head) {
        pending.finished = true;
        this.pendingStreams.delete(pending.streamId);
        pending.res.end();
        // Legacy proxies do not understand head and would otherwise stream the file.
        this.sendCancel(pending.socket, pending.streamId);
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
    clearTimeout(pending.metadataTimer);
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

  private handleUploadResponse(
    proxyId: string,
    msg: ControlMessage<"remote_file_upload_stream_response">,
  ): boolean {
    const pending = this.pendingUploads.get(msg.uploadId);
    if (!pending) return true;
    if (pending.token.proxyId !== proxyId) {
      this.deps.logger.warn(
        { uploadId: msg.uploadId, expectedProxyId: pending.token.proxyId, proxyId },
        "Remote file upload response ignored: proxy mismatch",
      );
      return true;
    }
    pending.finished = true;
    this.pendingUploads.delete(msg.uploadId);
    if (pending.responseTimer) clearTimeout(pending.responseTimer);
    pending.releaseWindow?.();
    if (!msg.success) {
      this.writeJsonError(
        pending.res,
        statusForErrorCode(msg.errorCode),
        msg.error ?? "上传文件失败",
        msg.errorCode,
      );
      return true;
    }
    pending.res.status(200).json({
      sessionId: msg.sessionId,
      success: true,
      path: msg.path,
    });
    return true;
  }

  private failStream(streamId: string, status: number, error: string, errorCode?: string): void {
    const pending = this.pendingStreams.get(streamId);
    if (!pending) return;
    pending.finished = true;
    this.pendingStreams.delete(streamId);
    clearTimeout(pending.metadataTimer);
    this.sendCancel(pending.socket, streamId);
    if (!pending.headersSent) {
      this.writeJsonError(pending.res, status, error, errorCode);
    } else {
      pending.res.destroy(new Error(error));
    }
  }

  private failUpload(uploadId: string, status: number, error: string, errorCode?: string): void {
    const pending = this.pendingUploads.get(uploadId);
    if (!pending) return;
    pending.finished = true;
    this.pendingUploads.delete(uploadId);
    if (pending.responseTimer) clearTimeout(pending.responseTimer);
    pending.releaseWindow?.();
    this.sendUploadCancel(pending.socket, uploadId);
    this.deps.logger.info(
      { uploadId, proxyId: pending.token.proxyId, status, receivedBytes: pending.receivedBytes },
      "Remote file HTTP upload interrupted",
    );
    if (pending.res.destroyed) return;
    if (!pending.res.headersSent) {
      this.writeJsonError(pending.res, status, error, errorCode);
    } else {
      pending.res.destroy(new Error(error));
    }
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

  private sendUploadCancel(proxyWs: WebSocket, uploadId: string): void {
    if (proxyWs.readyState !== WebSocket.OPEN) return;
    proxyWs.send(serializeControl({ type: "remote_file_upload_stream_cancel", uploadId }));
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
