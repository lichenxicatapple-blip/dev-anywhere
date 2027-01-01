import WebSocket from "ws";
import { readFileSync, existsSync } from "node:fs";
import type { networkInterfaces } from "node:os";
import { dirname } from "node:path";
import { PROXY_ID_PATH } from "../common/paths.js";
import { authBlocked, requestProxyTicket } from "../common/device-auth.js";
import {
  InvalidIdentity,
  loadIdentity,
  relayTarget,
  type DeviceIdentity,
} from "../common/device-identity.js";
import { nanoid } from "nanoid";
import { EventEmitter } from "node:events";
import {
  compareProxyRelayProtocolVersions,
  createFSM,
  isProxyProtocolRejectDirection,
  ProxyProtocolAdmissionDirection,
  RELAY_JSON_MESSAGE_MAX_BYTES,
  RELAY_CONTROL_PROTOCOL_VERSION,
  REMOTE_DESKTOP_VERSIONS,
  SUBAGENT_VERSIONS,
  RelayCloseCode,
  RelayControlSchema,
  serializeControl,
  type MessageEnvelope,
  type PreviewScope,
  E2EE_MAX_FRAME_BYTES,
  type ProxyProtocolAdmissionDirectionType,
  type ProxyProtocolRejectDirection,
} from "@dev-anywhere/shared";
import { atomicWriteFileSync } from "../common/atomic-write.js";
import { serviceLogger } from "../common/logger.js";
import type { ClipboardReceiver } from "./clipboard-upload.js";
import { ProxyE2ee } from "./e2ee.js";
import { MemoryMessageQueue } from "./message-queue.js";
import { RelayRecovery } from "./relay-recovery.js";
import { PROXY_VERSION } from "../version.js";

export function proxyOsName(platform: NodeJS.Platform = process.platform): string | undefined {
  return (
    { darwin: "macOS", win32: "Windows", linux: "Linux" } as Partial<
      Record<NodeJS.Platform, string>
    >
  )[platform];
}

// 指数退避上限 30 秒
const MAX_BACKOFF_MS = 30000;
// 退避基数 1 秒
const BASE_BACKOFF_MS = 1000;
// 消息队列上限
const MAX_QUEUE_SIZE = 10000;
// proxy 侧主动心跳：网络切换时本机 TCP/WebSocket 可能保持半开，不能只等 close 事件。
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10000;
const WAKE_PROBE_TIMEOUT_MS = 1_800;
// Covers both the HTTP/WebSocket handshake and Relay registration. A transport which opens but
// never admits this Proxy is no more usable than one which never opens.
const DEFAULT_READY_TIMEOUT_MS = 10_000;

function isSourceControlRpc(raw: string): boolean {
  // Avoid parsing unrelated terminal and chat traffic on the unpaired path.
  if (!raw.includes("source_control_") && !raw.includes("\\u")) return false;
  try {
    const type: unknown = JSON.parse(raw)?.type;
    return typeof type === "string" && type.startsWith("source_control_");
  } catch {
    return false;
  }
}

export const RELAY_CONNECTION_WEBSOCKET_OPTIONS = {
  maxPayload: E2EE_MAX_FRAME_BYTES,
  perMessageDeflate: {
    clientNoContextTakeover: true,
    serverNoContextTakeover: true,
    threshold: 32 * 1024,
    concurrencyLimit: 4,
    zlibDeflateOptions: {
      level: 3,
      memLevel: 7,
    },
  },
} as const;
export const RelayConnectionState = {
  DISCONNECTED: "disconnected",
  CONNECTING: "connecting",
  REGISTERING: "registering",
  SYNCED: "synced",
  WAITING_RECONNECT: "waiting_reconnect",
  BLOCKED_REMOTE: "blocked_remote",
  CLOSED: "closed",
} as const;
export type RelayConnectionState = (typeof RelayConnectionState)[keyof typeof RelayConnectionState];

