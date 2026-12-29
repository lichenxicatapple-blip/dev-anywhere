// Chat 模式消息 dispatcher.
// 订阅 relayClient.onMessage, 按 MessageEnvelopeSchema / RelayControlSchema 的真实 type literal 分发.
// proxy 已完成 stream-json 解析, 客户端只接收类型化 envelope (assistant_message.text 就是助手说的话)
// 真实 type literals (见 packages/shared/src/schemas/envelope.ts + relay-control.ts):
//   Envelope 层: assistant_message / tool_use_request / tool_result / thinking / user_input
//   Control 层: pending_approvals_push / session_history_messages / turn_result
import {
  MESSAGE_ENVELOPE_VERSION,
  toolErrorOutput,
  type RecentDecision,
  type CursorAnswer,
  type MessageEnvelope,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { useChatStore, type ChatMessage, type ToolApprovalRequest } from "@/stores/chat-store";
import { lastTurnMessage } from "@/stores/activity-decisions";
import { useSessionStore } from "@/stores/session-store";
import type { RelayClient } from "@/services/relay-client";
import {
  getClaudeToolActivityDetails,
  getQuestionActivity,
  summarizeClaudeToolActivity,
} from "@/lib/claude-activity-summary";
import { showCompactEndToast } from "@/lib/compact-toast";
import { toast } from "@/components/toast";
import { registerDispatcher } from "./dispatcher-registry";

type InboundMessage = MessageEnvelope | RelayControlMessage;
type ChatRelay = Pick<RelayClient, "sendControl"> & Partial<Pick<RelayClient, "sendEnvelope">>;

function queuedUserMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m) => m.role === "user" && m.deliveryStatus === "queued");
}

function flushQueuedUserInputBatch(sessionId: string, relay: ChatRelay | null): boolean {
  if (!relay?.sendEnvelope) return false;
  const store = useChatStore.getState();
  const slice = store.bySessionId[sessionId];
  if (!slice) return false;
  if (slice.pendingApprovals.some((approval) => approval.status === "pending")) return false;
  const queued = queuedUserMessages(slice.messages);
  if (queued.length === 0) return false;
  const text = queued
    .map((message) => message.text.trim())
    .filter(Boolean)
    .join("\n\n");
  if (!text) return false;

  const now = Date.now();
  for (const queuedMessage of queued) {
    const sentMessage = { ...queuedMessage, timestamp: now };
    delete sentMessage.deliveryStatus;
    store.upsertUserMessage(sessionId, sentMessage);
  }
  useSessionStore.getState().updateSessionState(sessionId, "working", now);
  relay.sendEnvelope({
    type: "user_input",
    sessionId,
    payload: { text, messageId: queued[0].id },
    seq: 0,
    timestamp: now,
    source: "client",
    version: MESSAGE_ENVELOPE_VERSION,
  });
  return true;
}

function handleAssistantMessage(env: Extract<MessageEnvelope, { type: "assistant_message" }>) {
  useChatStore.getState().upsertAssistantSnapshot(env.sessionId, env.payload);
}

function handleUserInput(env: Extract<MessageEnvelope, { type: "user_input" }>) {
  const timestamp = Number.isFinite(env.timestamp) ? env.timestamp : Date.now();
  const messageId = env.payload.messageId ?? `${env.sessionId}-user-${timestamp}`;
  useChatStore.getState().addUserMessage(env.sessionId, {
    id: messageId,
    role: "user",
    text: env.payload.text,
    isPartial: false,
    timestamp,
    toolCalls: [],
  });
}

function upsertQuestion(
  sessionId: string,
  approval: ToolApprovalRequest,
  answer?: Extract<CursorAnswer, { type: "ask_question" }>,
) {
  const prompt = approval.cursorPrompt;
  if (prompt?.type !== "ask_question") return;
  useChatStore.getState().upsertActivityMessage(sessionId, {
    id: approval.toolCallId ?? prompt.toolCallId ?? approval.requestId,
    source: "claude-native",
    kind: "tool",
    toolName: approval.toolName,
    status: answer ? "done" : "running",
    questionState: answer ? "resolved" : "pending",
    durable: false,
    ...getQuestionActivity(prompt, answer),
  });
}

function handleToolUseRequest(
  env: Extract<MessageEnvelope, { type: "tool_use_request" }>,
  relay: ChatRelay | null,
) {
  const store = useChatStore.getState();
  // The request id and the provider call id belong to separate namespaces.
  const approval: ToolApprovalRequest = {
    requestId: env.payload.toolId,
    toolCallId: env.payload.toolCallId ?? env.payload.cursorPrompt?.toolCallId,
    toolName: env.payload.toolName,
    input: env.payload.parameters,
    ...(env.payload.options ? { options: env.payload.options } : {}),
    ...(env.payload.cursorPrompt ? { cursorPrompt: env.payload.cursorPrompt } : {}),
    status: "pending",
  };
  store.addApprovalRequest(env.sessionId, approval);
  if (!store.bySessionId[env.sessionId]?.resolvedRequestIds.includes(approval.requestId))
    upsertQuestion(env.sessionId, approval);
  relay?.sendControl({
    type: "permission_request_delivered",
    sessionId: env.sessionId,
    requestId: env.payload.toolId,
  });
}

