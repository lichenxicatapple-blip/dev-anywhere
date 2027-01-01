// Session 生命周期消息 dispatcher (与 chat-dispatcher 分工: 本 dispatcher 只负责会话元数据, 不碰消息/审批).
// 订阅以下消息类型, 写入 session-store:
//   Envelope: session_list / session_status
//   Control:  agent_status / pty_state
// request-scoped session_history_response 由发起请求的 loader 独占处理，dispatcher 只显式忽略。
// 返回 false 表示拒绝过期状态，chat-dispatcher 不应据此发出排队消息。
import type { MessageEnvelope, RelayControlMessage, SessionInfo } from "@dev-anywhere/shared";
import { useAppStore } from "@/stores/app-store";
import { createProxyContext, type ProxyContext } from "./proxy-context";
import { notifySessionIdleTransition } from "./session-idle-notification";

// The UI optimistically marks sent input working using the browser's clock.
// Only compare authoritative times from the same Proxy binding.
const serverTimes = new WeakMap<
  ProxyContext["session"],
  { list: number; lastActive: Map<string, number> }
>();

function notifyIdle(
  ctx: ProxyContext,
  previous: SessionInfo,
  priorTime: number | undefined,
  time: number,
) {
  const prior =
    priorTime === undefined || priorTime === previous.lastActive
      ? previous
      : { ...previous, lastActive: priorTime };
  void notifySessionIdleTransition(prior, "idle", time, ctx);
}

function handleSessionList(
  ctx: ProxyContext,
  env: Extract<MessageEnvelope, { type: "session_list" }>,
): boolean {
  const proxyId = ctx.connection.getState().selectedProxyId;
  if (!proxyId) return false;
  const sessionStore = ctx.session.getState();
  // A restarted Proxy can first publish an empty list and then republish its reconnected local
  // terminals. Relay chaos may reorder those envelopes. Once a list has loaded for this binding,
  // never let an older snapshot erase newer session lifecycle state.
  const bindingId = ctx.web.getState().authoritative?.scope.bindingId;
  const sameBinding = sessionStore.sessionListLoaded && sessionStore.layoutBindingId === bindingId;
  if (sameBinding && env.payload.layout && env.seq < sessionStore.layoutRevision) return false;
  if (
    sameBinding &&
    env.payload.subagentRevision !== undefined &&
    env.payload.subagentRevision < sessionStore.subagentRevision
  )
    return false;
  const latest = sameBinding ? serverTimes.get(ctx.session) : undefined;
  if (latest && env.timestamp < latest.list) return false;
  // A valid layout/list can still predate a single session_status. Keep that
  // newer lifecycle state without discarding unrelated list changes.
  const previous = new Map(sessionStore.sessions.map((s) => [s.sessionId, s]));
  const activeSessionIds = new Set<string>();
  const lastActive = new Map<string, number>();
  const sessions = env.payload.sessions.map((session) => {
    const id = session.sessionId;
    if (session.state === "terminated") return session;
    activeSessionIds.add(id);
    const prior = previous.get(id);
    const time = latest?.lastActive.get(id);
    if (prior && time !== undefined && time > session.lastActive) {
      lastActive.set(id, time);
      return { ...session, state: prior.state, lastActive: time };
    }
    lastActive.set(id, session.lastActive);
    return session;
  });
  serverTimes.set(ctx.session, { list: env.timestamp, lastActive });
  const chatStore = ctx.chat.getState();
  for (const sessionId of Object.keys(chatStore.bySessionId)) {
    if (!activeSessionIds.has(sessionId)) chatStore.clearSession(sessionId);
  }
  ctx.controls.getState().retainSessions(activeSessionIds);
  ctx.commands.getState().retainSessions(activeSessionIds);
  ctx.sourceControl.getState().retainSessions(activeSessionIds);
  sessionStore.setSessions(sessions, env.payload.recentExits ?? [], {
    remoteSubagents: env.payload.remoteSubagents,
    subagentRevision: env.payload.subagentRevision,
    layout: env.payload.layout,
    revision: env.payload.layout ? env.seq : 0,
    bindingId,
  });
  // A list after reconnect can be the only record of a completed turn.
  if (sessionStore.sessionListLoaded && useAppStore.getState().sessionIdleNotificationsEnabled) {
    for (const session of sessions) {
      if (session.state !== "idle") continue;
      const prior = previous.get(session.sessionId);
      if (prior)
        notifyIdle(ctx, prior, latest?.lastActive.get(session.sessionId), session.lastActive);
    }
  }
  return true;
}