// 合法的 WS 连接状态转移
// CLOSED 是终态；connect 流转: DISCONNECTED → CONNECTING → REGISTERING → SYNCED
// 断线: SYNCED/REGISTERING/CONNECTING → WAITING_RECONNECT → CONNECTING
// 主动关: 任意 → CLOSED
const RELAY_TRANSITIONS: Record<RelayConnectionState, readonly RelayConnectionState[]> = {
  [RelayConnectionState.DISCONNECTED]: [
    RelayConnectionState.CONNECTING,
    RelayConnectionState.BLOCKED_REMOTE,
    RelayConnectionState.CLOSED,
  ],
  [RelayConnectionState.CONNECTING]: [
    RelayConnectionState.REGISTERING,
    RelayConnectionState.WAITING_RECONNECT,
    RelayConnectionState.BLOCKED_REMOTE,
    RelayConnectionState.CLOSED,
  ],
  [RelayConnectionState.REGISTERING]: [
    RelayConnectionState.SYNCED,
    RelayConnectionState.WAITING_RECONNECT,
    RelayConnectionState.BLOCKED_REMOTE,
    RelayConnectionState.CLOSED,
  ],
  [RelayConnectionState.SYNCED]: [
    RelayConnectionState.WAITING_RECONNECT,
    RelayConnectionState.BLOCKED_REMOTE,
    RelayConnectionState.CLOSED,
  ],
  [RelayConnectionState.WAITING_RECONNECT]: [
    RelayConnectionState.CONNECTING,
    RelayConnectionState.BLOCKED_REMOTE,
    RelayConnectionState.CLOSED,
  ],
  [RelayConnectionState.BLOCKED_REMOTE]: [
    RelayConnectionState.CONNECTING,
    RelayConnectionState.CLOSED,
  ],
  [RelayConnectionState.CLOSED]: [],
};

interface RelayConnectionOptions {
  clipboard?: ClipboardReceiver;
  // 自定义 proxyId 文件路径，测试时使用临时目录
  proxyIdPath?: string;
  // proxy 显示名称，注册时发送给 relay
  name?: string;
  // 发布包版本会随注册消息上报；Relay 用它做可观测性，响应自己的精确版本供自动升级。
  version?: string;
  // 测试/特殊部署覆盖；生产默认值见 DEFAULT_HEARTBEAT_*。
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  readyTimeoutMs?: number;
  now?: () => number;
  networkInterfaces?: typeof networkInterfaces;
}

// 管理代理到中转服务器的出站 WebSocket 连接，支持自动重连和消息队列
export class RelayConnection extends EventEmitter {
  private ws: WebSocket | null = null;
  private proxyId: string;
  private relayUrl: string;
  private queue: MemoryMessageQueue = new MemoryMessageQueue();
  private reconnectAttempt: number = 0;
  private readonly now: () => number;
  private readonly recovery: RelayRecovery;
  private reconnectTimer?: { timer: NodeJS.Timeout; deadline: number };
  private readyTimeout:
    | {
        socket: WebSocket;
        timer: NodeJS.Timeout;
        deadline: number;
      }
    | undefined;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private probe?: { timer: NodeJS.Timeout; payload: string };
  private probeSequence = 0;
  private fsm = createFSM({
    initial: RelayConnectionState.DISCONNECTED as RelayConnectionState,
    transitions: RELAY_TRANSITIONS,
    onTransition: (from, to) =>
      serviceLogger.info({ from, to }, "RelayConnection state transition"),
    onRejected: (from, to, isAbsorbing) =>
      serviceLogger[isAbsorbing ? "debug" : "warn"](
        { from, to },
        isAbsorbing
          ? "Late event after absorbing state, ignored"
          : "Invalid relay connection transition rejected",
      ),
  });
  private name?: string;
  private readonly profileDir: string;
  private identity?: DeviceIdentity;
  private e2ee?: ProxyE2ee;
  private readonly clipboard?: ClipboardReceiver;
  desktopCipher(scope: PreviewScope, leaseId: string) {
    if (!this.e2ee) throw new Error("Desktop requires a secure binding");
    return this.e2ee.desktop(scope, leaseId);
  }
  private clearBindings() {
    this.e2ee?.destroy();
    this.e2ee = undefined;
  }
  private identityError?: InvalidIdentity;
  private ticketRequest?: AbortController;
  private blockedByAuth = false;
  private version: string;
  private heartbeatIntervalMs: number;
  private heartbeatTimeoutMs: number;
  private readyTimeoutMs: number;
  private protocolAdmissionDirection: ProxyProtocolAdmissionDirectionType =
    ProxyProtocolAdmissionDirection.COMPATIBLE;
  private disconnectedNotified = false;
  subagentsEnabled = true;
  subagentConnection?: { id: string; crossProxy: boolean; syncSeq: number };

