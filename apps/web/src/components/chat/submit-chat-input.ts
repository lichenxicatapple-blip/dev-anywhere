import { MESSAGE_ENVELOPE_VERSION, isCompactCommandText } from "@dev-anywhere/shared";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { showCompactStartToast } from "@/lib/compact-toast";
import { useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";

// Keyboard and voice submissions share the same optimistic bubble and working queue.
// Composer-only state (draft, attachments and mentions) stays with the caller.
export function submitChatInput(sessionId: string, text: string, queued: boolean): boolean {
  if (!text) return false;
  const now = Date.now();
  const messageId = `${sessionId}-user-${now}`;
  const compact = isCompactCommandText(text);
  if (queued && compact) return false;
  if (!queued) {
    if (
      !relayClientRef ||
      relayClientRef.sendEnvelope({
        type: "user_input",
        sessionId,
        payload: { text, messageId },
        seq: 0,
        timestamp: now,
        source: "client",
        version: MESSAGE_ENVELOPE_VERSION,
      }) === false
    )
      return false;
  }
  if (!compact) {
    const chat = useChatStore.getState();
    chat.addUserMessage(sessionId, {
      id: messageId,
      role: "user",
      text,
      isPartial: false,
      timestamp: now,
      toolCalls: [],
      ...(queued ? { deliveryStatus: "queued" as const } : {}),
    });
    chat.requestFollowLatest(sessionId);
  }
  if (!queued) {
    useSessionStore
      .getState()
      .updateSessionState(sessionId, compact ? "compacting" : "working", now);
    if (compact) showCompactStartToast(sessionId);
  }
  return true;
}
