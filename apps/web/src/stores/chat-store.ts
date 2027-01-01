// 聊天状态管理: 按 sessionId 切片, 每个 slice 含消息/审批/引用/输入草稿
import { createProxyStore } from "./proxy-store";
import { toolErrorOutput } from "@dev-anywhere/shared";
import { devtools } from "zustand/middleware";
import type {
  ApprovalOption,
  AssistantMessagePayload,
  CursorPrompt,
  CursorTodo,
  RecentDecision,
  SessionHistoryMessage,
} from "@dev-anywhere/shared";
import {
  completedTool,
  emptyActivityIndex,
  lastTurnMessage,
  projectDecisions,
  settleActivity,
  type ActivityIndex,
} from "./activity-decisions";
import type { ChatActivityDetail } from "@/lib/chat-activity-detail";
import { getClaudeToolActivityDetails } from "@/lib/claude-activity-summary";

export interface ToolCallInfo {
  toolName: string;
  input: Record<string, unknown>;
  output?: string;
  collapsed: boolean;
}

export interface ToolApprovalRequest {
  requestId: string;
  toolCallId?: string;
  submitted?: boolean;
  toolName: string;
  input: Record<string, unknown>;
  options?: ApprovalOption[];
  cursorPrompt?: CursorPrompt;
  status: "pending" | "approved" | "denied";
}

export interface QuotedMessage {
  from: "assistant" | "user";
  text: string;
}

export interface ChatDraftAttachment {
  id: string;
  kind: "image" | "file";
  file: File;
  path: string;
}

export type ChatActivitySource = "claude-native" | "user-action";
export type ChatActivityKind = "tool" | "marker";
export type ChatActivityStatus = "running" | "done" | "error";

export type { ChatActivityDetail };

export interface ChatActivityInfo {
  id: string;
  source: ChatActivitySource;
  kind: ChatActivityKind;
  status: ChatActivityStatus;
  text: string;
  durable: boolean;
  toolName?: string;
  details?: ChatActivityDetail[];
  output?: string;
  denied?: boolean;
  decisionKind?: RecentDecision["decisionKind"];
  placeholder?: boolean;
  receiptOnly?: boolean;
  questionState?: "pending" | "resolved";
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system" | "activity";
  text: string;
  isPartial: boolean;
  inputMethod?: "voice";
  timestamp: number;
  toolCalls: ToolCallInfo[];
  deliveryStatus?: "queued";
  quotedMessage?: QuotedMessage;
  activity?: ChatActivityInfo;
  revision?: number;
  historyId?: string;
}

interface ChatSessionSlice {
  messages: ChatMessage[];
  readingScrollTop: number | null;
  followLatestRequest: number;
  turnCompletionVersion: number;
  historyInitialized: boolean;
  historyHasMore: boolean;
  historyNextBefore: string | null;
  historyLoading: boolean;
  // workingToolName 保留：session.state 只到 working 粒度，承载不了具体工具名
  workingToolName: string;
  thinkingRevision: number;
  pendingApprovals: ToolApprovalRequest[];
  activityIndex: ActivityIndex;
  resolvedRequestIds: string[];
  cursorTodos: CursorTodo[];
  quotedMessage: QuotedMessage | null;
  inputDraft: string;
  draftAttachments: ChatDraftAttachment[];
  pendingAttachmentUploads: number;
  stopping: boolean;
}

export const EMPTY_SLICE: ChatSessionSlice = {
  messages: [],
  readingScrollTop: null,
  followLatestRequest: 0,
  turnCompletionVersion: 0,
  historyInitialized: false,
  historyHasMore: false,
  historyNextBefore: null,
  historyLoading: false,
  workingToolName: "",
  thinkingRevision: 0,
  pendingApprovals: [],
  activityIndex: emptyActivityIndex,
  resolvedRequestIds: [],
  cursorTodos: [],
  quotedMessage: null,
  inputDraft: "",
  draftAttachments: [],
  pendingAttachmentUploads: 0,
  stopping: false,
};

interface ChatStoreState {
  bySessionId: Record<string, ChatSessionSlice>;

