import type { RecentDecision } from "@dev-anywhere/shared";
import type { ChatActivityInfo, ChatMessage } from "./chat-store";

// Hook approvals without a tool call have a separate identity namespace.
// Neither an RPC request id nor a textual summary identifies a provider call.
type Decision = Omit<RecentDecision, "requestId"> & { requestId?: string };
type Completion = { status: "done" | "error"; output?: string };
export interface ActivityIndex {
  decisions: Decision[];
  results: Map<string, Completion>;
}

export const emptyActivityIndex: ActivityIndex = { decisions: [], results: new Map() };

function key(decision: Decision) {
  return decision.toolCallId ? `tool:${decision.toolCallId}` : `receipt:${decision.requestId}`;
}

function activityKey(activity: ChatActivityInfo) {
  return activity.receiptOnly ? `receipt:${activity.id}` : `tool:${activity.id}`;
}

function withDecision(index: ActivityIndex, decision: Decision): ActivityIndex {
  const previous = index.decisions.find((item) => key(item) === key(decision));
  if (
    previous &&
    (!decision.requestId ||
      previous.requestId === decision.requestId ||
      (previous.requestId && previous.decidedAt > decision.decidedAt))
  )
    return index;
  // A reconnect snapshot may predate decisions that arrived on the live channel.
  // Keep the newest receipts by decision time, not network arrival order.
  const decisions = [...index.decisions.filter((item) => item !== previous), decision];
  decisions.sort((a, b) => a.decidedAt - b.decidedAt);
  return { ...index, decisions: decisions.slice(-32) };
}

export function completedTool(
  index: ActivityIndex,
  id: string,
  result: Completion & { denied?: boolean },
): ActivityIndex {
  if (result.denied)
    return withDecision(index, {
      toolCallId: id,
      decisionKind: "tool_denied",
      decidedAt: Date.now(),
    });
  // A result can race its tool notification or an in-flight history request.
  const results = new Map(index.results);
  results.set(id, result);
  if (results.size > 64) results.delete(results.keys().next().value!);
  return { ...index, results };
}

function applyDecision(activity: ChatActivityInfo, decision: Decision): ChatActivityInfo {
  const denied = decision.decisionKind !== "plan_accepted";
  const target = activity.placeholder ? decision.summary || "本次操作" : activity.text;
  const text =
    decision.decisionKind === "tool_denied"
      ? target.startsWith("已拒绝")
        ? target
        : `已拒绝${target}`
      : denied
        ? "已拒绝执行计划"
        : "已接受执行计划";
  return {
    ...activity,
    text,
    status: denied ? "error" : "done",
    denied,
    decisionKind: decision.decisionKind,
    output: undefined,
  };
}

export function settleActivity(
  activity: ChatActivityInfo,
  index: ActivityIndex,
  previous?: ChatActivityInfo,
): ChatActivityInfo {
  if (activity.kind !== "tool" || activity.questionState) return activity;
  if (previous?.questionState) return previous;
  const decision = index.decisions.find((item) => key(item) === activityKey(activity));
  if (decision) return applyDecision(activity, decision);
  if (activity.decisionKind) return activity;
  if (previous?.decisionKind && previous.decisionKind !== "tool_denied") return previous;
  if (activity.denied || previous?.denied)
    return applyDecision(activity, { decisionKind: "tool_denied", decidedAt: 0 });
  const result = index.results.get(activity.id);
  if (result) return { ...activity, ...result };
  if (activity.status === "running" && previous && previous.status !== "running") {
    return { ...activity, status: previous.status, output: previous.output };
  }
  return activity;
}

// Reapply the in-memory receipts after the regular history merge. This also
// handles an empty page when a pre-tool hook declined before a tool existed.
export function projectDecisions(
  sessionId: string,
  slice: { messages: ChatMessage[]; activityIndex: ActivityIndex },
  incoming: ChatMessage[],
  receipts: RecentDecision[] = [],
) {
  let activityIndex = slice.activityIndex;
  // Historical refusals belong to the loaded page. settleActivity carries their
  // evidence forward without evicting a live receipt or republishing old pages.
  for (const receipt of receipts) activityIndex = withDecision(activityIndex, receipt);
  const previous = new Map<string, ChatMessage>();
  for (const m of slice.messages)
    if (m.activity?.kind === "tool") previous.set(activityKey(m.activity), m);
  const messages: ChatMessage[] = [];
  const seen = new Set<string>();
  for (const m of incoming) {
    if (m.activity?.kind !== "tool") {
      messages.push(m);
      continue;
    }
    const id = activityKey(m.activity);
    if (seen.has(id)) continue;
    seen.add(id);
    const old = previous.get(id);
    const activity = settleActivity(m.activity, activityIndex, old?.activity);
    messages.push({
      ...m,
      id: old?.id ?? m.id,
      activity,
      text: activity.text,
      isPartial: activity.status === "running",
    });
  }
  for (const decision of activityIndex.decisions) {
    const id = key(decision);
    if (seen.has(id)) continue;
    const prior = previous.get(id);
    const activity = applyDecision(
      prior?.activity ?? {
        id: decision.toolCallId ?? decision.requestId!,
        receiptOnly: !decision.toolCallId,
        kind: "tool",
        source: "claude-native",
        durable: false,
        placeholder: true,
        text: "",
        status: "done",
      },
      decision,
    );
    const row: ChatMessage = {
      id: prior?.id ?? `${sessionId}-decision-${id}`,
      role: "activity",
      text: activity.text,
      timestamp: prior?.timestamp || decision.decidedAt,
      toolCalls: [],
      isPartial: false,
      activity,
    };
    const next = messages.findIndex((m) => m.timestamp > row.timestamp);
    messages.splice(next < 0 ? messages.length : next, 0, row);
  }
  return { messages, activityIndex };
}

// A pre-tool refusal can arrive in the middle of a streaming assistant turn.
export function lastTurnMessage(messages: ChatMessage[] = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!messages[i].activity?.decisionKind) return messages[i];
  }
}