  constructor(relayUrl: string, options?: RelayConnectionOptions) {
    super();
    this.clipboard = options?.clipboard;
    this.relayUrl = relayTarget(relayUrl).ws;
    this.now = options?.now ?? Date.now;
    this.recovery = new RelayRecovery(this.now, options?.networkInterfaces);
    const idPath = options?.proxyIdPath ?? PROXY_ID_PATH;
    this.profileDir = dirname(idPath);
    try {
      this.identity = loadIdentity(this.profileDir, this.relayUrl);
    } catch (error) {
      if (!(error instanceof InvalidIdentity)) throw error;
      this.identityError = error;
    }
    this.proxyId = this.identity?.proxyId ?? this.loadOrCreateProxyId(idPath);
    this.name = options?.name;
    this.version = options?.version ?? PROXY_VERSION;
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    const configuredReadyTimeoutMs = options?.readyTimeoutMs;
    this.readyTimeoutMs =
      typeof configuredReadyTimeoutMs === "number" &&
      Number.isSafeInteger(configuredReadyTimeoutMs) &&
      configuredReadyTimeoutMs > 0
        ? configuredReadyTimeoutMs
        : DEFAULT_READY_TIMEOUT_MS;
  }

  // 从文件读取或生成新的 proxyId，生成后持久化到文件
  private loadOrCreateProxyId(idPath: string): string {
    if (existsSync(idPath)) {
      const existing = readFileSync(idPath, "utf-8").trim();
      if (existing.length > 0) {
        return existing;
      }
    }

    const id = nanoid(21);
    atomicWriteFileSync(idPath, id, { ensureDir: true });
    return id;
  }

  // 连接到 relay server
  connect(): void {
    // Auth blocks require a local reload. Protocol blocks require a compatible bootstrap.
    if (!this.fsm.is(RelayConnectionState.DISCONNECTED)) return;
    if (!this.fsm.tryTransitionTo(RelayConnectionState.CONNECTING)) return;
    this.doConnect();
  }

  get authBlocked(): boolean {
    return this.blockedByAuth;
  }

  get usingDevice(): boolean {
    return !!this.identity;
  }

  get deviceIdentity(): DeviceIdentity | undefined {
    return this.identity;
  }

  async bootstrapTicket(signal?: AbortSignal): Promise<string | undefined> {
    const identity = this.identity;
    try {
      if (this.identityError) throw this.identityError;
      return identity && (await requestProxyTicket(identity, signal));
    } catch (error) {
      // The stable probe may be the only remaining connection when the Relay
      // protocol is older. A retired request must not block a new login.
      if (!signal?.aborted && this.identity === identity && authBlocked(error))
        this.blockAuth(String(error));
      throw error;
    }
  }

  reloadAuth(input: { relayKey: string; proxyId: string }): boolean {
    if (
      input.relayKey !== relayTarget(this.relayUrl).relayKey ||
      input.proxyId !== this.proxyId ||
      this.fsm.is(RelayConnectionState.CLOSED)
    )
      return false;
    const identity = loadIdentity(this.profileDir, this.relayUrl);
    if (!identity || identity.proxyId !== this.proxyId) return false;
    this.identity = identity;
    this.identityError = undefined;
    this.blockedByAuth = false;
    this.stopTimers();
    const socket = this.ws;
    this.ws = null;
    socket?.terminate();
    this.reconnectAttempt = 0;
    if (this.fsm.is(RelayConnectionState.SYNCED) || this.fsm.is(RelayConnectionState.REGISTERING)) {
      this.fsm.tryTransitionTo(RelayConnectionState.WAITING_RECONNECT);
      this.emitDisconnectedOnce();
    }
    if (
      !this.fsm.is(RelayConnectionState.CONNECTING) &&
      !this.fsm.tryTransitionTo(RelayConnectionState.CONNECTING)
    )
      return false;
    this.doConnect();
    return true;
  }

  private blockAuth(reason: string): void {
    if (this.blockedByAuth || this.fsm.is(RelayConnectionState.CLOSED)) return;
    this.stopTimers();
    const socket = this.ws;
    this.ws = null;
    this.blockedByAuth = true;
    if (!this.fsm.is(RelayConnectionState.BLOCKED_REMOTE)) {
      this.fsm.tryTransitionTo(RelayConnectionState.BLOCKED_REMOTE);
    }
    // Never replay traffic from a revoked credential after a later approval.
    for (const raw of this.queue.drain()) this.emit("envelope_dropped", raw);
    socket?.terminate();
    serviceLogger.warn(
      { reason, proxyId: this.proxyId },
      "Relay device authorization unavailable or revoked. Run dev-anywhere login to pair again. Local sessions remain active.",
    );
    this.emit("auth_blocked");
    this.emitDisconnectedOnce();
  }