  upsertAssistantSnapshot: (sessionId: string, snapshot: AssistantMessagePayload) => void;
  // 测试/本地注入辅助；线上消息只走 upsertAssistantSnapshot。
  appendAssistantText: (sessionId: string, text: string) => void;
  upsertActivityMessage: (sessionId: string, activity: ChatActivityInfo) => void;
  completeActivityMessage: (
    sessionId: string,
    activityId: string,
    status: Extract<ChatActivityStatus, "done" | "error">,
    result?: { denied?: boolean; output?: string },
  ) => void;
  addUserMessage: (sessionId: string, message: ChatMessage) => void;
  upsertUserMessage: (sessionId: string, message: ChatMessage) => void;
  removeMessage: (sessionId: string, messageId: string) => void;
  markTurnComplete: (sessionId: string) => void;
  markTurnFailed: (sessionId: string) => void;
  addToolCall: (sessionId: string, messageId: string, toolCall: ToolCallInfo) => void;
  updateToolResult: (
    sessionId: string,
    messageId: string,
    toolIndex: number,
    output: string,
  ) => void;
  toggleToolCollapse: (sessionId: string, messageId: string, toolIndex: number) => void;
  addApprovalRequest: (sessionId: string, request: ToolApprovalRequest) => void;
  replacePendingApprovals: (
    sessionId: string,
    requests: ToolApprovalRequest[],
    decisions?: RecentDecision[],
  ) => void;
  markApprovalSubmitted: (sessionId: string, requestId: string) => void;
  resetApproval: (sessionId: string, requestId: string, expired: boolean) => void;
  applyCursorTodos: (sessionId: string, todos: CursorTodo[], merge: boolean) => void;
  updateApprovalStatus: (
    sessionId: string,
    requestId: string,
    status: "approved" | "denied",
    decision?: RecentDecision,
  ) => void;
  setWorkingTool: (sessionId: string, toolName: string) => void;
  recordThinkingActivity: (sessionId: string) => void;
  setQuotedMessage: (sessionId: string, quote: QuotedMessage | null) => void;
  setInputDraft: (sessionId: string, draft: string) => void;
  addDraftAttachment: (sessionId: string, attachment: ChatDraftAttachment) => void;
  removeDraftAttachment: (sessionId: string, attachmentId: string) => void;
  clearDraftAttachments: (sessionId: string) => void;
  changePendingAttachmentUploads: (sessionId: string, delta: number) => void;
  setReadingScrollTop: (sessionId: string, scrollTop: number | null) => void;
  requestFollowLatest: (sessionId: string) => void;
  loadHistory: (sessionId: string, messages: SessionHistoryMessage[]) => void;
  loadHistoryPage: (
    sessionId: string,
    page: {
      mode: "replace" | "prepend" | "refresh";
      messages: SessionHistoryMessage[];
      hasMore?: boolean;
      nextBefore?: string;
      preserveLiveSince?: number;
    },
  ) => void;
  setHistoryLoading: (sessionId: string, loading: boolean) => void;
  setStopping: (sessionId: string, stopping: boolean) => void;
  clearSession: (sessionId: string) => void;
  clearAllSessions: () => void;
}

// 读取 slice 并应用 updater, 返回新的 bySessionId 增量
function updateSlice(
  state: ChatStoreState,
  sessionId: string,
  updater: (slice: ChatSessionSlice) => ChatSessionSlice,
): ChatStoreState | Partial<ChatStoreState> {
  const current = state.bySessionId[sessionId] ?? EMPTY_SLICE;
  const next = updater(current);
  if (next === current) return state;
  return { bySessionId: { ...state.bySessionId, [sessionId]: next } };
}

function hashHistoryText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function historyMessageId(sessionId: string, message: SessionHistoryMessage): string {
  if (message.cursor) return `history-${sessionId}-${message.cursor}`;
  if (message.role === "activity") return `history-${sessionId}-tool-${message.toolId}`;
  return `history-${sessionId}-${message.timestamp ?? "na"}-${message.role}-${hashHistoryText(
    message.text,
  )}`;
}

