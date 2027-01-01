import type { ChatMessage } from "@/stores/chat-store";

export type ActivityGroupStatus = "running" | "waiting_approval" | "error" | "denied" | "done";

export interface ChatSingleDisplayItem {
  kind: "message";
  key: string;
  message: ChatMessage;
  messageIndex: number;
}

export interface ChatActivityGroupDisplayItem {
  kind: "activity-group";
  key: string;
  messages: ChatMessage[];
  messageIndexes: number[];
  status: ActivityGroupStatus;
  defaultExpanded: boolean;
  lockExpanded: boolean;
  summary: string;
  latestRunningText: string | null;
}

export type ChatDisplayItem = ChatSingleDisplayItem | ChatActivityGroupDisplayItem;

interface BuildChatDisplayItemsOptions {
  pendingApprovalToolCallIds?: ReadonlySet<string>;
  findMatchIdSet?: ReadonlySet<string>;
}

function getActivityStatus(message: ChatMessage, waitingApproval: boolean): ActivityGroupStatus {
  if (waitingApproval) return "waiting_approval";
  if (message.activity?.denied) return "denied";
  if (message.activity?.status === "error") return "error";
  if (message.activity?.status === "running" || (message.isPartial && !message.activity?.status)) {
    return "running";
  }
  return "done";
}

function createActivityGroupItem(
  messages: ChatMessage[],
  messageIndexes: number[],
  pendingApprovalToolCallIds: ReadonlySet<string>,
  findMatchIdSet: ReadonlySet<string>,
): ChatActivityGroupDisplayItem {
  let hasWaitingApproval = false;
  let errorCount = 0;
  let hasDenied = false;
  let hasFindMatch = false;
  let latestRunningText: string | null = null;

  for (const message of messages) {
    const waitingApproval =
      !!message.activity &&
      !message.activity.receiptOnly &&
      pendingApprovalToolCallIds.has(message.activity.id);
    const status = getActivityStatus(message, waitingApproval);
    if (status === "waiting_approval") hasWaitingApproval = true;
    else if (status === "error") errorCount += 1;
    else if (status === "denied") hasDenied = true;
    else if (status === "running") latestRunningText = message.text;

    if (findMatchIdSet.has(message.id)) hasFindMatch = true;
  }

  const status: ActivityGroupStatus = hasWaitingApproval
    ? "waiting_approval"
    : errorCount > 0
      ? "error"
      : hasDenied
        ? "denied"
        : latestRunningText !== null
          ? "running"
          : "done";

  const count = messages.length;
  const summary =
    status === "running"
      ? latestRunningText?.trim() || "正在执行"
      : status === "waiting_approval"
        ? `${count} 个操作，待审批`
        : status === "error"
          ? `${count} 个操作，${errorCount} 失败`
          : status === "denied"
            ? `${count} 个操作，已拒绝`
            : `已执行 ${count} 个操作`;

  // Key by the trailing message id so prepending older history merges smoothly without losing expand state.
  const trailingId =
    messages[messages.length - 1]?.id ?? String(messageIndexes[messageIndexes.length - 1]);

  return {
    kind: "activity-group",
    key: `ag-${trailingId}`,
    messages,
    messageIndexes,
    status,
    defaultExpanded: hasFindMatch,
    lockExpanded: hasFindMatch,
    summary,
    latestRunningText,
  };
}

export function buildChatDisplayItems(
  messages: ChatMessage[],
  options: BuildChatDisplayItemsOptions = {},
): ChatDisplayItem[] {
  const pendingIds = options.pendingApprovalToolCallIds ?? EMPTY_SET;
  const findIds = options.findMatchIdSet ?? EMPTY_SET;
  const items: ChatDisplayItem[] = [];

  let runMessages: ChatMessage[] = [];
  let runIndexes: number[] = [];

  const flushRun = () => {
    if (runMessages.length === 0) return;
    items.push(createActivityGroupItem(runMessages, runIndexes, pendingIds, findIds));
    runMessages = [];
    runIndexes = [];
  };

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === "activity") {
      runMessages.push(message);
      runIndexes.push(index);
      continue;
    }
    flushRun();
    items.push({
      kind: "message",
      key: message.id,
      message,
      messageIndex: index,
    });
  }
  flushRun();

  return items;
}

export function findDisplayItemIndexByMessageId(
  displayItems: ChatDisplayItem[],
  messageId: string,
): number {
  for (let index = 0; index < displayItems.length; index += 1) {
    const item = displayItems[index];
    if (item.kind === "message") {
      if (item.message.id === messageId) return index;
      continue;
    }
    if (item.messages.some((message) => message.id === messageId)) return index;
  }
  return -1;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