  private doConnect(): void {
    this.recovery.onDial((woke) => this.observeConnection(woke));
    if (this.identityError) return this.blockAuth(this.identityError.message);
    if (!this.identity) return this.openSocket();
    const request = new AbortController();
    this.ticketRequest = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.readyTimeoutMs)]);
    void requestProxyTicket(this.identity, signal).then(
      (ticket) => {
        if (this.ticketRequest !== request) return;
        this.ticketRequest = undefined;
        this.openSocket(ticket);
      },
      (error: unknown) => {
        if (this.ticketRequest !== request) return;
        this.ticketRequest = undefined;
        if (authBlocked(error)) return this.blockAuth(String(error));
        serviceLogger.warn({ error: String(error) }, "Could not acquire Proxy ticket");
        this.waitForReconnect(error);
      },
    );
  }

  private openSocket(ticket?: string): void {
    try {
      const base = this.relayUrl + "/proxy";
      this.ws = new WebSocket(
        base,
        ticket
          ? { ...RELAY_CONNECTION_WEBSOCKET_OPTIONS, headers: { "x-proxy-ticket": ticket } }
          : RELAY_CONNECTION_WEBSOCKET_OPTIONS,
      );
      const socket = this.ws;
      let socketError: Error | undefined;
      let warnedUnpairedSourceControl = false;
      this.startReadyTimeout(socket);

      socket.on("open", () => {
        if (this.ws !== socket) return;
        if (this.expiredDuringSleep(socket)) return;
        // open 属异步回调，若同步 close() 已先切 CLOSED，REGISTERING 会被拒，需跳过后续 register
        if (!this.fsm.tryTransitionTo(RelayConnectionState.REGISTERING)) return;
        serviceLogger.info(
          { proxyId: this.proxyId, url: base, deviceAuth: !!ticket },
          "Connected to relay server",
        );
        const osName = proxyOsName();
        socket.send(
          serializeControl({
            type: "proxy_register",
            ...(this.subagentsEnabled ? { subagentVersions: [...SUBAGENT_VERSIONS] } : {}),
            ...(ticket && this.relayUrl.startsWith("wss://")
              ? { remoteDesktopVersions: [...REMOTE_DESKTOP_VERSIONS] }
              : {}),
            protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
            proxyId: this.proxyId,
            ...(this.name ? { name: this.name } : {}),
            ...(osName ? { osName } : {}),
            proxyVersion: this.version,
          }),
        );
      });

      socket.on("message", (data, isBinary) => {
        // A superseded socket must not admit a newer attempt or clear its timers.
        if (this.ws !== socket) return;
        const buf = data as Buffer;
        if (isBinary) {
          if (this.fsm.current() !== RelayConnectionState.SYNCED) {
            this.rejectRelayProtocol(socket, "binary message before registration");
            return;
          }
          this.recordInbound();
          if (this.e2ee) return this.e2ee.frame(buf);
          serviceLogger.warn(
            { bytes: buf.length },
            "Unexpected binary message on Relay control connection",
          );
          return;
        }
        if (buf.length > RELAY_JSON_MESSAGE_MAX_BYTES) {
          serviceLogger.warn(
            { size: buf.length },
            "JSON message from relay rejected: exceeds max size",
          );
          if (this.fsm.current() !== RelayConnectionState.SYNCED) {
            this.rejectRelayProtocol(socket, "oversized message before registration");
          }
          return;
        }
        const raw = buf.toString();
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
          if (!msg || typeof msg.type !== "string") throw new Error("Missing Relay message type");
        } catch {
          serviceLogger.warn("Invalid JSON message from relay, dropped");
          if (this.fsm.current() !== RelayConnectionState.SYNCED) {
            this.rejectRelayProtocol(socket, "invalid message before registration");
          }
          return;
        }
        if (msg.type === "proxy_register_response") {
          // CLOSED is absorbing: a response already queued by ws after close() has no effect.
          if (this.fsm.current() === RelayConnectionState.CLOSED) return;
          if (this.fsm.current() !== RelayConnectionState.REGISTERING) {
            this.rejectRelayProtocol(socket, "unexpected registration response");
            return;
          }
          const response = RelayControlSchema.safeParse(msg);
          if (!response.success || response.data.type !== "proxy_register_response") {
            const direction = compareProxyRelayProtocolVersions(
              RELAY_CONTROL_PROTOCOL_VERSION,
              msg.protocolVersion,
            );
            serviceLogger.warn(
              { direction, issues: response.success ? undefined : response.error.issues },
              "Invalid Proxy registration response; terminating relay connection",
            );
            this.rejectRelayProtocol(
              socket,
              "invalid registration response",
              direction === ProxyProtocolAdmissionDirection.COMPATIBLE
                ? ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH
                : direction,
            );
            return;
          }
          const { status, relayVersion, connectionId } = response.data;
          if (this.expiredDuringSleep(socket)) return;
          serviceLogger.info({ status, relayVersion }, "Received register response");
          if (!this.fsm.tryTransitionTo(RelayConnectionState.SYNCED)) return;
          this.clearReadyTimeout(socket);
          this.reconnectAttempt = 0;
          this.recovery.resetNetwork();
          this.protocolAdmissionDirection = ProxyProtocolAdmissionDirection.COMPATIBLE;
          this.subagentConnection =
            this.subagentsEnabled && response.data.subagentVersion === 1
              ? {
                  id: connectionId,
                  crossProxy: response.data.crossProxySubagents === true,
                  syncSeq: 0,
                }
              : undefined;
          if (this.identity) {
            this.e2ee = new ProxyE2ee(
              this.identity,
              (wire) => {
                if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
                socket.send(wire, { binary: typeof wire !== "string", compress: false });
              },
              (message) => {
                if (this.ws === socket) this.emit("message", message);
              },
              this.clipboard,
            );
          }
          this.startHeartbeat();
          this.flushQueue();
          this.emit("relay_version", relayVersion);
          this.emit("stream_connection", connectionId);
          this.disconnectedNotified = false;
          this.emit("connected");
          return;
        }
        if (this.fsm.current() !== RelayConnectionState.SYNCED) {
          this.rejectRelayProtocol(socket, "message before registration response");
          return;
        }
        this.recordInbound();
        if (this.e2ee) return this.e2ee.control(msg);
        if (msg.type === "remote_desktop_command") return;
        if (msg.type.startsWith("source_control_")) {
          if (!warnedUnpairedSourceControl) {
            warnedUnpairedSourceControl = true;
            serviceLogger.warn(
              "Ignoring Source Control requests on an unpaired Relay connection (E2EE required)",
            );
          }
          return;
        }
        this.emit("message", msg);
      });

      socket.on("unexpected-response", (_request, response) => {
        response.resume();
        if (this.ws !== socket) return;
        if (!ticket && (response.statusCode === 401 || response.statusCode === 403)) {
          this.blockAuth("proxy_ticket_required");
        } else {
          // A ticket can expire during a network stall or Relay restart.
          this.retireSocket(socket);
        }
      });

      socket.on("close", (code: number, reason: Buffer) => {
        if (this.ws !== socket) {
          serviceLogger.debug({ code }, "Close from inactive Relay socket ignored");
          return;
        }
        this.clearReadyTimeout(socket);
        this.stopHeartbeat();
        this.ws = null;
        const closeMeta = { code, reason: reason.toString() || undefined };
        if (code === RelayCloseCode.PROXY_AUTH_REVOKED) {
          this.blockAuth("device_revoked");
        } else if (code === RelayCloseCode.PROXY_PROTOCOL_REJECTED) {
          const direction = isProxyProtocolRejectDirection(closeMeta.reason)
            ? closeMeta.reason
            : ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH;
          this.applyProtocolRejection(direction, "websocket", closeMeta);
        } else if (this.fsm.current() !== RelayConnectionState.CLOSED) {
          serviceLogger.info(closeMeta, "Relay connection closed unexpectedly");
          this.waitForReconnect(socketError);
        } else {
          serviceLogger.info(closeMeta, "Relay connection closed");
        }
      });

      socket.on("error", (err) => {
        if (this.ws !== socket) return;
        socketError = err;
        serviceLogger.error({ error: String(err) }, "Relay connection error");
      });

      socket.on("pong", (data: Buffer) => {
        if (this.ws !== socket || !this.probe || data.toString() !== this.probe.payload) return;
        this.clearHeartbeatTimeout();
      });
    } catch (err) {
      serviceLogger.error({ error: String(err) }, "Failed to create relay connection");
      this.waitForReconnect(err);
    }
  }

  private observeConnection(woke: boolean): void {
    if (this.fsm.is(RelayConnectionState.WAITING_RECONNECT)) {
      const delay = this.recovery.retryDelay(woke);
      const pending = this.reconnectTimer;
      if (pending && (pending.deadline <= this.now() || delay === 0)) {
        this.runReconnect(pending.timer);
      } else if (delay !== undefined) {
        this.scheduleReconnect(delay);
      }
    } else if (this.readyTimeout && this.now() >= this.readyTimeout.deadline) {
      this.expireReady(this.readyTimeout.socket, woke);
    } else if (woke && this.fsm.is(RelayConnectionState.SYNCED)) {
      this.probeAfterWake();
    }
  }

  private startReadyTimeout(socket: WebSocket): void {
    this.clearReadyTimeout();
    const timer = setTimeout(() => {
      if (this.readyTimeout?.timer === timer) this.expireReady(socket, this.recovery.consumeWake());
    }, this.readyTimeoutMs);
    timer.unref();
    this.readyTimeout = { socket, timer, deadline: this.now() + this.readyTimeoutMs };
  }

  // The first open/registration callback may precede both overdue timers on resume.
  private expiredDuringSleep(socket: WebSocket): boolean {
    const woke = this.recovery.consumeWake();
    if (!this.readyTimeout || this.now() < this.readyTimeout.deadline) return false;
    this.expireReady(socket, woke);
    return true;
  }

  private expireReady(socket: WebSocket, woke: boolean): void {
    if (this.ws !== socket || this.readyTimeout?.socket !== socket) return;
    serviceLogger.warn(
      { timeoutMs: this.readyTimeoutMs, state: this.fsm.current() },
      "Relay connection did not become ready in time",
    );
    this.retireSocket(socket, woke);
  }

  private clearReadyTimeout(socket?: WebSocket): void {
    if (!this.readyTimeout || (socket && this.readyTimeout.socket !== socket)) return;
    clearTimeout(this.readyTimeout.timer);
    this.readyTimeout = undefined;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0 || this.heartbeatTimeoutMs <= 0) return;

    const timer = setInterval(() => {
      if (this.heartbeatTimer !== timer) return;
      if (this.recovery.consumeWake()) this.probeAfterWake();
      else this.sendHeartbeat(this.heartbeatTimeoutMs);
    }, this.heartbeatIntervalMs);
    timer.unref();
    this.heartbeatTimer = timer;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearHeartbeatTimeout();
  }

  private clearHeartbeatTimeout(): void {
    clearTimeout(this.probe?.timer);
    this.probe = undefined;
  }

  private recordInbound(): void {
    this.clearHeartbeatTimeout();
    if (this.recovery.consumeWake()) this.startHeartbeat();
  }

  private probeAfterWake(): void {
    // Replace the pre-sleep probe and rebase the normal heartbeat interval on resume.
    this.startHeartbeat();
    if (this.heartbeatTimer)
      this.sendHeartbeat(Math.min(WAKE_PROBE_TIMEOUT_MS, this.heartbeatTimeoutMs));
  }

  private sendHeartbeat(timeoutMs: number): void {
    const ws = this.ws;
    if (!ws || !this.fsm.is(RelayConnectionState.SYNCED) || this.probe) return;
    if (ws.readyState !== WebSocket.OPEN) {
      this.retireSocket(ws);
      return;
    }

    const payload = String(++this.probeSequence);
    const fail = (reason: string) => {
      if (this.ws !== ws || this.probe?.payload !== payload) return;
      if (this.recovery.consumeWake()) {
        this.probeAfterWake();
        return;
      }
      serviceLogger.warn({ reason, timeoutMs }, "Relay connection heartbeat failed");
      this.retireSocket(ws);
    };
    const timer = setTimeout(() => fail("pong timeout"), timeoutMs);
    timer.unref();
    this.probe = { timer, payload };
    try {
      ws.ping(payload, true, (err) => {
        if (err) fail(String(err));
      });
    } catch (err) {
      fail(String(err));
    }
  }

  // Never rely on when (or whether) terminate triggers close. Detach this attempt first.
  private retireSocket(socket: WebSocket, woke = false): void {
    if (this.ws !== socket) return;
    this.ws = null;
    this.clearReadyTimeout(socket);
    this.stopHeartbeat();
    this.waitForReconnect(undefined, woke);
    try {
      socket.terminate();
    } catch (error) {
      serviceLogger.debug({ error: String(error) }, "Retired Relay socket was already closed");
    }
  }

  private rejectRelayProtocol(
    ws: WebSocket,
    detail: string,
    direction: ProxyProtocolRejectDirection = ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH,
  ): void {
    if (this.ws !== ws || this.fsm.current() === RelayConnectionState.CLOSED) return;
    this.clearReadyTimeout(ws);
    this.stopHeartbeat();
    serviceLogger.warn({ detail, direction }, "Relay control protocol rejected");
    // Retire ownership before initiating the close handshake. A real ws peer normally echoes our
    // 4405 close code asynchronously; leaving this socket current would make the close handler
    // emit a second `disconnected` notification for the same rejection.
    this.ws = null;
    ws.close(RelayCloseCode.PROXY_PROTOCOL_REJECTED, direction);
    this.applyProtocolRejection(direction, "local_validation");
  }

  /** Apply a result from the stable HTTP bootstrap channel. */
  applyProtocolAdmission(direction: ProxyProtocolAdmissionDirectionType): void {
    if (this.blockedByAuth) return;
    if (direction === ProxyProtocolAdmissionDirection.COMPATIBLE) {
      if (!this.fsm.is(RelayConnectionState.BLOCKED_REMOTE)) return;
      this.protocolAdmissionDirection = direction;
      if (!this.fsm.tryTransitionTo(RelayConnectionState.CONNECTING)) return;
      serviceLogger.info("Relay control protocol is compatible; reconnecting");
      this.doConnect();
      return;
    }
    this.applyProtocolRejection(direction, "http_bootstrap");
  }

  private applyProtocolRejection(
    direction: ProxyProtocolRejectDirection,
    source: "websocket" | "http_bootstrap" | "local_validation",
    closeMeta?: { code: number; reason?: string },
  ): void {
    const previousState = this.fsm.current();
    if (previousState === RelayConnectionState.CLOSED) return;
    if (
      direction === ProxyProtocolAdmissionDirection.RELAY_OUTDATED &&
      previousState === RelayConnectionState.BLOCKED_REMOTE
    ) {
      return;
    }

    this.stopTimers();
    const socket = this.ws;
    this.ws = null;
    this.protocolAdmissionDirection = direction;

    const targetState =
      direction === ProxyProtocolAdmissionDirection.RELAY_OUTDATED
        ? RelayConnectionState.BLOCKED_REMOTE
        : RelayConnectionState.CLOSED;
    if (!this.fsm.tryTransitionTo(targetState)) return;

    serviceLogger.warn(
      { direction, source, previousState, ...closeMeta },
      direction === ProxyProtocolAdmissionDirection.RELAY_OUTDATED
        ? "Relay control protocol is older; WebSocket retries paused"
        : direction === ProxyProtocolAdmissionDirection.PROXY_OUTDATED
          ? "Proxy control protocol is older; waiting for Proxy update"
          : "Proxy/Relay control protocol mismatch; retries stopped",
    );
    this.emit("protocol_blocked", { direction, source });

    // When HTTP wins the race, own and retire the in-flight WebSocket first. Its eventual close is
    // stale and therefore cannot emit another disconnect or start another reconnect chain.
    if (socket) {
      try {
        socket.terminate();
      } catch (error) {
        serviceLogger.debug(
          { error: String(error), direction },
          "Protocol-blocked Relay socket was already closed",
        );
      }
    }
    if (previousState !== RelayConnectionState.DISCONNECTED) this.emitDisconnectedOnce();
  }

  private emitDisconnectedOnce(): void {
    this.clearBindings();
    if (this.disconnectedNotified) return;
    this.subagentConnection = undefined;
    this.disconnectedNotified = true;
    this.emit("disconnected");
  }

  // 将队列中缓存的消息依次发送到 relay
  private flushQueue(): void {
    for (const raw of this.queue.drain()) {
      this.sendRawNow(raw);
    }
  }

  private waitForReconnect(error?: unknown, woke = this.recovery.consumeWake()): void {
    if (this.ws || !this.fsm.tryTransitionTo(RelayConnectionState.WAITING_RECONNECT)) return;
    const backoff =
      Math.random() *
      Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this.reconnectAttempt));
    const recoveryDelay = this.recovery.retryDelay(woke, error);
    this.scheduleReconnect(Math.min(backoff, recoveryDelay ?? backoff));
    this.emitDisconnectedOnce();
  }

  // All triggers compete for the same earliest deadline. Rescheduling never counts as a dial.
  private scheduleReconnect(delay: number): void {
    if (this.ws || !this.fsm.is(RelayConnectionState.WAITING_RECONNECT)) return;
    const deadline = this.now() + delay;
    if (this.reconnectTimer && this.reconnectTimer.deadline <= deadline) return;
    clearTimeout(this.reconnectTimer?.timer);
    serviceLogger.info(
      { attempt: this.reconnectAttempt + 1, backoffMs: Math.round(delay) },
      "Scheduling reconnect",
    );
    const timer = setTimeout(() => this.runReconnect(timer), delay);
    this.reconnectTimer = { timer, deadline };
  }

  private runReconnect(timer: NodeJS.Timeout): void {
    if (
      this.reconnectTimer?.timer !== timer ||
      this.ws ||
      !this.fsm.is(RelayConnectionState.WAITING_RECONNECT)
    )
      return;
    clearTimeout(timer);
    this.reconnectTimer = undefined;
    this.recovery.consumeWake();
    if (!this.fsm.tryTransitionTo(RelayConnectionState.CONNECTING)) return;
    this.reconnectAttempt++;
    this.doConnect();
  }

  private stopTimers(): void {
    this.ticketRequest?.abort();
    this.ticketRequest = undefined;
    this.recovery.stop();
    clearTimeout(this.reconnectTimer?.timer);
    this.reconnectTimer = undefined;
    this.clearReadyTimeout();
    this.stopHeartbeat();
  }

  // 发送 MessageEnvelope 到 relay，离线时自动入队
  sendEnvelope(envelope: MessageEnvelope): void {
    // Lists are full snapshots, reconstructed on registration. Never replay a stale binding.
    if (envelope.type === "session_list" && !this.fsm.is(RelayConnectionState.SYNCED)) return;
    const raw = JSON.stringify(envelope);
    this.sendRaw(raw);
  }

  // 发送 binary PTY 帧到 relay，断线时直接丢弃不入队
  // 接受 Uint8Array 而非强制 Buffer：encodeBinaryFrame 在 shared 包返回 Uint8Array，
  // ws.send 在底层同样支持 Uint8Array，无需额外 Buffer.from 拷贝。
  sendBinary(data: Uint8Array): void {
    if (
      this.fsm.current() === RelayConnectionState.SYNCED &&
      this.ws?.readyState === WebSocket.OPEN
    ) {
      if (this.identity) this.e2ee?.binary(data);
      else this.ws.send(data, { binary: true, compress: false });
    }
    // binary 帧无队列，断线丢弃
  }

  // 发送原始 JSON 字符串到 relay，根据 connectionState 决定直发、入队或丢弃
  sendRawNow(raw: string): boolean {
    if (!this.fsm.is(RelayConnectionState.SYNCED) || this.ws?.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (this.identity) return this.e2ee?.raw(raw) ?? false;
    // Unpaired development connections have no authenticated private channel.
    if (isSourceControlRpc(raw)) return false;
    this.ws.send(raw);
    return true;
  }

  sendRaw(raw: string): void {
    if (
      this.fsm.current() === RelayConnectionState.SYNCED &&
      this.ws?.readyState === WebSocket.OPEN
    ) {
      this.sendRawNow(raw);
    } else if (isSourceControlRpc(raw)) {
      // The request token is valid only on the original connection.
      return;
    } else if (this.blockedByAuth) {
      this.emit("envelope_dropped", raw);
    } else if (this.fsm.current() === RelayConnectionState.CLOSED) {
      serviceLogger.warn("Message discarded: connection is closed");
    } else {
      if (this.queue.size() >= MAX_QUEUE_SIZE) {
        const dropped = this.queue.dropOldest();
        serviceLogger.warn(
          { maxSize: MAX_QUEUE_SIZE },
          "Message queue overflow, oldest message dropped",
        );
        // 通知订阅方（WorkerRegistry）补偿被丢的 envelope，例如清理 pending 审批
        if (dropped !== null) this.emit("envelope_dropped", dropped);
      }
      this.queue.enqueue(raw);
      serviceLogger.debug({ queueSize: this.queue.size() }, "Message queued during disconnect");
    }
  }

  // 主动关闭连接，发送 proxy_disconnect 通知 relay 立即清理，不触发重连
  close(): void {
    // 幂等：已 CLOSED 直接跳过，避免 FSM 抛 closed -> closed
    if (this.fsm.is(RelayConnectionState.CLOSED)) return;
    const wasSynced = this.fsm.is(RelayConnectionState.SYNCED);
    this.fsm.tryTransitionTo(RelayConnectionState.CLOSED);
    this.clearBindings();
    this.stopTimers();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      if (socket.readyState === WebSocket.OPEN) {
        // proxy_disconnect is application traffic and must never be emitted before admission.
        if (wasSynced) {
          socket.send(serializeControl({ type: "proxy_disconnect", proxyId: this.proxyId }));
        }
        socket.close();
      } else {
        socket.terminate();
      }
    }
  }

  // 获取当前 proxyId
  getProxyId(): string {
    return this.proxyId;
  }

  // 获取连接状态摘要，用于 CLI status 输出
  getStatus(): {
    connected: boolean;
    connectionState: RelayConnectionState;
    proxyId: string;
    reconnectAttempt: number;
    queueDepth: number;
    authBlocked: boolean;
    protocolAdmissionDirection: ProxyProtocolAdmissionDirectionType;
  } {
    return {
      connected: this.fsm.current() === RelayConnectionState.SYNCED,
      connectionState: this.fsm.current(),
      proxyId: this.proxyId,
      reconnectAttempt: this.reconnectAttempt,
      queueDepth: this.queue.size(),
      authBlocked: this.blockedByAuth,
      protocolAdmissionDirection: this.protocolAdmissionDirection,
    };
  }
}