function toHistoryChatMessage(sessionId: string, message: SessionHistoryMessage): ChatMessage {
  if (message.role === "activity") {
    return {
      id: historyMessageId(sessionId, message),
      historyId: historyMessageId(sessionId, message),
      role: "activity",
      text: message.text,
      isPartial: message.status === "running",
      timestamp: message.timestamp || 0,
      toolCalls: [],
      activity: {
        id: message.toolId,
        source: "claude-native",
        kind: "tool",
        status: message.status,
        ...(message.denied ? { denied: true } : {}),
        ...(message.status === "error" && message.output
          ? { output: toolErrorOutput(message.output) }
          : {}),
        text: message.text,
        toolName: message.toolName,
        details: getClaudeToolActivityDetails(message.toolName, message.parameters ?? {}),
        durable: true,
      },
    };
  }
  return {
    id: historyMessageId(sessionId, message),
    role: message.role,
    text: message.text,
    isPartial: false,
    timestamp: message.timestamp || 0,
    toolCalls: [],
  };
}

function mergeMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const existingIds = new Set(existing.map((message) => message.historyId ?? message.id));
  const denials = new Set(incoming.flatMap((m) => (m.activity?.denied ? [m.activity.id] : [])));
  const current = denials.size
    ? existing.map((m) =>
        m.activity && !m.activity.receiptOnly && denials.has(m.activity.id)
          ? { ...m, activity: { ...m.activity, denied: true } }
          : m,
      )
    : existing;
  return [...incoming.filter((message) => !existingIds.has(message.id)), ...current];
}

function isHistoryRecord(sessionId: string, message: ChatMessage): boolean {
  return (message.historyId ?? message.id).startsWith(`history-${sessionId}-`);
}

function isExactHistoryDuplicate(message: ChatMessage, history: ChatMessage[]): boolean {
  if (message.activity)
    return (
      !message.activity.receiptOnly && history.some((m) => m.activity?.id === message.activity?.id)
    );
  return history.some(
    (candidate) =>
      candidate.role === message.role &&
      candidate.text.trim() === message.text.trim() &&
      Math.abs(candidate.timestamp - message.timestamp) <= 2_000,
  );
}

function isTrailingTurnHistoryDuplicate(
  sessionId: string,
  message: ChatMessage,
  messageIndex: number,
  allMessages: ChatMessage[],
  history: ChatMessage[],
): boolean {
  if (message.activity || (message.role !== "user" && message.role !== "assistant")) return false;
  const trimmed = message.text.trim();
  if (!trimmed || history.length === 0) return false;

  const historyActivityIds = new Set(
    history.flatMap((item) => (item.activity ? [item.activity.id] : [])),
  );
  for (let i = 0; i < messageIndex; i += 1) {
    const prior = allMessages[i];
    if (!prior || isHistoryRecord(sessionId, prior)) continue;
    if (prior.role === "user" && !isExactHistoryDuplicate(prior, history)) {
      const tail = history.at(-1);
      if (!(tail?.role === "user" && tail.text.trim() === prior.text.trim())) {
        return false;
      }
    }
    if (
      prior.activity &&
      !prior.activity.receiptOnly &&
      !historyActivityIds.has(prior.activity.id)
    ) {
      return false;
    }
  }

  const tail = history.at(-1);
  if (tail?.role === message.role && tail.text.trim() === trimmed) return true;
  if (message.role !== "assistant" || message.isPartial) return false;

  let lastUserIndex = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  let matchedIndex = -1;
  for (let i = history.length - 1; i > lastUserIndex; i -= 1) {
    const candidate = history[i];
    if (candidate?.role === "assistant") {
      if (candidate.text.trim() === trimmed) matchedIndex = i;
      break;
    }
  }
  if (matchedIndex < 0) return false;

  const afterActivityIds = new Set(
    history.slice(matchedIndex + 1).flatMap((item) => (item.activity ? [item.activity.id] : [])),
  );
  if (afterActivityIds.size > 0) {
    for (let i = 0; i < messageIndex; i += 1) {
      const activityId = allMessages[i]?.activity?.id;
      if (activityId && afterActivityIds.has(activityId)) return false;
    }
  }
  return true;
}

