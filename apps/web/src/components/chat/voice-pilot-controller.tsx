import { useLayoutEffect, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { useAppStore } from "@/stores/app-store";
import { useSessionStore } from "@/stores/session-store";
import { VoicePilotContext } from "@/voice/voice-pilot-context";
import { createVoicePilotControls } from "@/voice/voice-pilot-session";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import { VoicePilotFloating } from "./voice-pilot-floating";
import { VoicePipProvider, useVoicePipOpen } from "./voice-pilot-pip";

// The keyed route outlet can be replaced without replacing the audio owner.
export function VoicePilotController({
  children,
  dispatchGraceMs = 0,
}: {
  children: ReactNode;
  dispatchGraceMs?: number;
}) {
  const [controls] = useState(() => createVoicePilotControls(dispatchGraceMs));
  useLayoutEffect(() => {
    // Stop synchronously on a binding change, before an outstanding dispatch can
    // reach a different machine (even one that happens to use the same ID).
    const unbind = useAppStore.subscribe((current, previous) => {
      if (current.selectedProxyId !== previous.selectedProxyId) controls.stop();
    });
    const unsubscribe = useSessionStore.subscribe((current, previous) => {
      const id = useVoicePilotStore.getState().activeSessionId;
      if (!id || current.sessions === previous.sessions) return;
      const session = current.sessions.find((item) => item.sessionId === id);
      if (!session || session.state === "terminated") controls.stop();
      else if (session.name !== previous.sessions.find((item) => item.sessionId === id)?.name)
        controls.updateTitle(session.name ?? "");
    });
    window.addEventListener("pagehide", controls.stop);
    return () => {
      window.removeEventListener("pagehide", controls.stop);
      unsubscribe();
      unbind();
      controls.stop();
    };
  }, [controls]);
  return (
    <VoicePilotContext.Provider value={controls}>
      <VoicePipProvider>
        {children}
        <FloatingRoute />
      </VoicePipProvider>
    </VoicePilotContext.Provider>
  );
}

function FloatingRoute() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const pipOpen = useVoicePipOpen();
  const id = useVoicePilotStore((s) => s.activeSessionId);
  const mode = useVoicePilotStore((s) => (id ? s.bySessionId[id]?.viewMode : null));
  const route = id ? "/chat/" + encodeURIComponent(id) : null;
  const atChat =
    pathname === route && (new URLSearchParams(search).get("mode") ?? "json") === "json";

  // Minimize once on leaving. Returning via the list must not cover the chat.
  useLayoutEffect(() => {
    if (id && !atChat) useVoicePilotStore.getState().patch(id, { viewMode: "minimized" });
  }, [atChat, id]);

  if (!id || !route || pipOpen || mode !== "minimized") return null;
  return (
    <VoicePilotFloating
      sessionId={id}
      onExpand={() => {
        if (!atChat) void navigate(route);
        useVoicePilotStore.getState().patch(id, { viewMode: "expanded" });
      }}
    />
  );
}
