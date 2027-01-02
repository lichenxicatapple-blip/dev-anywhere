import { Mic, MicOff, RotateCcw } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { pcmWaveformDisplayValue } from "@/voice/pcm-waveform";
import { isVoicePilotAgentBusy } from "@/voice/voice-pilot-agent-state";
import { DEFAULT_VOICE_PILOT_STATE, useVoicePilotStore } from "@/voice/voice-pilot-store";
import "./voice-pilot.css";

const phaseLabels = {
  idle: "实时语音",
  connecting: "连接中",
  listening: "正在聆听",
  speaking: "正在播报",
  paused: "已静音",
  error: "连接中断",
};

export function VoiceWaveform({
  sessionId,
  compact = false,
  active = true,
}: {
  sessionId: string;
  compact?: boolean;
  active?: boolean;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const running = useVoicePilotStore((s) => {
    const phase = s.bySessionId[sessionId]?.phase;
    return active && (phase === "connecting" || phase === "listening" || phase === "speaking");
  });
  const count = compact ? 8 : 21;
  const mid = compact ? 12 : 18;
  useLayoutEffect(() => {
    const node = svg.current;
    if (!node) return;
    // Use the visible document's clock even when the main tab is behind its PiP window.
    const view = node.ownerDocument.defaultView ?? window;
    const lines = Array.from(node.querySelectorAll("line"));
    const reduced = view.matchMedia?.("(prefers-reduced-motion: reduce)");
    const scales = new Float32Array(lines.length);
    let frame = 0;
    let previous = 0;
    let angle = 0;
    const tick = (now: number) => {
      const pilot = useVoicePilotStore.getState().bySessionId[sessionId];
      if (!pilot) return;
      const dt = Math.min(64, Math.max(0, now - previous));
      previous = now;
      angle += (dt * Math.PI * 2) / (pilot.phase === "speaking" ? 520 : 850);
      const attack = 1 - Math.exp(-dt / 60);
      const release = 1 - Math.exp(-dt / 140);
      for (let i = 0; i < lines.length; i++) {
        const bin = pilot.waveform.at(i - lines.length);
        const peak = bin ? Math.max(Math.abs(bin.min), Math.abs(bin.max)) : 0;
        const strength = Math.max(pcmWaveformDisplayValue(peak), pilot.activityLevel * 0.45);
        const breath = 0.5 + 0.5 * Math.sin(angle - i * 0.85);
        const target = 0.22 + 0.26 * breath + (0.38 + 0.14 * breath) * strength;
        const delta = target - scales[i];
        scales[i] += delta * (delta > 0 ? attack : release);
        lines[i].style.transform = "scaleY(" + scales[i].toFixed(3) + ")";
      }
      frame = view.requestAnimationFrame(tick);
    };
    const sync = () => {
      view.cancelAnimationFrame(frame);
      const rest = running ? 0.55 : 0.18;
      scales.fill(rest);
      for (const line of lines) line.style.transform = "scaleY(" + rest + ")";
      if (!running || reduced?.matches) return;
      previous = view.performance.now();
      frame = view.requestAnimationFrame(tick);
    };
    sync();
    if (running) reduced?.addEventListener?.("change", sync);
    return () => {
      view.cancelAnimationFrame(frame);
      reduced?.removeEventListener?.("change", sync);
    };
  }, [count, running, sessionId]);

  return (
    <svg
      ref={svg}
      data-slot={active ? "voice-pilot-waveform" : undefined}
      viewBox={`0 0 ${count * 5} ${mid * 2}`}
      width={count * 5}
      height={mid * 2}
      aria-hidden="true"
      className="dev-voice-wave"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
    >
      {Array.from({ length: count }, (_, i) => {
        const envelope = Math.sin((Math.PI * (i + 0.5)) / count);
        const height = 2 + (mid - 4) * envelope;
        const x = i * 5 + 2.5;
        return <line key={i} x1={x} x2={x} y1={mid - height} y2={mid + height} />;
      })}
    </svg>
  );
}

export function useAgentBusy(sessionId: string) {
  return useSessionStore((s) =>
    isVoicePilotAgentBusy({
      sessionState: s.sessions.find((item) => item.sessionId === sessionId)?.state,
      agentPhase: s.agentStatusBySessionId[sessionId]?.phase,
      ptyState: s.ptyStateBySessionId[sessionId]?.state,
    }),
  );
}

function useAwaitingApproval(sessionId: string) {
  return useChatStore((s) =>
    Boolean(s.bySessionId[sessionId]?.pendingApprovals.some((item) => item.status === "pending")),
  );
}

export function VoiceAgentStatus({ sessionId }: { sessionId: string }) {
  const agentBusy = useAgentBusy(sessionId);
  const awaiting = useAwaitingApproval(sessionId);
  return (
    <span
      data-slot="voice-pilot-agent-state"
      role="status"
      className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap text-xs"
    >
      <span
        className={cn(
          "size-2 rounded-full",
          awaiting
            ? "bg-[var(--color-status-warning)]"
            : agentBusy
              ? "bg-[var(--color-status-working)] animate-pulse motion-reduce:animate-none"
              : "bg-[var(--color-status-success)]",
        )}
      />
      {awaiting ? "等待确认" : agentBusy ? "Agent 执行中" : "Agent 空闲"}
    </span>
  );
}

export function useVoiceDisplay(sessionId: string) {
  const { phase, error } = useVoicePilotStore(
    useShallow((s) => {
      const { phase, error } = s.bySessionId[sessionId] ?? DEFAULT_VOICE_PILOT_STATE;
      return { phase, error };
    }),
  );
  const awaiting = useAwaitingApproval(sessionId);
  const paused = phase === "paused";
  const retry = phase === "error";
  const phaseLabel =
    retry && /麦克风|权限|配置|安全连接|安全上下文|HTTPS/i.test(error ?? "")
      ? "未能开启"
      : phaseLabels[phase];
  return {
    phase,
    phaseLabel,
    paused,
    retry,
    error,
    awaiting,
    toggle: retry ? "重试" : paused ? "取消静音" : "静音",
    ToggleIcon: retry ? RotateCcw : paused ? MicOff : Mic,
    caption: retry ? error || phaseLabel : awaiting ? "等待确认" : phaseLabel,
  };
}

export function useVoiceTitle(sessionId: string) {
  return useSessionStore(
    (s) => s.sessions.find((item) => item.sessionId === sessionId)?.name || sessionId.slice(0, 8),
  );
}
