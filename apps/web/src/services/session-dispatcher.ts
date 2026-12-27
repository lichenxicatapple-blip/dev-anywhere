// Session 生命周期消息 dispatcher (与 chat-dispatcher 分工: 本 dispatcher 只负责会话元数据, 不碰消息/审批).
// 订阅以下消息类型, 写入 session-store:
//   Envelope: session_list / session_status
//   Control:  agent_status / pty_state
// request-scoped session_history_response 由发起请求的 loader 独占处理，dispatcher 只显式忽略。
// 未选 proxy 时短路, 避免跨 proxy 残留. 去重: chat-dispatcher 不消费这些类型, 无 race.
import type { MessageEnvelope, RelayControlMessage } from "@dev-anywhere/shared";
import { usePreviewStore } from "@/stores/preview-store";
import { useSessionStore } from "@/stores/session-store";
import { useSessionControlsStore } from "@/stores/session-controls-store";
import { useChatStore } from "@/stores/chat-store";
import { useAppStore } from "@/stores/app-store";
import { registerDispatcher } from "./dispatcher-registry";
import { notifySessionIdleTransition } from "./session-idle-notification";

const latestSessionListTimestampByProxy = new Map<string, number>();

function handleSessionList(env: Extract<MessageEnvelope, { type: "session_list" }>): void {
  const proxyId = useAppStore.getState().selectedProxyId;
  if (!proxyId) return;
  const sessionStore = useSessionStore.getState();
  // A restarted Proxy can first publish an empty list and then republish its reconnected local
  // terminals. Relay chaos may reorder those envelopes. Once a list has loaded for this binding,
  // never let an older snapshot erase newer session lifecycle state.
  const bindingId = usePreviewStore.getState().authoritative?.scope.bindingId;
  const sameBinding = sessionStore.sessionListLoaded && sessionStore.layoutBindingId === bindingId;
  if (!sameBinding) latestSessionListTimestampByProxy.delete(proxyId);
  if (sameBinding && env.payload.layout && env.seq < sessionStore.layoutRevision) return;
  if (
    sameBinding &&
    env.payload.subagentRevision !== undefined &&
    env.payload.subagentRevision < sessionStore.subagentRevision
  )
    return;
  const latestTimestamp = latestSessionListTimestampByProxy.get(proxyId);
  if (latestTimestamp !== undefined && env.timestamp < latestTimestamp) return;
  latestSessionListTimestampByProxy.set(proxyId, env.timestamp);

  const activeSessionIds = new Set(env.payload.sessions.map((session) => session.sessionId));
  const chatStore = useChatStore.getState();
  for (const sessionId of Object.keys(chatStore.bySessionId)) {
    if (!activeSessionIds.has(sessionId)) chatStore.clearSession(sessionId);
  }
  useSessionControlsStore.getState().retainSessions(activeSessionIds);
  sessionStore.setSessions(env.payload.sessions, env.payload.recentExits ?? [], {
    remoteSubagents: env.payload.remoteSubagents,
    subagentRevision: env.payload.subagentRevision,
    layout: env.payload.layout,
    revision: env.payload.layout ? env.seq : 0,
    bindingId,
  });
}

function handleSessionStatus(env: Extract<MessageEnvelope, { type: "session_status" }>): void {
  const store = useSessionStore.getState();
  const previous = store.sessions.find((session) => session.sessionId === env.payload.sessionId);
  store.updateSessionState(env.payload.sessionId, env.payload.state, env.payload.lastActive);
  if (env.payload.state === "error" && useChatStore.getState().bySessionId[env.payload.sessionId]) {
    useChatStore.getState().markTurnFailed(env.payload.sessionId);
  }
  if (previous) {
    void notifySessionIdleTransition(previous, env.payload.state, env.payload.lastActive);
  }
}

function handleAgentStatus(msg: Extract<RelayControlMessage, { type: "agent_status" }>): void {
  useSessionStore.getState().setAgentStatus(msg.sessionId, msg.payload);
}

function handleAgentStatusResponse(
  msg: Extract<RelayControlMessage, { type: "agent_status_response" }>,
): void {
  const store = useSessionStore.getState();
  for (const status of msg.statuses) {
    store.setAgentStatus(status.sessionId, status.payload);
  }
}

function handlePtyState(msg: Extract<RelayControlMessage, { type: "pty_state" }>): void {
  useSessionStore.getState().setPtyState(msg.sessionId, msg.payload);
}

function handleSessionRuntimeError(
  msg: Extract<RelayControlMessage, { type: "session_runtime_error" }>,
): void {
  if (msg.errorCode !== "SESSION_ALREADY_ACTIVE") return;
  useSessionStore.getState().setCodexActiveWriterConflict({
    ...(msg.activeWriterPid ? { activeWriterPid: msg.activeWriterPid } : {}),
  });
}

export function registerSessionDispatcher(): () => void {
  return registerDispatcher("registerSessionDispatcher", () => createSessionMessageHandler());
}

export function createSessionMessageHandler(): (
  msg: MessageEnvelope | RelayControlMessage,
) => void {
  return (msg) => {
    switch (msg.type) {
      case "session_list":
        // Control 层的 session_list 是请求 (无 payload), 这里只处理 envelope 响应
        if ("payload" in msg) handleSessionList(msg);
        break;
      case "session_status":
        if ("payload" in msg) handleSessionStatus(msg);
        break;
      case "agent_status":
        handleAgentStatus(msg);
        break;
      case "agent_status_response":
        if (msg.requestId) break;
        handleAgentStatusResponse(msg);
        break;
      case "pty_state":
        handlePtyState(msg);
        break;
      case "session_runtime_error":
        handleSessionRuntimeError(msg);
        break;
      case "session_history_response":
        // 历史响应必须带 requestId，只能由发起请求的 loader 在校验目标开发机后写入。
        break;
      default:
        break;
    }
  };
}
