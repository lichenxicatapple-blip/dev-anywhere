import { useLayoutEffect, useRef } from "react";
import { ArrowUp, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useVoicePilotControls } from "@/voice/voice-pilot-context";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";

function followTranscript(box: HTMLDivElement) {
  box.scrollTop = box.scrollHeight;
  box.toggleAttribute("data-overflow", box.scrollHeight > box.clientHeight);
}

export function VoicePilotDraft({
  sessionId,
  active = true,
  compact = false,
}: {
  sessionId: string;
  active?: boolean;
  compact?: boolean;
}) {
  const controls = useVoicePilotControls();
  const { text, final, pending, canSend } = useVoicePilotStore(
    useShallow((s) => {
      const pilot = s.bySessionId[sessionId];
      return {
        text: pilot?.pendingDispatch?.text || pilot?.userTranscript || "",
        final: pilot?.userTranscriptFinal || Boolean(pilot?.pendingDispatch),
        pending: Boolean(pilot?.pendingDispatch),
        canSend: pilot?.phase === "listening" || pilot?.phase === "speaking",
      };
    }),
  );
  const visible = active && Boolean(text.trim());
  const scroll = useRef<HTMLDivElement>(null);
  const transcript = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!visible || !box || !transcript.current) return;
    // Freeze the outgoing line during the upward dissolve, even after the store clears it.
    transcript.current.textContent = text;
    followTranscript(box);
  }, [visible, text, final]);
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!visible || !box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => followTranscript(box));
    observer.observe(box);
    return () => observer.disconnect();
  }, [visible]);

  // Keep the main dock mounted through its exit animation. PiP needs no empty row.
  if (compact && !visible) return null;
  return (
    <div
      className={compact ? "dev-voice-pip-draft" : "dev-voice-draft"}
      data-slot={active && pending ? "voice-pilot-pending" : undefined}
    >
      <div
        ref={scroll}
        className="dev-voice-transcript"
        data-slot={active ? "voice-pilot-user-transcript" : undefined}
      >
        <span ref={transcript} />
        {active && !final && <span className="dev-voice-caret" aria-hidden="true" />}
      </div>
      <div className="dev-voice-draft-actions">
        <button
          type="button"
          className="dev-voice-discard"
          data-slot={active ? "voice-pilot-discard-draft" : undefined}
          disabled={!active || !visible}
          onClick={controls?.discardDraft}
        >
          <X size={14} aria-hidden="true" />
          取消
        </button>
        <button
          type="button"
          className="dev-voice-send"
          data-slot={
            active
              ? compact && pending
                ? "voice-pilot-flush-now"
                : "voice-pilot-send-held"
              : undefined
          }
          disabled={!active || !canSend || !visible}
          onClick={pending ? controls?.flushPendingDispatchNow : controls?.flushHeldTranscriptNow}
        >
          <ArrowUp size={14} aria-hidden="true" />
          发送
        </button>
      </div>
    </div>
  );
}