function hasPersistedCurrentTurnAssistant(
  sessionId: string,
  messages: ChatMessage[],
  text: string,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (!item || item.role === "user") return false;
    if (item.activity) {
      if (!item.activity.receiptOnly) return false;
      continue;
    }
    if (item.role === "assistant") {
      return isHistoryRecord(sessionId, item) && item.text.trim() === trimmed;
    }
  }
  return false;
}

let liveMessageCounter = 0;

function liveMessageId(sessionId: string, role: "assistant" | "activity"): string {
  liveMessageCounter += 1;
  return `${sessionId}-${role}-${Date.now()}-${liveMessageCounter}`;
}

function activityMessageId(sessionId: string, activityId: string): string {
  return `${sessionId}-activity-${activityId}`;
}

function closeAssistantPartials(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) =>
    m.role === "assistant" && m.isPartial ? { ...m, isPartial: false } : m,
  );
}

function completeRunningActivities(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) =>
    m.role === "activity" && m.activity?.status === "running"
      ? {
          ...m,
          isPartial: false,
          activity: { ...m.activity, status: "done" },
        }
      : m,
  );
}

function failRunningActivities(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) =>
    m.role === "activity" && m.activity?.status === "running"
      ? {
          ...m,
          isPartial: false,
          activity: { ...m.activity, status: "error" },
        }
      : m,
  );
}

