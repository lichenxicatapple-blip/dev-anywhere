import type { SessionHistoryMessage } from "@dev-anywhere/shared";

export const COMPACT_HISTORY_MARKER = "上下文已压缩";

export function acpHistoryMessage(message: SessionHistoryMessage): SessionHistoryMessage {
  return message.role === "user" && message.text.trim() === "/compact"
    ? { ...message, role: "system", text: COMPACT_HISTORY_MARKER }
    : message;
}
