import { useLayoutEffect } from "react";
import { useCommandStore } from "@/stores/command-store";

/** Keep the slash-command projection aligned with the session shown by ChatPage. */
export function useChatCommandSession(sessionId: string): void {
  const commands = useCommandStore.forScope();
  useLayoutEffect(() => {
    commands.getState().setActiveSession(sessionId);

    return () => {
      const store = commands.getState();
      // A route transition can activate its new session before an older tree finishes
      // unmounting. Never let the stale cleanup clear that newer projection.
      if (store.activeSessionId === sessionId) store.setActiveSession(null);
    };
  }, [commands, sessionId]);
}