function handleToolResult(env: Extract<MessageEnvelope, { type: "tool_result" }>) {
  const { toolId, isError, result, denied } = env.payload;
  useChatStore
    .getState()
    .completeActivityMessage(env.sessionId, toolId, denied || isError ? "error" : "done", {
      ...(denied ? { denied: true } : isError ? { output: toolErrorOutput(result) } : {}),
    });
}

function handleAssistantToolUse(env: Extract<MessageEnvelope, { type: "assistant_tool_use" }>) {
  // 非审批型工具调用只承载“正在用哪个工具”的语义。审批型工具仍走 tool_use_request。
  const store = useChatStore.getState();
  store.setWorkingTool(env.sessionId, env.payload.toolName);
  store.upsertActivityMessage(env.sessionId, {
    id: env.payload.toolId,
    source: "claude-native",
    kind: "tool",
    status: "running",
    toolName: env.payload.toolName,
    text: summarizeClaudeToolActivity(env.payload.toolName, env.payload.parameters),
    details: getClaudeToolActivityDetails(env.payload.toolName, env.payload.parameters),
    durable: false,
  });
}

function handlePendingApprovalsPush(
  msg: Extract<RelayControlMessage, { type: "pending_approvals_push" }>,
  relay: Pick<RelayClient, "sendControl"> | null,
) {
  const store = useChatStore.getState();
  const approvals = msg.approvals.map((appr) => ({
    requestId: appr.requestId,
    toolCallId: appr.toolCallId ?? appr.cursorPrompt?.toolCallId,
    toolName: appr.toolName,
    input: appr.input,
    ...(appr.options ? { options: appr.options } : {}),
    ...(appr.cursorPrompt ? { cursorPrompt: appr.cursorPrompt } : {}),
    status: "pending" as const,
  }));
  store.replacePendingApprovals(msg.sessionId, approvals, msg.recentDecisions);
  for (const appr of useChatStore.getState().bySessionId[msg.sessionId].pendingApprovals) {
    upsertQuestion(msg.sessionId, appr);
    relay?.sendControl({
      type: "permission_request_delivered",
      sessionId: msg.sessionId,
      requestId: appr.requestId,
    });
  }
}

function handlePermissionDecisionResult(
  msg: Extract<RelayControlMessage, { type: "permission_decision_result" }>,
) {
  const store = useChatStore.getState();
  const approvals = store.bySessionId[msg.sessionId]?.pendingApprovals ?? [];
  const approval = approvals.find((item) => item.requestId === msg.requestId);
  if (!msg.delivered) {
    if (approval?.status !== "pending") return;
    const expired =
      msg.message === "Permission request is no longer pending." ||
      msg.message === "Permission response could not be delivered.";
    if (expired && approval.cursorPrompt?.type === "ask_question") {
      store.completeActivityMessage(
        msg.sessionId,
        approval.toolCallId ?? approval.cursorPrompt.toolCallId ?? msg.requestId,
        "error",
      );
    }
    store.resetApproval(msg.sessionId, msg.requestId, expired);
    if (approval.submitted)
      toast.error(expired ? "审批请求已失效，已刷新状态" : "审批未送达，请重试");
    return;
  }
  if (store.bySessionId[msg.sessionId]?.resolvedRequestIds.includes(msg.requestId)) return;
  if (approval?.cursorPrompt?.type === "ask_question") {
    if (msg.outcome === "deny") {
      upsertQuestion(msg.sessionId, approval, { type: "ask_question", outcome: "skipped" });
    } else if (msg.cursorAnswer?.type === "ask_question") {
      upsertQuestion(msg.sessionId, approval, msg.cursorAnswer);
    } else {
      // Older proxies acknowledge approval without returning the selection.
      store.completeActivityMessage(
        msg.sessionId,
        approval.toolCallId ?? approval.cursorPrompt.toolCallId ?? msg.requestId,
        "done",
      );
    }
  }
  // Automatic cancellations and invalid options have an outcome but no human decision.
  const kind = msg.decisionKind;
  const decision: RecentDecision | undefined =
    kind &&
    approval?.cursorPrompt?.type !== "ask_question" &&
    (kind === "plan_accepted") === (msg.outcome === "allow")
      ? {
          requestId: msg.requestId,
          decisionKind: kind,
          toolCallId: msg.toolCallId ?? approval?.toolCallId,
          summary: msg.summary,
          decidedAt: msg.decidedAt ?? Date.now(),
        }
      : undefined;
  store.updateApprovalStatus(
    msg.sessionId,
    msg.requestId,
    msg.outcome === "allow" ? "approved" : "denied",
    decision,
  );
}

