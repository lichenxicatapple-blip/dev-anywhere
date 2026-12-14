import { useId, useLayoutEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { ChevronDown, ChevronUp, Minimize2, PhoneOff } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "@/stores/chat-store";
import { useVoicePilotControls } from "@/voice/voice-pilot-context";
import { useVoicePilotStore, type VoicePilotPhase } from "@/voice/voice-pilot-store";
import { useVoiceDockHeight } from "./use-voice-dock-height";
import { VoiceWaveform, useAgentBusy, useVoiceDisplay } from "./voice-pilot-display";
import { VoicePilotDraft } from "./voice-pilot-draft";
import { useVoicePip } from "./voice-pilot-pip";

const modes = ["draft", "pad", "pill"] as const;

function useDockMode(sessionId: string, phase: VoicePilotPhase, awaiting: boolean) {
  const speaking = phase === "speaking";
  const busy = useAgentBusy(sessionId);
  const hasDraft = useVoicePilotStore((s) => {
    const pilot = s.bySessionId[sessionId];
    return Boolean(pilot?.userTranscript.trim() || pilot?.pendingDispatch);
  });
  const { submitted, hasAnswer, streaming } = useChatStore(
    useShallow((s) => {
      const chat = s.bySessionId[sessionId];
      const submitted = chat?.followLatestRequest ?? 0;
      // Activity rows and queued user inputs do not start a new assistant turn.
      const messages = chat?.messages ?? [];
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role === "user" && !message.deliveryStatus) break;
        if (message.role === "assistant" && message.text.trim()) {
          return { submitted, hasAnswer: true, streaming: message.isPartial ? message.id : null };
        }
      }
      return { submitted, hasAnswer: false, streaming: null };
    }),
  );
  const compact = useVoicePilotStore((s) => s.bySessionId[sessionId]?.compact);
  const waiting = busy && !speaking && !awaiting && !hasAnswer;
  const previous = useRef({
    waiting: false,
    speaking: false,
    streaming: null as string | null,
    submitted,
  });

  // React to transitions only. A manual expansion survives subsequent tokens
  // and the end of playback can reveal the waiting pad.
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { waiting, speaking, streaming, submitted };
    const { setCompact } = useVoicePilotStore.getState();
    if (awaiting || (speaking && !last.speaking) || (streaming && streaming !== last.streaming)) {
      setCompact(sessionId, true);
    } else if (
      (waiting && !last.waiting) ||
      (submitted !== last.submitted && !speaking && !streaming)
    ) {
      setCompact(sessionId, false);
    }
  }, [sessionId, waiting, speaking, streaming, submitted, awaiting]);

  // A pending native approval must stay reachable even during a voice failure.
  if (awaiting) return "pill";
  if (phase === "error") return "pad";
  if (hasDraft) return "draft";
  return compact ? "pill" : "pad";
}

export function VoicePilotStage({ sessionId }: { sessionId: string }) {
  const controls = useVoicePilotControls();
  const pip = useVoicePip();
  const navigate = useNavigate();
  const { phase, phaseLabel, paused, retry, error, awaiting, toggle, ToggleIcon } =
    useVoiceDisplay(sessionId);
  const hasTodos = useChatStore((s) => Boolean(s.bySessionId[sessionId]?.cursorTodos.length));
  const trayOpen = awaiting || hasTodos;
  const dockMode = useDockMode(sessionId, phase, trayOpen);
  const statusId = useId();
  const { vessel, content } = useVoiceDockHeight();

  function minimize() {
    pip?.requestFloat();
    useVoicePilotStore.getState().patch(sessionId, { viewMode: "minimized" });
    void navigate("/sessions");
  }

  return (
    <div className="dev-voice-rail">
      <section
        ref={vessel}
        aria-label="实时语音"
        data-slot="voice-pilot-stage"
        data-phase={phase}
        data-dock-mode={dockMode}
        className="dev-voice-surface dev-voice-dock"
      >
        <p id={statusId} role="status" className="sr-only">
          {phaseLabel}
          {retry && error && " " + error}
        </p>
        <div ref={content} className="dev-voice-content">
          {modes.map((mode) => {
            const active = mode === dockMode;
            const pad = mode === "pad";
            const Chevron = pad ? ChevronDown : ChevronUp;
            return (
              <div
                key={mode}
                data-view={mode}
                inert={!active}
                aria-hidden={!active}
                className="dev-voice-view"
              >
                {mode === "draft" && <VoicePilotDraft sessionId={sessionId} active={active} />}
                <button
                  type="button"
                  data-slot={active ? "voice-pilot-primary-toggle" : undefined}
                  aria-label={toggle}
                  aria-describedby={statusId}
                  aria-pressed={retry ? undefined : paused}
                  className="dev-voice-toggle"
                  onClick={controls?.togglePause}
                >
                  {(!retry || pad) && (
                    <VoiceWaveform sessionId={sessionId} compact={!pad} active={active} />
                  )}
                  <span>
                    {(pad || retry) && (
                      <ToggleIcon size={16} strokeWidth={2.2} aria-hidden="true" />
                    )}
                    {phaseLabel}
                  </span>
                  {retry && active && (
                    <span className="dev-voice-error" title={error ?? undefined}>
                      {error}
                    </span>
                  )}
                </button>
                {(mode === "pill" || (pad && !retry)) && (
                  <button
                    type="button"
                    className="dev-voice-resize"
                    aria-label={pad ? "收起语音面板" : "展开语音面板"}
                    disabled={trayOpen}
                    onClick={() => useVoicePilotStore.getState().setCompact(sessionId, pad)}
                  >
                    <Chevron size={20} aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  className="dev-voice-float"
                  data-slot={active ? "voice-pilot-minimize" : undefined}
                  aria-label="浮窗"
                  onClick={minimize}
                >
                  <Minimize2 size={pad ? 16 : 18} aria-hidden="true" />
                  {pad && "浮窗"}
                </button>
                <button
                  type="button"
                  className="dev-voice-end"
                  data-slot={active ? "voice-pilot-stop" : undefined}
                  aria-label="结束语音"
                  onClick={controls?.stop}
                >
                  <PhoneOff size={pad ? 16 : 18} aria-hidden="true" />
                  {pad && "结束语音"}
                </button>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
