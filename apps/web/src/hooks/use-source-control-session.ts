import { useLayoutEffect } from "react";
import { useAppStore } from "@/stores/app-store";
import { usePreviewStore } from "@/stores/preview-store";
import { proxyContext } from "@/services/proxy-context";
import { samePreviewScope } from "@/services/preview-scope";
import { relayClientRef } from "./use-relay-setup";

// Only the routed session probes Git. Capture the same bucket for requests,
// idle notifications and cleanup, even if the foreground changes synchronously.
export function useSourceControlSession(id: string, enabled: boolean) {
  const proxyId = useAppStore((s) => s.selectedProxyId);
  const scope = usePreviewStore((s) => s.authoritative?.scope);
  const encrypted = relayClientRef?.e2eeActive === true;
  useLayoutEffect(() => {
    const relay = relayClientRef;
    if (!enabled || !encrypted || !relay || !scope || scope.proxyId !== proxyId) return;
    const wire = relay.getPreviewScope();
    if (!wire || !samePreviewScope(scope, wire)) return;
    const ctx = proxyContext(relay);
    let alive = true;
    const current = () => {
      const app = useAppStore.getState();
      return (
        alive &&
        relay === relayClientRef &&
        relay.e2eeActive &&
        ctx.isForeground() &&
        app.connected &&
        app.proxyOnline &&
        app.selectedProxyId === scope.proxyId &&
        ctx.web.getState().authoritative?.scope === scope
      );
    };
    if (!current()) return;
    const store = ctx.sourceControl;
    store.getState().bind({ relay, scope, current });
    const session = () => store.getState().bySessionId[id];
    let lastRefresh = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      const available = session()?.defaultAvailable ?? session()?.status?.available;
      if (!current() || timer || available === false) return;
      timer = setTimeout(
        () => {
          timer = undefined;
          const stillAvailable = session()?.defaultAvailable ?? session()?.status?.available;
          if (!current() || stillAvailable === false) return;
          lastRefresh = Date.now();
          void store.getState().refresh(id);
        },
        Math.max(250, lastRefresh + 1200 - Date.now()),
      );
    }
    // Delay the initial probe past the StrictMode mount/cleanup cycle.
    queueMicrotask(() => {
      if (current() && !session()?.pending.status) void store.getState().refresh(id);
    });
    const unsubscribe = ctx.session.subscribe((next, previous) => {
      if (next.sessions === previous.sessions) return;
      const state = next.sessions.find((s) => s.sessionId === id)?.state;
      if (state !== "idle") return;
      const before = previous.sessions.find((s) => s.sessionId === id)?.state;
      if (before === "working" || before === "compacting") schedule();
    });
    function onVisibility() {
      if (document.visibilityState === "visible" && session()?.open) schedule();
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      unsubscribe();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      const state = store.getState();
      if (state.binding?.current === current) state.cancel(id);
    };
  }, [enabled, encrypted, id, proxyId, scope]);
  return encrypted;
}