function handleSessionHistoryMessages(
  msg: Extract<RelayControlMessage, { type: "session_history_messages" }>,
) {
  const store = useChatStore.getState();
  store.loadHistoryPage(msg.sessionId, {
    mode: msg.before ? "prepend" : "replace",
    messages: msg.messages,
    hasMore: msg.hasMore,
    nextBefore: msg.nextBefore,
  });
}

function handleTurnResult(
  msg: Extract<RelayControlMessage, { type: "turn_result" }>,
  relay: ChatRelay | null,
) {
  const store = useChatStore.getState();
  const wasCompacting =
    useSessionStore.getState().sessions.find((session) => session.sessionId === msg.sessionId)
      ?.state === "compacting";
  const resultText = typeof msg.result === "string" ? msg.result : "";
  if (wasCompacting) useSessionStore.getState().updateSessionState(msg.sessionId, "idle");
  if (wasCompacting || msg.compactStartFailed) {
    showCompactEndToast(msg.sessionId, msg.success && !msg.isError, resultText);
  }
  const failed = !msg.success || msg.isError;
  if (failed) {
    // A streamed answer can precede a provider/runtime failure. Always append the terminal
    // reason unless the proxy already emitted that exact text as the final assistant snapshot.
    const failureText = resultText.trim() || "本轮执行失败";
    const slice = store.bySessionId[msg.sessionId];
    const last = lastTurnMessage(slice?.messages);
    const reasonAlreadyVisible = last?.role === "assistant" && last.text.trim() === failureText;
    if (!msg.compactStartFailed && !reasonAlreadyVisible) {
      store.upsertAssistantSnapshot(msg.sessionId, {
        turnId: `${msg.sessionId}-failure-${Date.now()}`,
        revision: 1,
        text: failureText,
        status: "completed",
      });
    }
    store.markTurnFailed(msg.sessionId);
  } else {
    if (resultText.trim()) {
      const slice = store.bySessionId[msg.sessionId];
      const last = lastTurnMessage(slice?.messages);
      const lastAssistantHasText = last?.role === "assistant" && last.text.trim().length > 0;
      if (!lastAssistantHasText) {
        store.upsertAssistantSnapshot(msg.sessionId, {
          turnId: `${msg.sessionId}-result-${Date.now()}`,
          revision: 1,
          text: resultText,
          status: "completed",
        });
      }
    }
    store.markTurnComplete(msg.sessionId);
  }
  // A failed turn is still terminal. Flush intentionally queued input as before; otherwise the
  // queued bubbles would remain stranded after the session returns to idle.
  flushQueuedUserInputBatch(msg.sessionId, relay);
}

function handleTerminalTitle(msg: Extract<RelayControlMessage, { type: "terminal_title" }>) {
  // proxy 抽 OSC 0 后推送, chat-header 为 PTY 模式优先用这个值
  useSessionStore.getState().setPtyTitle(msg.sessionId, msg.title);
}

export function registerChatDispatcher(): () => void {
  return registerDispatcher("registerChatDispatcher", (relay) => createChatMessageHandler(relay));
}

export function createChatMessageHandler(relay: ChatRelay | null): (msg: InboundMessage) => void {
  return (msg: InboundMessage) => {
    switch (msg.type) {
      case "assistant_message":
        handleAssistantMessage(msg);
        break;
      case "tool_use_request":
        handleToolUseRequest(msg, relay);
        break;
      case "tool_result":
        handleToolResult(msg);
        break;
      case "assistant_tool_use":
        handleAssistantToolUse(msg);
        break;
      case "thinking":
        // thinking 文本不落入消息流，仅记录活跃推理修订号供实时状态指示使用。
        useChatStore.getState().recordThinkingActivity(msg.sessionId);
        break;
      case "user_input":
        handleUserInput(msg);
        break;
      case "pending_approvals_push":
        handlePendingApprovalsPush(msg, relay);
        break;
      case "permission_decision_result":
        handlePermissionDecisionResult(msg);
        break;
      case "session_history_messages":
        if (msg.requestId || msg.error) break;
        handleSessionHistoryMessages(msg);
        break;
      case "turn_result":
        handleTurnResult(msg, relay);
        break;
      case "session_list":
        if ("payload" in msg) {
          for (const session of msg.payload.sessions) {
            if (session.state === "idle") flushQueuedUserInputBatch(session.sessionId, relay);
          }
        }
        break;
      case "session_status":
        if ("payload" in msg && msg.payload.state === "idle") {
          flushQueuedUserInputBatch(msg.payload.sessionId, relay);
        }
        break;
      case "cursor_session_ui":
        if (msg.payload.kind === "todos") {
          useChatStore
            .getState()
            .applyCursorTodos(msg.sessionId, msg.payload.todos, msg.payload.merge);
        }
        break;
      case "terminal_title":
        handleTerminalTitle(msg);
        break;
      default:
        break;
    }
  };
}