function handleSessionStatus(
  ctx: ProxyContext,
  env: Extract<MessageEnvelope, { type: "session_status" }>,
): boolean {
  const store = ctx.session.getState();
  const { sessionId, state, lastActive } = env.payload;
  const previous = store.sessions.find((session) => session.sessionId === sessionId);
  const times =
    store.sessionListLoaded &&
    store.layoutBindingId === ctx.web.getState().authoritative?.scope.bindingId
      ? serverTimes.get(ctx.session)
      : undefined;
  const priorTime = times?.lastActive.get(sessionId);
  if (state === "idle" && (!previous || previous.state === "terminated")) return false;
  if (priorTime !== undefined && lastActive < priorTime) return false;
  if (previous) times?.lastActive.set(sessionId, lastActive);
  store.updateSessionState(sessionId, state, lastActive);
  if (state === "error" && ctx.chat.getState().bySessionId[sessionId]) {
    ctx.chat.getState().markTurnFailed(sessionId);
  }
  if (previous && state === "idle") notifyIdle(ctx, previous, priorTime, lastActive);
  return true;
}

function handleAgentStatus(
  ctx: ProxyContext,
  msg: Extract<RelayControlMessage, { type: "agent_status" }>,
): void {
  ctx.session.getState().setAgentStatus(msg.sessionId, msg.payload);
}

function handleAgentStatusResponse(
  ctx: ProxyContext,
  msg: Extract<RelayControlMessage, { type: "agent_status_response" }>,
): void {
  const store = ctx.session.getState();
  for (const status of msg.statuses) {
    store.setAgentStatus(status.sessionId, status.payload);
  }
}

function handlePtyState(
  ctx: ProxyContext,
  msg: Extract<RelayControlMessage, { type: "pty_state" }>,
): boolean {
  ctx.session.getState().setPtyState(msg.sessionId, msg.payload);
  return ctx.session.getState().ptyStateBySessionId[msg.sessionId] === msg.payload;
}

function handleSessionRuntimeError(
  ctx: ProxyContext,
  msg: Extract<RelayControlMessage, { type: "session_runtime_error" }>,
): void {
  if (msg.errorCode !== "SESSION_ALREADY_ACTIVE") return;
  ctx.session.getState().setCodexActiveWriterConflict({
    ...(msg.activeWriterPid ? { activeWriterPid: msg.activeWriterPid } : {}),
  });
}

export function createSessionMessageHandler(
  ctx = createProxyContext(),
): (msg: MessageEnvelope | RelayControlMessage) => boolean {
  return (msg) => {
    switch (msg.type) {
      case "session_list":
        // Control 层的 session_list 是请求 (无 payload), 这里只处理 envelope 响应
        return "payload" in msg && handleSessionList(ctx, msg);
      case "session_status":
        return "payload" in msg && handleSessionStatus(ctx, msg);
      case "agent_status":
        handleAgentStatus(ctx, msg);
        break;
      case "agent_status_response":
        if (msg.requestId) break;
        handleAgentStatusResponse(ctx, msg);
        break;
      case "pty_state":
        return handlePtyState(ctx, msg);
      case "session_runtime_error":
        handleSessionRuntimeError(ctx, msg);
        break;
      case "session_history_response":
        // 历史响应必须带 requestId，只能由发起请求的 loader 在校验目标开发机后写入。
        break;
      default:
        break;
    }
    return true;
  };
}
