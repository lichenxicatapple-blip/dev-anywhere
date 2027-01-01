import { toast } from "@/components/toast";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { useChatStore } from "@/stores/chat-store";

// Single-flight abort entry shared by Composer, Voice Pilot, and message-level controls.
export function abortSessionTurn(sessionId: string): boolean {
  const store = useChatStore.getState();
  if (store.bySessionId[sessionId]?.stopping) return false;
  store.setStopping(sessionId, true);
  const sent = relayClientRef?.sendControl({ type: "session_worker_abort", sessionId }) ?? false;
  if (!sent) {
    useChatStore.getState().setStopping(sessionId, false);
    toast.warning("停止任务失败，请检查开发机连接");
    return false;
  }
  return true;
}
