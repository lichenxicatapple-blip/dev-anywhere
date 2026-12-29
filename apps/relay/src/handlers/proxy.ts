import { WebSocket } from "ws";
import type { SubagentBridge } from "../subagent-bridge.js";
import type { AgentDelegation } from "../agent-delegation.js";
import {
  compareProxyRelayProtocolVersions,
  isProxyToClientRelayControlType,
  ProxyProtocolAdmissionDirection,
  RELAY_BINARY_FRAME_MAX_BYTES,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayErrorCode,
  RelayCloseCode,
  RELAY_JSON_MESSAGE_MAX_BYTES,
  serializeControl,
  type ProxyProtocolRejectDirection,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import type { E2eeRelay } from "../e2ee.js";
import type { RelayRegistry } from "../registry.js";
import { parseMessage, routeProxyMessage } from "../router.js";
import type { RelayChaos } from "../chaos.js";
import { completeRelayProxyLatencyProbe } from "../latency-probes.js";
import type { RemoteDesktopBridge } from "../remote-desktop-bridge.js";
import type { RemoteFileBridge } from "../remote-file-bridge.js";
import type { PtySnapshotRouteRegistry } from "../pty-snapshot-route-registry.js";
import type { SessionHistoryRouteRegistry } from "../session-history-route-registry.js";
import {
  isWebPreviewResponseMessage,
  type WebPreviewRouteRegistry,
} from "../web-preview-route-registry.js";
import { rewriteForwardedControl } from "../forwarded-control.js";
import { RELAY_VERSION } from "../version.js";
import type { DevicePreviewBridge } from "../device-preview-bridge.js";
import type { WebPreviewBridge } from "../web-preview-bridge.js";
import {
  parseProxyUpgradeBootstrapRequest,
  sendProxyUpgradeBootstrapResponse,
} from "../proxy-upgrade-bootstrap.js";

// 扩展 WebSocket 实例存储代理元数据
interface ProxySocket extends WebSocket {
  isAlive: boolean;
  proxyId?: string;
  admissionPhase: "awaiting" | "ready" | "quarantined" | "rejected";
}

type BoundClientSocket = WebSocket & {
  clientId?: string;
  boundProxyId?: string;
  bindingId?: string;
  authDeviceId?: string;
};

const PREVIEW_EVENT_TYPES = new Set([
  "preview_state_event",
  "preview_removed_event",
  "device_preview_state_event",
  "device_preview_removed_event",
]);
const PREVIEW_PUSH_TYPES = new Set([
  "preview_state_push",
  "preview_removed_push",
  "device_preview_state_push",
  "device_preview_removed_push",
]);
const DEFAULT_PROXY_ADMISSION_TIMEOUT_MS = 10_000;
// A peer which did not finish registration may retry through its ordinary backoff. This is not
// the permanent protocol-rejection signal.
const RETRYABLE_PROXY_ADMISSION_TIMEOUT_CLOSE_CODE = 1013;

type PreviewEventMessage = Extract<
  RelayControlMessage,
  {
    type:
      | "preview_state_event"
      | "preview_removed_event"
      | "device_preview_state_event"
      | "device_preview_removed_event";
  }
>;

function isPreviewEventMessage(message: RelayControlMessage): message is PreviewEventMessage {
  return PREVIEW_EVENT_TYPES.has(message.type);
}

function isPreviewPushType(type: string): boolean {
  return PREVIEW_PUSH_TYPES.has(type);
}

function previewPushType(event: PreviewEventMessage): RelayControlMessage["type"] {
  switch (event.type) {
    case "preview_state_event":
      return "preview_state_push";
    case "preview_removed_event":
      return "preview_removed_push";
    case "device_preview_state_event":
      return "device_preview_state_push";
    case "device_preview_removed_event":
      return "device_preview_removed_push";
  }
}

function broadcastPreviewEvent(
  proxyId: string,
  sourceProxyWs: WebSocket,
  event: PreviewEventMessage,
  raw: string,
  registry: RelayRegistry,
  chaos?: RelayChaos,
): number {
  let delivered = 0;
  for (const rawClientWs of registry.getClientsForProxy(proxyId)) {
    const clientWs = rawClientWs as BoundClientSocket;
    if (!clientWs.clientId || !clientWs.bindingId) continue;
    const scope = { proxyId, bindingId: clientWs.bindingId };
    const isCurrentRoute = (): boolean =>
      registry.getProxy(proxyId) === sourceProxyWs &&
      registry.isCurrentClientBinding(clientWs.clientId, clientWs, scope);
    if (!isCurrentRoute()) continue;

    const type = previewPushType(event);
    const push = rewriteForwardedControl(raw, { type, scope });
    if (chaos) {
      chaos.send(clientWs, push, {
        direction: "proxy_to_client",
        type,
        guard: isCurrentRoute,
      });
    } else if (isCurrentRoute() && clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(push);
    }
    delivered += 1;
  }
  return delivered;
}

// 通知绑定到指定 proxy 的所有客户端 proxy 已离线
export function notifyClientsProxyOffline(
  proxyId: string,
  registry: RelayRegistry,
  logger: Logger,
  chaos?: RelayChaos,
): void {
  const clients = registry.getClientsForProxy(proxyId);
  const msg = JSON.stringify({ type: "proxy_offline", proxyId });
  for (const clientWs of clients) {
    if (chaos) chaos.send(clientWs, msg, { direction: "proxy_to_client", type: "proxy_offline" });
    else clientWs.send(msg);
  }
  logger.info({ proxyId, clientCount: clients.length }, "Notified clients of proxy offline");
}

// 通知绑定到指定 proxy 的所有客户端 proxy 已上线
function notifyClientsProxyOnline(
  proxyId: string,
  registry: RelayRegistry,
  logger: Logger,
  chaos?: RelayChaos,
  e2ee?: E2eeRelay,
): void {
  const clients = registry.getClientsForProxy(proxyId);
  for (const raw of clients) {
    const clientWs = raw as BoundClientSocket;
    // Even a hot replacement without an offline edge must rotate keys.
    if (
      e2ee &&
      (e2ee.protectedClient(clientWs) || Boolean(clientWs.authDeviceId)) &&
      clientWs.clientId
    ) {
      const scope = registry.restoreClientBinding(clientWs.clientId, clientWs);
      if (!scope) continue;
      const security = e2ee.selection(clientWs, proxyId, scope.bindingId);
      if (!security) continue;
      clientWs.send(serializeControl({ type: "proxy_online", ...scope, ...security }));
      continue;
    }
    const msg = JSON.stringify({ type: "proxy_online", proxyId });
    if (chaos) chaos.send(clientWs, msg, { direction: "proxy_to_client", type: "proxy_online" });
    else clientWs.send(msg);
  }
  logger.info({ proxyId, clientCount: clients.length }, "Notified clients of proxy online");
}

// proxy 上线或下线时，将最新的 proxy 列表推送给所有已连接的 client。
// 复用 proxy_list_response 消息类型，client 端已有对应处理逻辑，无需额外适配。
export function broadcastProxyList(registry: RelayRegistry, chaos?: RelayChaos): void {
  const proxies = registry.listProxiesWithName().map((p) => ({
    ...p,
    sessions: registry.getSessionsForProxy(p.proxyId),
  }));
  const msg = JSON.stringify({ type: "proxy_list_response", proxies });
  for (const clientWs of registry.getAllClientWs()) {
    if (chaos)
      chaos.send(clientWs, msg, { direction: "proxy_to_client", type: "proxy_list_response" });
    else clientWs.send(msg);
  }
}

function rejectNotRegistered(ws: ProxySocket): void {
  ws.send(
    JSON.stringify({
      type: "relay_error",
      code: RelayErrorCode.NOT_REGISTERED,
      message: "Proxy must register before sending messages",
    }),
  );
}

function closeRejectedProxyProtocol(
  ws: ProxySocket,
  direction: ProxyProtocolRejectDirection = ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH,
): void {
  if (ws.admissionPhase === "rejected") return;
  ws.admissionPhase = "rejected";
  ws.close(RelayCloseCode.PROXY_PROTOCOL_REJECTED, direction);
}

function classifyInitialProxyProtocol(raw: string): ProxyProtocolRejectDirection | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH;
  }
  if (
    !value ||
    typeof value !== "object" ||
    (value as { type?: unknown }).type !== "proxy_register"
  ) {
    return ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH;
  }
  const direction = compareProxyRelayProtocolVersions(
    (value as { protocolVersion?: unknown }).protocolVersion,
    RELAY_CONTROL_PROTOCOL_VERSION,
  );
  return direction === ProxyProtocolAdmissionDirection.COMPATIBLE ? null : direction;
}

