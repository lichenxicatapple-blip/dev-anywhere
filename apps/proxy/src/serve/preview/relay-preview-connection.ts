import { randomUUID } from "node:crypto";
import { request, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket from "ws";
import {
  PREVIEW_SOCKET_OPTIONS,
  PreviewChannel,
  type PreviewMessage,
  type PreviewRequest,
  type PreviewResponse,
} from "@dev-anywhere/relay/preview-transport";
import {
  RelayCloseCode,
  WebPreviewRelayStatusSchema,
  type WebPreviewRelayStatus,
} from "@dev-anywhere/shared";
import { authBlocked } from "../../common/device-auth.js";

const DISCONNECTED = "Relay 原生预览连接不可用，请稍后重试";
const DISABLED = "Relay 未配置原生预览源，请升级或配置 Relay";
export const LEGACY_PREVIEW_ERROR = "请先关闭旧版预览进程中的网页预览，再使用 Relay 原生预览";

export class RelayPreviewError extends Error {}

interface ConnectionOptions {
  relayUrl: string;
  proxyId: string;
  connectionId: string;
  getTicket?: (signal: AbortSignal, connectionId: string) => Promise<string>;
}

interface Target {
  gateway: string;
  onDisconnect: () => void;
}

export interface RelayPreviewLease {
  entryUrl: string;
  close: () => void;
}

interface Pending extends Target {
  resolve: (lease: RelayPreviewLease) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

function forward(channel: PreviewChannel, message: PreviewRequest, gateway: string): void {
  const { streamId, method, path, headers, upgrade } = message;
  const stream = channel.open(streamId);
  if (!stream) return channel.send({ type: "cancel", streamId });
  if (!path.startsWith("/") || path.includes("\\") || method === "CONNECT")
    return void stream.destroy();

  // The peer can choose a request path, never a socket, hostname, port or redirect target.
  const url = new URL(gateway);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port)
    return void stream.destroy();
  let socket: Duplex | undefined;
  const cancel = () => stream.destroy();
  const responseHeaders = (response: IncomingMessage) => {
    // Node accepts three-digit application status codes beyond the HTTP range.
    // Reject a bad upstream response here instead of breaking the shared channel.
    if (!response.statusCode || response.statusCode < 100 || response.statusCode > 599) {
      stream.destroy();
      return false;
    }
    channel.send({
      type: "response",
      streamId,
      status: response.statusCode,
      headers: response.headers as PreviewResponse["headers"],
    });
    return true;
  };
  try {
    const upstream = request({
      hostname: "127.0.0.1",
      port: Number(url.port),
      method,
      path,
      agent: false,
      headers: upgrade ? { ...headers, connection: "Upgrade", upgrade: "websocket" } : headers,
    });
    stream.once("close", () => {
      upstream.destroy();
      socket?.destroy();
    });
    upstream.once("error", cancel);
    upstream.once("response", (response) => {
      if (stream.destroyed || !responseHeaders(response)) return void response.destroy();
      response.once("error", cancel);
      response.pipe(stream);
    });
    if (!upgrade) {
      stream.pipe(upstream);
      return;
    }
    upstream.once("upgrade", (response, peer, head) => {
      if (stream.destroyed || !responseHeaders(response)) return void peer.destroy();
      socket = peer;
      peer.once("error", cancel);
      peer.once("close", cancel);
      if (head.length) stream.write(head);
      peer.pipe(stream);
      stream.pipe(peer);
    });
    upstream.end();
  } catch {
    stream.destroy();
  }
}

export class RelayPreviewConnection {
  private channel?: PreviewChannel;
  private controller?: AbortController;
  private reconnect?: NodeJS.Timeout;
  private attempts = 0;
  private status?: WebPreviewRelayStatus;
  private readonly waiters = new Set<(value: WebPreviewRelayStatus) => void>();
  private readonly pending = new Map<string, Pending>();
  private readonly leases = new Map<string, Target>();

  register(options: ConnectionOptions): void {
    this.disconnect();
    this.status = undefined;
    this.attempts = 0;
    this.controller = new AbortController();
    void this.connect(options, this.controller.signal);
  }

  disconnect(): void {
    this.controller?.abort();
    this.controller = undefined;
    clearTimeout(this.reconnect);
    this.channel?.ws.terminate();
    this.channel = undefined;
    this.offline();
  }

  async inspect(): Promise<WebPreviewRelayStatus> {
    if (this.status) return this.status;
    if (!this.controller) return { available: false, error: DISCONNECTED };
    // The first capability request often races the two signed WebSocket handshakes.
    return new Promise((resolve) => {
      const finish = (value: WebPreviewRelayStatus) => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        resolve(value);
      };
      const timer = setTimeout(
        () => finish({ available: false, error: DISCONNECTED }),
        5_000,
      ).unref();
      this.waiters.add(finish);
    });
  }

  acquire(
    previewId: string,
    entryPath: string,
    target: Target,
    signal: AbortSignal,
  ): Promise<RelayPreviewLease> {
    const channel = this.channel;
    if (
      !channel ||
      !this.status?.available ||
      channel.ws.readyState !== WebSocket.OPEN ||
      signal.aborted
    )
      return Promise.reject(new RelayPreviewError(DISCONNECTED));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      // Close and retry may race an in-flight grant for the very same previewId.
      const abort = () => {
        this.pending.delete(requestId);
        cleanup();
        channel.send({ type: "withdraw", requestId });
        reject(
          new RelayPreviewError(
            signal.aborted ? "预览创建已取消" : "Relay 原生预览申请超时，请重试",
          ),
        );
      };
      const timeout = setTimeout(abort, 15_000).unref();
      const cleanup = () => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
      };
      signal.addEventListener("abort", abort, { once: true });
      this.pending.set(requestId, { ...target, resolve, reject, cleanup });
      channel.send({ type: "acquire", requestId, previewId, entryPath });
    });
  }

  private setStatus(status: WebPreviewRelayStatus): void {
    this.status = status;
    for (const resolve of this.waiters) resolve(status);
  }

  private offline(): void {
    this.setStatus({ available: false, error: DISCONNECTED });
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(new RelayPreviewError(DISCONNECTED));
    }
    this.pending.clear();
    const leases = [...this.leases.values()];
    this.leases.clear();
    for (const target of leases) target.onDisconnect();
  }

  private async connect(options: ConnectionOptions, signal: AbortSignal): Promise<void> {
    let ws: WebSocket;
    try {
      const ticket = await options.getTicket?.(
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        options.connectionId,
      );
      if (signal.aborted) return;
      ws = new WebSocket(options.relayUrl.replace(/\/$/u, "") + "/proxy-preview", {
        ...PREVIEW_SOCKET_OPTIONS,
        handshakeTimeout: 10_000,
        headers: ticket ? { "x-proxy-ticket": ticket } : {},
      });
    } catch (error) {
      if (!signal.aborted) {
        this.offline();
        if (!authBlocked(error)) this.retry(options, signal);
      }
      return;
    }
    const timer = setTimeout(() => ws.terminate(), 15_000).unref();
    let registered = false;
    const channel = new PreviewChannel(ws, (message) => {
      if (signal.aborted || this.channel !== channel) return;
      if (!registered) {
        if (message.type !== "capability") return ws.terminate();
        const status = message.enabled
          ? WebPreviewRelayStatusSchema.parse({
              available: true,
              mode: message.mode,
              probeUrl: message.probeUrl,
            })
          : { available: false as const, error: DISABLED };
        registered = true;
        clearTimeout(timer);
        this.attempts = 0;
        this.setStatus(status);
        return;
      }
      this.receive(channel, message);
    });
    this.channel = channel;
    ws.once("open", () => {
      if (signal.aborted) return;
      channel.send({
        type: "register",
        proxyId: options.proxyId,
        connectionId: options.connectionId,
      });
    });
    ws.on("error", () => ws.terminate());
    ws.once("close", (code) => {
      clearTimeout(timer);
      if (signal.aborted || this.channel !== channel) return;
      this.channel = undefined;
      this.offline();
      if (code !== RelayCloseCode.PROXY_AUTH_REVOKED) this.retry(options, signal);
    });
  }

  private retry(options: ConnectionOptions, signal: AbortSignal): void {
    const base = Math.min(30_000, 500 * 2 ** this.attempts++);
    this.reconnect = setTimeout(
      () => {
        if (!signal.aborted) void this.connect(options, signal);
      },
      base * (0.5 + Math.random() / 2),
    ).unref();
  }

  private receive(channel: PreviewChannel, message: PreviewMessage): void {
    if (message.type === "request") {
      const target = this.leases.get(message.leaseId);
      if (!target) return channel.send({ type: "cancel", streamId: message.streamId });
      forward(channel, message, target.gateway);
      return;
    }
    if (message.type !== "leased" && message.type !== "refused") return channel.ws.terminate();
    const pending = this.pending.get(message.requestId);
    if (!pending) {
      if (message.type === "leased") channel.send({ type: "release", leaseId: message.leaseId });
      return;
    }
    this.pending.delete(message.requestId);
    pending.cleanup();
    if (message.type === "refused") return pending.reject(new RelayPreviewError(message.error));
    const { leaseId, entryUrl } = message;
    this.leases.set(leaseId, { gateway: pending.gateway, onDisconnect: pending.onDisconnect });
    pending.resolve({
      entryUrl,
      close: () => {
        if (this.leases.delete(leaseId)) channel.send({ type: "release", leaseId });
      },
    });
  }
}
