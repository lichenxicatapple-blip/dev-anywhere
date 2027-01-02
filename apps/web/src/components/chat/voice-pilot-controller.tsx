import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useMatch, useNavigate } from "react-router";
import { useAppStore } from "@/stores/app-store";
import { chatRoute } from "@/lib/chat-route";
import { sessionPreferenceKey, useSessionStore } from "@/stores/session-store";
import {
  supportsVoiceAutoStart,
  VoicePilotContext,
  type VoicePilotControls,
} from "@/voice/voice-pilot-context";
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
  const attempted = useRef<string | null>(null);
  const [controls] = useState<VoicePilotControls>(() => {
    const voice = createVoicePilotControls(dispatchGraceMs);
    return {
      ...voice,
      start(id: string) {
        attempted.current = sessionPreferenceKey(useAppStore.getState().selectedProxyId, id);
        voice.start(id);
      },
      startOnEntry(id, source) {
        const app = useAppStore.getState();
        const key = sessionPreferenceKey(app.selectedProxyId, id);
        const state = useSessionStore.getState();
        if (!key || !state.voiceAutoStartBySessionKey[key]) return;
        if (source !== "menu" && attempted.current === key) return;
        const target = state.sessions.find((s) => s.sessionId === id);
        if (!supportsVoiceAutoStart(target) || target?.state === "error") return;
        if (!app.connected || !app.proxyOnline || app.proxySwitchTarget || document.hidden) return;

        // A restored URL can report an existing owner, but must wait for a
        // user gesture to acquire audio.
        const owner = useVoicePilotStore.getState().activeSessionId;
        if (source === "route" && !owner) return;
        // Claim the visit even when another session owns the microphone. Stopping
        // that session later must never open this one without a fresh entry.
        attempted.current = key;
        if (owner !== id) voice.start(id);
      },
    };
  });
  const match = useMatch("/chat/:id");
  const { search } = useLocation();
  const proxyId = useAppStore((state) => state.selectedProxyId);
  const params = new URLSearchParams(search);
  const target = params.get("proxy");
  const chatId =
    (!target || target === proxyId) && (params.get("mode") ?? "json") === "json"
      ? (match?.params.id ?? null)
      : null;
  const chatKey = chatId && sessionPreferenceKey(proxyId, chatId);
  const previousChat = useRef<string | null>(null);
  useLayoutEffect(() => {
    // Row activation can synchronously start capture before navigation commits.
    // Only minimize a pilot whose own chat was actually left.
    const store = useVoicePilotStore.getState();
    const previous = previousChat.current;
    if (previous && previous !== chatId && store.activeSessionId === previous)
      store.patch(previous, { viewMode: "minimized" });
    previousChat.current = chatId;
    if (attempted.current !== chatKey) {
      attempted.current = null;
      if (chatId && store.activeSessionId) controls.startOnEntry(chatId, "route");
    }
  }, [chatId, chatKey, controls]);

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
        <FloatingRoute chatId={chatId} />
      </VoicePipProvider>
    </VoicePilotContext.Provider>
  );
}

function FloatingRoute({ chatId }: { chatId: string | null }) {
  const navigate = useNavigate();
  const pipOpen = useVoicePipOpen();
  const id = useVoicePilotStore((s) => s.activeSessionId);
  const mode = useVoicePilotStore((s) => (id ? s.bySessionId[id]?.viewMode : null));
  const proxyId = useAppStore((state) => state.selectedProxyId);
  const route = id ? chatRoute(id, "json", proxyId) : null;
  const atChat = id === chatId;
  if (!id || !route || pipOpen || mode !== "minimized") return null;
  return (
    <VoicePilotFloating
      sessionId={id}
      onExpand={() => {
        if (!atChat) void navigate(route);
        useVoicePilotStore.getState().patch(id, { viewMode: "expanded", surface: "driving" });
      }}
    />
  );
}