function isCurrentProxySocket(ws: ProxySocket, registry: RelayRegistry): boolean {
  return ws.proxyId !== undefined && registry.getProxy(ws.proxyId) === ws;
}

// 处理代理端 WebSocket 连接生命周期
export function handleProxyConnection(
  ws: WebSocket,
  registry: RelayRegistry,
  logger: Logger,
  ptySnapshotRoutes: PtySnapshotRouteRegistry,
  sessionHistoryRoutes: SessionHistoryRouteRegistry,
  webPreviewRoutes: WebPreviewRouteRegistry,
  devicePreviewBridge: DevicePreviewBridge,
  chaos?: RelayChaos,
  remoteFileBridge?: RemoteFileBridge,
  proxyAdmissionTimeoutMs = DEFAULT_PROXY_ADMISSION_TIMEOUT_MS,
  agentDelegation?: AgentDelegation,
  desktop?: RemoteDesktopBridge,
  subagents?: SubagentBridge,
  admitProxy?: (proxyId: string) => boolean,
  e2ee?: E2eeRelay,
  webPreviewBridge?: WebPreviewBridge,
): void {
  const proxyWs = ws as ProxySocket;
  proxyWs.isAlive = true;
  proxyWs.admissionPhase = "awaiting";
  let registrationCompleted = false;
  let initialFrameReceived = false;
  const effectiveAdmissionTimeoutMs =
    Number.isSafeInteger(proxyAdmissionTimeoutMs) && proxyAdmissionTimeoutMs > 0
      ? proxyAdmissionTimeoutMs
      : DEFAULT_PROXY_ADMISSION_TIMEOUT_MS;
  let admissionTimeout: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    admissionTimeout = null;
    if (proxyWs.admissionPhase !== "awaiting" || proxyWs.readyState !== WebSocket.OPEN) return;
    proxyWs.admissionPhase = "rejected";
    logger.warn({ timeoutMs: effectiveAdmissionTimeoutMs }, "Proxy registration timed out");
    proxyWs.close(RETRYABLE_PROXY_ADMISSION_TIMEOUT_CLOSE_CODE, "proxy registration timeout");
  }, effectiveAdmissionTimeoutMs);
  admissionTimeout.unref?.();
  const clearAdmissionTimeout = (): void => {
    if (!admissionTimeout) return;
    clearTimeout(admissionTimeout);
    admissionTimeout = null;
  };

  proxyWs.on("pong", () => {
    proxyWs.isAlive = true;
  });

  proxyWs.on("message", (data: Buffer, isBinary: boolean) => {
    // Once the version-only bootstrap starts, this socket can never enter the application
    // protocol. In particular, queued traffic flushed by the source build is discarded.
    if (proxyWs.readyState !== WebSocket.OPEN) return;
    if (proxyWs.admissionPhase === "quarantined" || proxyWs.admissionPhase === "rejected") return;
    const isInitialFrame = !initialFrameReceived;
    initialFrameReceived = true;

    // Binary frames are pass-through; relay only reads the sessionId prefix for routing.
    if (isBinary) {
      if (!proxyWs.proxyId) {
        closeRejectedProxyProtocol(proxyWs, ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH);
        return;
      }
      if (!isCurrentProxySocket(proxyWs, registry)) {
        logger.debug(
          { proxyId: proxyWs.proxyId },
          "Binary frame from superseded Proxy socket dropped",
        );
        return;
      }
      if (e2ee?.protectedProxy(proxyWs)) return e2ee.frame(proxyWs, data, "p2c");
      if (data.length < 2 || data.length > RELAY_BINARY_FRAME_MAX_BYTES) {
        logger.warn({ size: data.length }, "Binary frame rejected: invalid size");
        return;
      }
      const sessionIdLen = data[0];
      if (sessionIdLen === 0 || sessionIdLen > 255 || data.length < 1 + sessionIdLen) {
        logger.warn(
          { sessionIdLen, dataLen: data.length },
          "Binary frame rejected: malformed sessionId prefix",
        );
        return;
      }
      if (!proxyWs.proxyId) {
        logger.warn("Binary frame from unregistered proxy, dropped");
        return;
      }

      // Forward the original buffer, including the sessionId prefix, so clients receive exact PTY bytes.
      const clients = registry.getClientsForProxy(proxyWs.proxyId);
      for (const clientWs of clients) {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: true, compress: false });
        }
      }
      return;
    }

    if (data.length > RELAY_JSON_MESSAGE_MAX_BYTES) {
      logger.warn(
        { size: data.length, proxyId: proxyWs.proxyId },
        "JSON message rejected: exceeds max size",
      );
      if (!proxyWs.proxyId) {
        closeRejectedProxyProtocol(proxyWs, ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH);
      }
      return;
    }

    const raw = data.toString();
    const upgradeBootstrap = isInitialFrame
      ? parseProxyUpgradeBootstrapRequest(raw, RELAY_VERSION)
      : null;
    if (upgradeBootstrap) {
      proxyWs.admissionPhase = "quarantined";
      clearAdmissionTimeout();
      logger.info(
        {
          proxyId: upgradeBootstrap.proxyId,
          proxyVersion: upgradeBootstrap.proxyVersion,
          relayVersion: RELAY_VERSION,
        },
        "Proxy upgrade bootstrap sent",
      );
      sendProxyUpgradeBootstrapResponse(proxyWs, RELAY_VERSION);
      return;
    }

    if (isInitialFrame) {
      const rejection = classifyInitialProxyProtocol(raw);
      if (rejection) {
        logger.warn({ direction: rejection }, "Proxy control protocol rejected before admission");
        closeRejectedProxyProtocol(proxyWs, rejection);
        return;
      }
    }
    const protectedSocket = e2ee?.protectedProxy(proxyWs);
    const result = parseMessage(raw, protectedSocket ? "proxy" : undefined);

    if (result.kind === "control" && result.message.type === "proxy_register") {
      if (registrationCompleted) {
        logger.warn(
          { proxyId: proxyWs.proxyId, requestedProxyId: result.message.proxyId },
          "Repeated Proxy registration on the same socket rejected",
        );
        closeRejectedProxyProtocol(proxyWs, ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH);
        return;
      }
      const { proxyId, name, osName, proxyVersion } = result.message;
      if (admitProxy && !admitProxy(proxyId)) {
        proxyWs.admissionPhase = "rejected";
        clearAdmissionTimeout();
        proxyWs.close(RelayCloseCode.PROXY_AUTH_REVOKED, "auth_revoked");
        return;
      }
      proxyWs.admissionPhase = "ready";
      clearAdmissionTimeout();
      const status = registry.registerProxy(proxyId, proxyWs, proxyVersion, name, osName);
      proxyWs.proxyId = proxyId;
      registrationCompleted = true;
      const connectionId = devicePreviewBridge.registerProxyConnection(proxyId, proxyWs);
      webPreviewBridge?.registerProxy(proxyId, proxyWs, connectionId);
      desktop?.register(proxyId, proxyWs, connectionId, result.message.remoteDesktopVersions);
      const subagentCapable = !!result.message.subagentVersions?.includes(1);
      subagents?.register(proxyId, proxyWs, connectionId, subagentCapable, name);
      if (status === "reconnected") {
        ptySnapshotRoutes.clearProxy(proxyId);
        sessionHistoryRoutes.clearProxy(proxyId);
        webPreviewRoutes.clearProxy(proxyId);
        remoteFileBridge?.disconnectProxy(proxyId);
      }
      remoteFileBridge?.registerFileChannel(proxyId, proxyWs);
      logger.info({ proxyId, proxyVersion, status }, "Proxy registered");

      proxyWs.send(
        serializeControl({
          type: "proxy_register_response",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          status,
          ...(subagents && subagentCapable
            ? { subagentVersion: 1 as const, crossProxySubagents: subagents.trusted(proxyWs) }
            : {}),
          relayVersion: RELAY_VERSION,
          connectionId,
        }),
      );

      if (status === "reconnected") {
        notifyClientsProxyOnline(proxyId, registry, logger, chaos, e2ee);
      }

      broadcastProxyList(registry, chaos);
      return;
    }

    if (!proxyWs.proxyId) {
      // Pre-admission failures have exactly one authority: the stable close code and reason.
      // A versioned relay_error cannot be trusted by the peer that just failed admission.
      closeRejectedProxyProtocol(proxyWs, ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH);
      return;
    }

    if (!isCurrentProxySocket(proxyWs, registry)) {
      logger.debug(
        { proxyId: proxyWs.proxyId, kind: result.kind },
        "Message from superseded Proxy socket dropped",
      );
      return;
    }

    if (e2ee && protectedSocket) {
      if (result.kind === "control" && result.message.type === "e2ee_ack")
        return e2ee.ack(proxyWs, result.message);
      if (result.kind === "control" && result.message.type === "e2ee_close")
        return e2ee.failed(proxyWs, result.message);
      if (result.kind !== "control") return e2ee.reject(proxyWs);
    }

    if (result.kind === "control" && result.message.type === "proxy_disconnect") {
      if (proxyWs.proxyId) {
        ptySnapshotRoutes.clearProxy(proxyWs.proxyId);
        sessionHistoryRoutes.clearProxy(proxyWs.proxyId);
        webPreviewRoutes.clearProxy(proxyWs.proxyId);
        webPreviewBridge?.disconnectProxy(proxyWs.proxyId);
        devicePreviewBridge.clearProxy(proxyWs.proxyId);
        remoteFileBridge?.disconnectProxy(proxyWs.proxyId);
        desktop?.disconnected(proxyWs.proxyId, proxyWs);
        subagents?.disconnect(proxyWs);
        notifyClientsProxyOffline(proxyWs.proxyId, registry, logger, chaos);
        registry.unregisterProxy(proxyWs.proxyId);
        logger.info(
          { proxyId: proxyWs.proxyId },
          "Proxy gracefully disconnected, resources cleaned",
        );
        proxyWs.proxyId = undefined;
        broadcastProxyList(registry, chaos);
      }
      return;
    }

    // proxy 重连后同步 session 列表，relay 据此建立 proxy-session 关联。
    if (result.kind === "control" && result.message.type === "session_sync") {
      if (!proxyWs.proxyId) return;
      if (subagents && !subagents.sync(proxyWs.proxyId, proxyWs, result.message)) return;
      const { sessions } = result.message;
      registry.setSessionsForProxy(
        proxyWs.proxyId,
        sessions.map((s) => s.id),
      );
      logger.info({ proxyId: proxyWs.proxyId, count: sessions.length }, "Session sync received");
      return;
    }

    if (result.kind === "control" && result.message.type === "latency_relay_proxy_pong") {
      if (!proxyWs.proxyId) {
        rejectNotRegistered(proxyWs);
        return;
      }
      const completed = completeRelayProxyLatencyProbe({
        proxyId: proxyWs.proxyId,
        requestId: result.message.requestId,
        logger,
      });
      if (!completed) {
        logger.debug(
          { proxyId: proxyWs.proxyId, requestId: result.message.requestId },
          "Unmatched relay-proxy latency pong ignored",
        );
      }
      return;
    }

    // proxy 发给 client 的控制消息：直接转发给绑定的客户端，不进 session buffer
    if (result.kind === "control") {
      if (result.message.type.startsWith("agent_subagent_")) {
        if (proxyWs.proxyId) subagents?.handle(proxyWs.proxyId, proxyWs, result.message);
        return;
      }
      if (result.message.type.startsWith("agent_delegate_")) {
        if (proxyWs.proxyId) agentDelegation?.handle(proxyWs.proxyId, proxyWs, result.message);
        return;
      }
      if (isPreviewEventMessage(result.message) || isPreviewPushType(result.message.type)) {
        if (!proxyWs.proxyId) {
          rejectNotRegistered(proxyWs);
          return;
        }
        if (registry.getProxy(proxyWs.proxyId) !== proxyWs) {
          logger.debug(
            { proxyId: proxyWs.proxyId, type: result.message.type },
            "Preview push from superseded Proxy socket dropped",
          );
          return;
        }
        if (isPreviewPushType(result.message.type)) {
          logger.warn(
            { proxyId: proxyWs.proxyId, type: result.message.type },
            "Relay-scoped Preview push sent by Proxy was dropped",
          );
          return;
        }
        if (!isPreviewEventMessage(result.message)) return;
        if (result.message.type === "device_preview_removed_event") {
          devicePreviewBridge.handlePreviewRemovedEvent(
            proxyWs.proxyId,
            proxyWs,
            result.message.previewId,
          );
        }
        const clientCount = broadcastPreviewEvent(
          proxyWs.proxyId,
          proxyWs,
          result.message,
          raw,
          registry,
          chaos,
        );
        logger.info(
          { proxyId: proxyWs.proxyId, type: result.message.type, clientCount },
          "Forwarded scoped Preview event to clients",
        );
        return;
      }
      // Device Preview has a Relay-owned management/data plane. Consume every device message
      // here so none can accidentally enter the generic Proxy-to-client broadcast path.
      if (result.message.type.startsWith("device_preview_")) {
        if (!proxyWs.proxyId) {
          rejectNotRegistered(proxyWs);
          return;
        }
        devicePreviewBridge.handleProxyControl(proxyWs.proxyId, proxyWs, result.message, raw);
        return;
      }
      if (
        result.message.type === "remote_file_peer_offer" ||
        result.message.type === "remote_file_peer_candidate"
      ) {
        registry.filePeers.fromProxy(proxyWs, result.message);
        return;
      }
      if (result.message.type === "remote_file_metadata_response") {
        remoteFileBridge?.handleUrlMetadataResponse(proxyWs.proxyId, result.message);
        return;
      }
      if (proxyWs.proxyId && result.message.type === "remote_file_channel_request") {
        remoteFileBridge?.requestFileChannel(proxyWs.proxyId, proxyWs);
        return;
      }
      if (proxyWs.proxyId && result.message.type === "session_snapshot") {
        const route = ptySnapshotRoutes.resolve(
          proxyWs.proxyId,
          result.message.sessionId,
          result.message.requestId,
          proxyWs,
        );
        if (route.kind === "matched" && route.clientWs.readyState === WebSocket.OPEN) {
          if (chaos) {
            chaos.send(route.clientWs, raw, {
              direction: "proxy_to_client",
              type: result.message.type,
            });
          } else {
            route.clientWs.send(raw);
          }
          return;
        }

        logger.debug(
          {
            proxyId: proxyWs.proxyId,
            sessionId: result.message.sessionId,
            requestId: result.message.requestId,
            route: route.kind,
          },
          "Unmatched PTY snapshot dropped",
        );
        return;
      }
      if (
        result.message.type === "session_history_trash_response" ||
        result.message.type === "session_layout_update_response"
      ) {
        const { scope, type } = result.message;
        if (scope.proxyId !== proxyWs.proxyId || !isCurrentProxySocket(proxyWs, registry)) return;
        const clientWs = registry.getClientForBinding(scope);
        if (clientWs?.readyState !== WebSocket.OPEN) return;
        const guard = () =>
          registry.getClientForBinding(scope) === clientWs &&
          isCurrentProxySocket(proxyWs, registry) &&
          clientWs.readyState === WebSocket.OPEN;
        if (chaos) chaos.send(clientWs, raw, { direction: "proxy_to_client", type, guard });
        else if (guard()) clientWs.send(raw);
        return;
      }
      if (result.message.type === "session_history_response") {
        if (!proxyWs.proxyId) {
          rejectNotRegistered(proxyWs);
          return;
        }
        const route = sessionHistoryRoutes.resolve(
          proxyWs.proxyId,
          result.message.requestId,
          proxyWs,
        );
        if (route.kind === "matched") {
          let delivered = 0;
          for (const target of route.targets) {
            if (target.clientWs.readyState !== WebSocket.OPEN) continue;
            const response = rewriteForwardedControl(raw, {
              type: result.message.type,
              requestId: target.requestId,
            });
            if (chaos) {
              chaos.send(target.clientWs, response, {
                direction: "proxy_to_client",
                type: result.message.type,
              });
            } else {
              target.clientWs.send(response);
            }
            delivered += 1;
          }
          logger.debug(
            {
              proxyId: proxyWs.proxyId,
              upstreamRequestId: result.message.requestId,
              waiterCount: route.targets.length,
              delivered,
              success: result.message.success,
            },
            "Session history response fanned out",
          );
          return;
        }

        logger.debug(
          {
            proxyId: proxyWs.proxyId,
            requestId: result.message.requestId,
            route: route.kind,
          },
          "Unmatched session history response dropped",
        );
        return;
      }
      if (isWebPreviewResponseMessage(result.message)) {
        if (!proxyWs.proxyId) {
          rejectNotRegistered(proxyWs);
          return;
        }
        const route = webPreviewRoutes.resolve(
          proxyWs.proxyId,
          result.message.requestId,
          result.message.type,
          proxyWs,
        );
        if (route.kind === "matched") {
          const isCurrentRoute = (): boolean =>
            registry.getProxy(proxyWs.proxyId!) === proxyWs &&
            registry.isCurrentClientBinding(route.clientId, route.clientWs, route.scope);
          if (route.clientWs.readyState !== WebSocket.OPEN || !isCurrentRoute()) {
            logger.debug(
              {
                proxyId: proxyWs.proxyId,
                requestId: result.message.requestId,
                type: result.message.type,
              },
              "Web Preview response for stale client binding dropped",
            );
            return;
          }
          const responseRaw = rewriteForwardedControl(raw, {
            type: result.message.type,
            requestId: route.clientRequestId,
            scope: route.scope,
          });
          if (chaos) {
            chaos.send(route.clientWs, responseRaw, {
              direction: "proxy_to_client",
              type: result.message.type,
              guard: isCurrentRoute,
            });
          } else if (isCurrentRoute()) {
            route.clientWs.send(responseRaw);
          }
          return;
        }

        logger.debug(
          {
            proxyId: proxyWs.proxyId,
            requestId: result.message.requestId,
            type: result.message.type,
            route: route.kind,
            ...(route.kind === "response_type_mismatch"
              ? { expectedResponseType: route.expectedResponseType }
              : {}),
          },
          "Unmatched Web Preview response dropped",
        );
        return;
      }
      if (isProxyToClientRelayControlType(result.message.type)) {
        if (!proxyWs.proxyId) {
          rejectNotRegistered(proxyWs);
          return;
        }
        const clients = registry.getClientsForProxy(proxyWs.proxyId);
        for (const clientWs of clients) {
          if (clientWs.readyState === WebSocket.OPEN) {
            if (chaos) {
              chaos.send(clientWs, raw, {
                direction: "proxy_to_client",
                type: result.message.type,
              });
            } else {
              clientWs.send(raw);
            }
          }
        }
        logger.info(
          { proxyId: proxyWs.proxyId, type: result.message.type, clientCount: clients.length },
          "Forwarded control message from proxy to clients",
        );
        return;
      }
      // 其他控制消息代理端不应发送
      logger.warn({ type: result.message.type }, "Unexpected control message from proxy");
      return;
    }

    if (result.kind === "envelope") {
      if (!proxyWs.proxyId) {
        rejectNotRegistered(proxyWs);
        return;
      }
      routeProxyMessage(raw, proxyWs.proxyId, registry, logger, chaos);
      return;
    }

    if (result.kind === "invalid") {
      logger.error(
        { error: result.error, bytes: Buffer.byteLength(raw) },
        "Invalid message from proxy",
      );
      proxyWs.send(
        JSON.stringify({
          type: "relay_error",
          code: RelayErrorCode.INVALID_MESSAGE,
          message: result.error,
        }),
      );
      return;
    }
  });

  proxyWs.on("close", (code: number, reason: Buffer) => {
    e2ee?.disconnected(proxyWs);
    if (proxyWs.proxyId) desktop?.disconnected(proxyWs.proxyId, proxyWs);
    agentDelegation?.disconnect(proxyWs);
    subagents?.disconnect(proxyWs);
    clearAdmissionTimeout();
    if (!proxyWs.proxyId) return;
    const closeMeta = { code, reason: reason.toString() || undefined };
    // 同 proxyId 重连场景：registerProxy 会 terminate 旧 ws、把 registry 指向新 ws，
    // 旧 ws 的 close 异步触发到达这里时，registry.getProxy(proxyId) 已是新 ws 实例。
    // 此时若仍执行 transitionProxy("online", "offline")，会把新连接的状态翻回离线并广播一次假离线。
    // 只有当前连接需要做离线转换。被吊销的连接已同步清理，不能再次操作注册表。
    const current = registry.getProxy(proxyWs.proxyId);
    if (current !== proxyWs) {
      logger.info(
        { proxyId: proxyWs.proxyId, ...closeMeta },
        "Inactive Proxy socket closed, skipping offline transition",
      );
      return;
    }
    ptySnapshotRoutes.clearProxy(proxyWs.proxyId);
    sessionHistoryRoutes.clearProxy(proxyWs.proxyId);
    webPreviewRoutes.clearProxy(proxyWs.proxyId);
    webPreviewBridge?.disconnectProxy(proxyWs.proxyId);
    devicePreviewBridge.clearProxy(proxyWs.proxyId);
    remoteFileBridge?.disconnectProxy(proxyWs.proxyId);
    notifyClientsProxyOffline(proxyWs.proxyId, registry, logger, chaos);
    try {
      registry.transitionProxy(proxyWs.proxyId, "online", "offline");
    } catch (err) {
      // 期望路径: proxy_disconnect 已清理 entry, 或 entry 已 offline——transitionProxy 抛
      // "Proxy not found" / state mismatch。debug 级别记录 err 以便真有 FSM bug 时能定位。
      logger.debug(
        { proxyId: proxyWs.proxyId, err: String(err) },
        "transitionProxy on close skipped",
      );
    }
    logger.info(
      { proxyId: proxyWs.proxyId, ...closeMeta },
      "Proxy disconnected, state preserved for reconnect",
    );
    broadcastProxyList(registry, chaos);
  });

  proxyWs.on("error", (err) => {
    logger.error({ err, proxyId: proxyWs.proxyId }, "Proxy WebSocket error");
  });
}