export const useChatStore = createProxyStore<ChatStoreState>()(
  devtools(
    (set, get) => ({
      bySessionId: {},

      upsertAssistantSnapshot: (sessionId, snapshot) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            const messageId = `${sessionId}-assistant-${snapshot.turnId}`;
            const existingIndex = slice.messages.findIndex((message) => message.id === messageId);
            if (existingIndex >= 0) {
              const existing = slice.messages[existingIndex];
              if ((existing?.revision ?? 0) >= snapshot.revision) return slice;
              const next = slice.messages.slice();
              next[existingIndex] = {
                ...existing,
                text: snapshot.text,
                isPartial: snapshot.status === "streaming",
                revision: snapshot.revision,
              };
              return { ...slice, messages: next };
            }
            const role = snapshot.role ?? "assistant";
            if (
              role === "assistant" &&
              snapshot.status === "completed" &&
              hasPersistedCurrentTurnAssistant(sessionId, slice.messages, snapshot.text)
            ) {
              return slice;
            }
            const newMsg: ChatMessage = {
              id: messageId,
              role,
              text: snapshot.text,
              isPartial: snapshot.status === "streaming",
              timestamp: Date.now(),
              toolCalls: [],
              revision: snapshot.revision,
            };
            return { ...slice, messages: [...slice.messages, newMsg] };
          }),
        ),

      appendAssistantText: (sessionId, text) => {
        const slice = get().bySessionId[sessionId];
        const last = lastTurnMessage(slice?.messages);
        if (last?.role === "assistant" && last.isPartial && last.revision !== undefined) {
          get().upsertAssistantSnapshot(sessionId, {
            turnId: last.id.slice(`${sessionId}-assistant-`.length),
            revision: last.revision + 1,
            text: last.text + text,
            status: "streaming",
          });
          return;
        }
        get().upsertAssistantSnapshot(sessionId, {
          turnId: liveMessageId(sessionId, "assistant"),
          revision: 1,
          text,
          status: "streaming",
        });
      },

      upsertActivityMessage: (sessionId, incoming) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            const messageId = activityMessageId(sessionId, incoming.id);
            const existingIndex = slice.messages.findIndex(
              (m) => !m.activity?.receiptOnly && m.activity?.id === incoming.id,
            );
            const activity = settleActivity(
              incoming,
              slice.activityIndex,
              slice.messages[existingIndex]?.activity,
            );
            if (existingIndex >= 0) {
              // A provider may patch the original tool input after the form or its
              // answer arrived. Such patches contain less information than either.
              const questionState = slice.messages[existingIndex].activity?.questionState;
              if (questionState === "resolved" || (questionState && !activity.questionState))
                return slice;
              const next = slice.messages.slice();
              const existing = next[existingIndex];
              next[existingIndex] = {
                ...existing,
                role: "activity",
                text: activity.text,
                isPartial: activity.status === "running",
                activity,
              };
              return { ...slice, messages: next };
            }
            const newMsg: ChatMessage = {
              id: messageId,
              role: "activity",
              text: activity.text,
              isPartial: activity.status === "running",
              timestamp: Date.now(),
              toolCalls: [],
              activity,
            };
            return { ...slice, messages: [...closeAssistantPartials(slice.messages), newMsg] };
          }),
        ),

      completeActivityMessage: (sessionId, activityId, status, result) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            const activityIndex = completedTool(slice.activityIndex, activityId, {
              status,
              ...result,
            });
            if (result?.denied)
              return {
                ...slice,
                ...projectDecisions(sessionId, { ...slice, activityIndex }, slice.messages),
              };
            return {
              ...slice,
              activityIndex,
              messages: slice.messages.map((m) => {
                if (
                  !m.activity ||
                  m.activity.receiptOnly ||
                  m.activity.id !== activityId ||
                  m.activity.decisionKind ||
                  m.activity.denied
                )
                  return m;
                return {
                  ...m,
                  isPartial: false,
                  activity: { ...m.activity, status, output: result?.output },
                };
              }),
            };
          }),
        ),

      addUserMessage: (sessionId, message) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            if (slice.messages.some((m) => m.id === message.id)) return slice;
            return {
              ...slice,
              ...(message.deliveryStatus ? {} : { thinkingRevision: 0 }),
              messages: [...slice.messages, message],
            };
          }),
        ),

      upsertUserMessage: (sessionId, message) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            const reset = message.deliveryStatus ? {} : { thinkingRevision: 0 };
            const index = slice.messages.findIndex((m) => m.id === message.id);
            if (index === -1) {
              return { ...slice, ...reset, messages: [...slice.messages, message] };
            }
            const next = slice.messages.slice();
            next[index] = message;
            return { ...slice, ...reset, messages: next };
          }),
        ),

      removeMessage: (sessionId, messageId) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            const next = slice.messages.filter((m) => m.id !== messageId);
            if (next.length === slice.messages.length) return slice;
            return { ...slice, messages: next };
          }),
        ),

      markTurnComplete: (sessionId) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            messages: completeRunningActivities(closeAssistantPartials(slice.messages)),
            turnCompletionVersion: slice.turnCompletionVersion + 1,
            workingToolName: "",
            thinkingRevision: 0,
            pendingApprovals: [],
          })),
        ),

      markTurnFailed: (sessionId) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            messages: failRunningActivities(closeAssistantPartials(slice.messages)),
            turnCompletionVersion: slice.turnCompletionVersion + 1,
            workingToolName: "",
            thinkingRevision: 0,
            pendingApprovals: [],
          })),
        ),

      addToolCall: (sessionId, messageId, toolCall) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            messages: slice.messages.map((m) =>
              m.id === messageId ? { ...m, toolCalls: [...m.toolCalls, toolCall] } : m,
            ),
          })),
        ),

      updateToolResult: (sessionId, messageId, toolIndex, output) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            messages: slice.messages.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    toolCalls: m.toolCalls.map((tc, i) =>
                      i === toolIndex ? { ...tc, output } : tc,
                    ),
                  }
                : m,
            ),
          })),
        ),

      toggleToolCollapse: (sessionId, messageId, toolIndex) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            messages: slice.messages.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    toolCalls: m.toolCalls.map((tc, i) =>
                      i === toolIndex ? { ...tc, collapsed: !tc.collapsed } : tc,
                    ),
                  }
                : m,
            ),
          })),
        ),

      // 按 requestId 去重：proxy worker 在 serve 重启或 socket 瞬断重连时会重发 pending，
      // 同一 requestId 的 tool_use_request envelope 合法地到达多次；UI 必须幂等，否则出现重复卡片。
      addApprovalRequest: (sessionId, request) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            const existing = slice.pendingApprovals.find((a) => a.requestId === request.requestId);
            if (existing || slice.resolvedRequestIds.includes(request.requestId)) return slice;
            return { ...slice, pendingApprovals: [...slice.pendingApprovals, request] };
          }),
        ),

      replacePendingApprovals: (sessionId, requests, decisions = []) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            const resolvedRequestIds = [
              ...new Set([...slice.resolvedRequestIds, ...decisions.map((d) => d.requestId)]),
            ].slice(-64);
            return {
              ...slice,
              ...(decisions.length
                ? projectDecisions(sessionId, slice, slice.messages, decisions)
                : {}),
              resolvedRequestIds,
              pendingApprovals: requests.filter((r) => !resolvedRequestIds.includes(r.requestId)),
            };
          }),
        ),

      markApprovalSubmitted: (sessionId, requestId) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            pendingApprovals: slice.pendingApprovals.map((a) =>
              a.requestId === requestId && a.status === "pending" ? { ...a, submitted: true } : a,
            ),
          })),
        ),
      resetApproval: (sessionId, requestId, expired) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            pendingApprovals: slice.pendingApprovals.flatMap((a) =>
              a.requestId !== requestId || a.status !== "pending"
                ? [a]
                : expired
                  ? []
                  : [{ ...a, submitted: false }],
            ),
          })),
        ),

      applyCursorTodos: (sessionId, todos, merge) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            if (!merge) return { ...slice, cursorTodos: todos };
            const byId = new Map(slice.cursorTodos.map((todo) => [todo.id, todo]));
            for (const todo of todos) byId.set(todo.id, todo);
            return { ...slice, cursorTodos: [...byId.values()] };
          }),
        ),

      updateApprovalStatus: (sessionId, requestId, status, decision) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            ...(decision ? projectDecisions(sessionId, slice, slice.messages, [decision]) : {}),
            resolvedRequestIds: [...new Set([...slice.resolvedRequestIds, requestId])].slice(-64),
            pendingApprovals: slice.pendingApprovals.map((a) =>
              a.requestId === requestId ? { ...a, status, submitted: false } : a,
            ),
          })),
        ),

      setWorkingTool: (sessionId, toolName) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({ ...slice, workingToolName: toolName })),
        ),

      recordThinkingActivity: (sessionId) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            thinkingRevision: slice.thinkingRevision + 1,
          })),
        ),

      setQuotedMessage: (sessionId, quote) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({ ...slice, quotedMessage: quote })),
        ),

      setInputDraft: (sessionId, draft) =>
        set((state) => updateSlice(state, sessionId, (slice) => ({ ...slice, inputDraft: draft }))),

      addDraftAttachment: (sessionId, attachment) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            draftAttachments: [...slice.draftAttachments, attachment],
          })),
        ),

      removeDraftAttachment: (sessionId, attachmentId) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            draftAttachments: slice.draftAttachments.filter(
              (attachment) => attachment.id !== attachmentId,
            ),
          })),
        ),

      clearDraftAttachments: (sessionId) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({ ...slice, draftAttachments: [] })),
        ),

      changePendingAttachmentUploads: (sessionId, delta) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            pendingAttachmentUploads: Math.max(0, slice.pendingAttachmentUploads + delta),
          })),
        ),

      setReadingScrollTop: (sessionId, scrollTop) =>
        set((state) => {
          const slice = state.bySessionId[sessionId];
          if (!slice || slice.readingScrollTop === scrollTop) return state;
          return updateSlice(state, sessionId, (current) => ({
            ...current,
            readingScrollTop: scrollTop,
          }));
        }),

      requestFollowLatest: (sessionId) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({
            ...slice,
            followLatestRequest: slice.followLatestRequest + 1,
          })),
        ),

      loadHistory: (sessionId, historyMessages) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            const historyMessagesNext = historyMessages.map((m) =>
              toHistoryChatMessage(sessionId, m),
            );
            const liveMessages = slice.messages.filter(
              (m, index) =>
                !isHistoryRecord(sessionId, m) &&
                (m.deliveryStatus === "queued" ||
                  (m.role === "assistant" &&
                    m.isPartial &&
                    !isTrailingTurnHistoryDuplicate(
                      sessionId,
                      m,
                      index,
                      slice.messages,
                      historyMessagesNext,
                    ))),
            );
            return {
              ...slice,
              ...projectDecisions(sessionId, slice, [...historyMessagesNext, ...liveMessages]),
              historyInitialized: true,
              historyHasMore: false,
              historyNextBefore: null,
              historyLoading: false,
            };
          }),
        ),

      loadHistoryPage: (sessionId, page) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => {
            const historyPrefix = `history-${sessionId}-`;
            const historyMessages = page.messages.map((m) => toHistoryChatMessage(sessionId, m));
            let nextMessages: ChatMessage[];
            if (page.mode === "prepend") {
              nextMessages = mergeMessages(slice.messages, historyMessages);
            } else if (page.mode === "refresh") {
              // 恢复前台后服务端历史是已落盘消息的权威来源。只保留仍在本地排队、或在本次
              // 拉取开始后通过实时通道到达的消息，避免陈旧 partial/activity 永久留在界面。
              // 如果用户之前翻页加载过更老历史，则保留最新页首个重叠项之前的部分。
              const currentHistory = slice.messages.filter((message) =>
                (message.historyId ?? message.id).startsWith(historyPrefix),
              );
              const refreshedIds = new Set(historyMessages.map((message) => message.id));
              const firstOverlapIndex = currentHistory.findIndex((message) =>
                refreshedIds.has(message.historyId ?? message.id),
              );
              const refreshedHistory = [
                ...(firstOverlapIndex >= 0 ? currentHistory.slice(0, firstOverlapIndex) : []),
                ...historyMessages,
              ];
              const preserveLiveSince = page.preserveLiveSince ?? Number.POSITIVE_INFINITY;
              const liveMessages = slice.messages.filter(
                (message, index) =>
                  !isHistoryRecord(sessionId, message) &&
                  (message.deliveryStatus === "queued" ||
                    (message.role === "assistant" && message.isPartial
                      ? !isTrailingTurnHistoryDuplicate(
                          sessionId,
                          message,
                          index,
                          slice.messages,
                          refreshedHistory,
                        )
                      : message.timestamp >= preserveLiveSince &&
                        !isExactHistoryDuplicate(message, refreshedHistory) &&
                        !isTrailingTurnHistoryDuplicate(
                          sessionId,
                          message,
                          index,
                          slice.messages,
                          refreshedHistory,
                        ))),
              );
              nextMessages = [...refreshedHistory, ...liveMessages];
            } else {
              const preserveLiveSince = page.preserveLiveSince ?? Number.POSITIVE_INFINITY;
              nextMessages = [
                ...historyMessages,
                ...slice.messages.filter(
                  (m, index) =>
                    !isHistoryRecord(sessionId, m) &&
                    (m.deliveryStatus === "queued" ||
                      (m.role === "assistant" && m.isPartial
                        ? !isTrailingTurnHistoryDuplicate(
                            sessionId,
                            m,
                            index,
                            slice.messages,
                            historyMessages,
                          )
                        : m.timestamp >= preserveLiveSince &&
                          !isExactHistoryDuplicate(m, historyMessages) &&
                          !isTrailingTurnHistoryDuplicate(
                            sessionId,
                            m,
                            index,
                            slice.messages,
                            historyMessages,
                          ))),
                ),
              ];
            }
            return {
              ...slice,
              ...projectDecisions(sessionId, slice, nextMessages),
              historyInitialized: true,
              historyHasMore: page.hasMore ?? false,
              historyNextBefore: page.nextBefore ?? null,
              historyLoading: false,
            };
          }),
        ),

      setHistoryLoading: (sessionId, loading) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) => ({ ...slice, historyLoading: loading })),
        ),

      setStopping: (sessionId, stopping) =>
        set((state) =>
          updateSlice(state, sessionId, (slice) =>
            slice.stopping === stopping ? slice : { ...slice, stopping },
          ),
        ),

      clearSession: (sessionId) =>
        set((state) => {
          const next = { ...state.bySessionId };
          delete next[sessionId];
          return { bySessionId: next };
        }),

      clearAllSessions: () => set({ bySessionId: {} }),
    }),
    { name: "chat-store" },
  ),
);
