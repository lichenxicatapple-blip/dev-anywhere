import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Check, ChevronUp, Mic, MicOff, VolumeX, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useShallow } from "zustand/react/shallow";
import { summarizeToolActivity } from "@dev-anywhere/shared";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { useChatStore, type ToolApprovalRequest } from "@/stores/chat-store";
import { pcmWaveformDisplayValue } from "@/voice/pcm-waveform";
import { useVoicePilotControls } from "@/voice/voice-pilot-context";
import { DEFAULT_VOICE_PILOT_STATE, useVoicePilotStore } from "@/voice/voice-pilot-store";
import { useAgentBusy } from "./voice-pilot-display";
import "./voice-driving.css";

const BAR_COUNT = 14;
const HOLD_MS = 600;

export function isPhoneDrivingVoice(deviceKind: string): boolean {
  if (deviceKind === "phone") return true;
  if (deviceKind !== "unknown" || typeof window === "undefined") return false;
  const shortSide = Math.min(window.innerWidth || Infinity, window.innerHeight || Infinity);
  return shortSide <= 500 && Boolean(window.matchMedia?.("(pointer: coarse)").matches);
}

function isSimpleApproval(approval: ToolApprovalRequest) {
  if (approval.cursorPrompt) return false;
  if (!approval.options?.length) return true;
  return (
    approval.options.some((o) => o.kind === "allow_once") &&
    approval.options.some((o) => o.kind === "reject_once")
  );
}

function approvalHeader(approval: ToolApprovalRequest) {
  const name = approval.toolName;
  if (/bash|exec|shell|command|run/i.test(name)) return "运行命令";
  if (/edit|write|patch|create/i.test(name)) return "修改文件";
  return "等待确认";
}

function FullBleedWaveBackground({ sessionId, paused }: { sessionId: string; paused: boolean }) {
  const barsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = barsRef.current;
    if (!container) return;
    const bars = Array.from(container.querySelectorAll<HTMLSpanElement>("[data-wave-bar]"));
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const scales = new Float32Array(bars.length);
    let raf = 0;
    let last = 0;
    let angle = 0;

    const restValue = (i: number) => {
      if (paused) return 0.08;
      const env = 0.28 + 0.62 * Math.sin(((i + 0.5) / bars.length) * Math.PI);
      return reduced?.matches ? env * 0.55 : env * 0.42;
    };

    const tick = (now: number) => {
      const pilot = useVoicePilotStore.getState().bySessionId[sessionId];
      if (!pilot || paused || pilot.phase === "paused" || pilot.phase === "error") return;
      const dt = Math.min(64, Math.max(0, now - last));
      last = now;
      angle += (dt * Math.PI * 2) / (pilot.phase === "speaking" ? 620 : 1100);
      const attack = 1 - Math.exp(-dt / 70);
      const release = 1 - Math.exp(-dt / 180);
      for (let i = 0; i < bars.length; i++) {
        const bin = pilot.waveform.at(i - bars.length);
        const peak = bin ? Math.max(Math.abs(bin.min), Math.abs(bin.max)) : 0;
        const strength = Math.max(pcmWaveformDisplayValue(peak), pilot.activityLevel * 0.55);
        const env = 0.34 + 0.66 * Math.sin(((i + 0.5) / bars.length) * Math.PI);
        const breath = 0.5 + 0.5 * Math.sin(angle - i * 0.72);
        const target = Math.min(1, env * (0.32 + 0.22 * breath + 0.64 * strength));
        const delta = target - scales[i];
        scales[i] += delta * (delta > 0 ? attack : release);
        bars[i].style.transform = `scaleY(${scales[i].toFixed(3)})`;
      }
      raf = window.requestAnimationFrame(tick);
    };

    const sync = () => {
      window.cancelAnimationFrame(raf);
      for (let i = 0; i < bars.length; i++) {
        const value = restValue(i);
        scales[i] = value;
        bars[i].style.transform = `scaleY(${value.toFixed(3)})`;
      }
      if (paused || reduced?.matches) return;
      last = window.performance.now();
      raf = window.requestAnimationFrame(tick);
    };
    sync();
    reduced?.addEventListener?.("change", sync);
    return () => {
      window.cancelAnimationFrame(raf);
      reduced?.removeEventListener?.("change", sync);
    };
  }, [paused, sessionId]);

  return (
    <div ref={barsRef} className="dev-driving-wave-bg" aria-hidden="true">
      {Array.from({ length: BAR_COUNT }, (_, i) => (
        <span key={i} data-wave-bar="" className="dev-driving-wave-bar" />
      ))}
    </div>
  );
}

export function VoiceDrivingSheet({ sessionId }: { sessionId: string }) {
  const controls = useVoicePilotControls();
  const [holdingEnd, setHoldingEnd] = useState(false);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const dragLayerRef = useRef<HTMLDivElement>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdOriginRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const dragRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velocity: number;
    locked: boolean;
  } | null>(null);
  const suppressGrabClickRef = useRef(false);

  const { phase, error, draftText, hasPendingDispatch, silentHold, canSend } = useVoicePilotStore(
    useShallow((s) => {
      const pilot = s.bySessionId[sessionId] ?? DEFAULT_VOICE_PILOT_STATE;
      return {
        phase: pilot.phase,
        error: pilot.error,
        draftText: pilot.pendingDispatch?.text || pilot.userTranscript || "",
        hasPendingDispatch: Boolean(pilot.pendingDispatch),
        silentHold: pilot.silentHold,
        canSend: pilot.phase === "listening" || pilot.phase === "speaking",
      };
    }),
  );

  const pendingApproval = useChatStore((s) =>
    s.bySessionId[sessionId]?.pendingApprovals.find(
      (item) => item.status === "pending" && !item.submitted,
    ),
  );

  const agentBusy = useAgentBusy(sessionId);
  const paused = phase === "paused";
  const speaking = phase === "speaking";
  const isError = phase === "error";
  const thinking = agentBusy && !speaking && !paused && !isError;
  const micError = isError && /麦克风|权限|设备/.test(error ?? "");
  const showApproval = Boolean(pendingApproval);
  const showDraft = !showApproval && !isError && Boolean(draftText.trim());
  const showDraftActions = showDraft && (hasPendingDispatch || silentHold);

  const clearHold = () => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    holdOriginRef.current = null;
    setHoldingEnd(false);
  };

  useEffect(() => {
    return () => {
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    };
  }, []);

  const peekChat = () => {
    clearHold();
    useVoicePilotStore.getState().patch(sessionId, { surface: "chat" });
  };

  const handleApprovalDecision = (approval: ToolApprovalRequest, allow: boolean) => {
    if (submittingId === approval.requestId) return;
    setSubmittingId(approval.requestId);
    const kind = allow ? "allow_once" : "reject_once";
    const option = approval.options?.find((item) => item.kind === kind);
    const payload = {
      toolId: approval.requestId,
      ...(option ? { optionId: option.optionId } : {}),
    };
    const sent = relayClientRef?.sendControl(
      allow
        ? { type: "tool_approve", sessionId, payload: { ...payload, whitelistTool: false } }
        : { type: "tool_deny", sessionId, payload },
    );
    if (sent) {
      useChatStore.getState().markApprovalSubmitted(sessionId, approval.requestId);
    } else {
      setSubmittingId(null);
    }
  };

  const resetDragVisual = (animate: boolean) => {
    const layer = dragLayerRef.current;
    if (!layer) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    layer.style.transition =
      animate && !reduced ? "transform 220ms cubic-bezier(0.23, 1, 0.32, 1)" : "none";
    layer.style.transform = "";
  };

  const onSwipeDownStart = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    if ((event.target as Element).closest("button:not([data-swipe-handle])")) return;
    suppressGrabClickRef.current = false;
    dragRef.current = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastY: 0,
      lastTime: event.timeStamp,
      velocity: 0,
      locked: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onSwipeDownMove = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.locked) {
      if (Math.hypot(dx, dy) < 10) return;
      if (dy > 0 && dy >= Math.abs(dx) * 1.5) {
        drag.locked = true;
      } else {
        dragRef.current = null;
        return;
      }
    }
    const clampedY = Math.max(0, dy);
    const dt = event.timeStamp - drag.lastTime;
    if (dt > 0) {
      drag.velocity = (clampedY - drag.lastY) / dt;
      drag.lastY = clampedY;
      drag.lastTime = event.timeStamp;
    }
    if (dragLayerRef.current) {
      dragLayerRef.current.style.transition = "none";
      dragLayerRef.current.style.transform = `translate3d(0, ${clampedY}px, 0)`;
    }
  };

  const onSwipeDownEnd = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.locked) return;
    suppressGrabClickRef.current = true;
    const canceled = event.type !== "pointerup";
    const span = dragLayerRef.current?.clientHeight || window.innerHeight || 800;
    const dy = event.clientY - drag.startY;
    const velocity = event.timeStamp - drag.lastTime < 100 ? drag.velocity : 0;
    if (!canceled && (dy > Math.max(90, span * 0.22) || (dy > 40 && velocity > 0.55))) {
      resetDragVisual(false);
      peekChat();
    } else {
      resetDragVisual(true);
    }
  };

  const onEndPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    clearHold();
    holdOriginRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    setHoldingEnd(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      holdOriginRef.current = null;
      setHoldingEnd(false);
      controls?.stop();
    }, HOLD_MS);
  };

  const onEndPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const origin = holdOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 20) clearHold();
  };

  const onEndPointerRelease = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (holdOriginRef.current?.pointerId === event.pointerId) clearHold();
  };

  const statusText = isError
    ? "连接中断"
    : paused
      ? "已静音"
      : speaking
        ? "正在播报"
        : phase === "connecting"
          ? "连接中"
          : thinking
            ? "正在思考"
            : "正在聆听";

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && peekChat()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          aria-label="实时语音"
          aria-describedby={undefined}
          data-slot="voice-driving-sheet"
          className="dev-driving-portal"
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            peekChat();
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <DialogPrimitive.Title className="sr-only">Voice Pilot</DialogPrimitive.Title>
          <div
            className="dev-driving-stage"
            data-phase={phase}
            data-thinking={thinking ? "true" : undefined}
            data-approval={showApproval ? "true" : undefined}
          >
            <FullBleedWaveBackground sessionId={sessionId} paused={paused || isError} />
            <div ref={dragLayerRef} className="dev-driving-drag-layer">
              <div
                className="dev-driving-handle-zone"
                onPointerDown={onSwipeDownStart}
                onPointerMove={onSwipeDownMove}
                onPointerUp={onSwipeDownEnd}
                onPointerCancel={onSwipeDownEnd}
                onLostPointerCapture={onSwipeDownEnd}
              >
                <button
                  type="button"
                  data-swipe-handle=""
                  data-slot="voice-driving-peek-chat"
                  aria-label="查看聊天记录"
                  className="dev-driving-grab-btn"
                  onClick={() => {
                    if (suppressGrabClickRef.current) {
                      suppressGrabClickRef.current = false;
                      return;
                    }
                    peekChat();
                  }}
                >
                  <span className="dev-driving-grab-bar" />
                </button>
              </div>

              <div className="dev-driving-body">
                <div
                  className="dev-driving-center"
                  onPointerDown={onSwipeDownStart}
                  onPointerMove={onSwipeDownMove}
                  onPointerUp={onSwipeDownEnd}
                  onPointerCancel={onSwipeDownEnd}
                  onLostPointerCapture={onSwipeDownEnd}
                  onClick={() => {
                    if (suppressGrabClickRef.current) {
                      suppressGrabClickRef.current = false;
                      return;
                    }
                    if (speaking && !showApproval && !showDraft && !isError) {
                      controls?.stopSpeaking();
                    }
                  }}
                >
                  {showApproval && pendingApproval ? (
                    <div className="dev-driving-card" data-slot="voice-driving-approval">
                      <div className="dev-driving-card-title">
                        {approvalHeader(pendingApproval)}
                      </div>
                      {isSimpleApproval(pendingApproval) ? (
                        <>
                          <div className="dev-driving-card-summary">
                            {summarizeToolActivity(pendingApproval.toolName, pendingApproval.input)}
                          </div>
                          <div className="dev-driving-card-actions">
                            <button
                              type="button"
                              className="dev-driving-action-btn deny"
                              disabled={submittingId === pendingApproval.requestId}
                              onClick={() => handleApprovalDecision(pendingApproval, false)}
                            >
                              <X className="size-6" aria-hidden="true" />
                              拒绝
                            </button>
                            <button
                              type="button"
                              className="dev-driving-action-btn allow"
                              disabled={submittingId === pendingApproval.requestId}
                              onClick={() => handleApprovalDecision(pendingApproval, true)}
                            >
                              <Check className="size-6" aria-hidden="true" />
                              允许一次
                            </button>
                          </div>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="dev-driving-action-btn single"
                          onClick={peekChat}
                        >
                          回聊天处理
                        </button>
                      )}
                    </div>
                  ) : isError ? (
                    <div className="dev-driving-card" data-slot="voice-driving-error">
                      <div className="dev-driving-card-title">{error || "连接中断"}</div>
                      <button
                        type="button"
                        className="dev-driving-action-btn single"
                        onClick={controls?.togglePause}
                      >
                        {micError ? "恢复麦克风" : "重新连接"}
                      </button>
                    </div>
                  ) : showDraft ? (
                    <div className="dev-driving-caption-wrap" data-slot="voice-driving-draft">
                      <p className="dev-driving-caption">{draftText}</p>
                      {showDraftActions && (
                        <div className="dev-driving-caption-actions">
                          <button
                            type="button"
                            className="dev-driving-pill-action"
                            onClick={controls?.discardDraft}
                          >
                            <X className="size-4" aria-hidden="true" />
                            丢弃
                          </button>
                          <button
                            type="button"
                            className="dev-driving-pill-action send"
                            disabled={!canSend}
                            onClick={
                              hasPendingDispatch
                                ? controls?.flushPendingDispatchNow
                                : controls?.flushHeldTranscriptNow
                            }
                          >
                            <ArrowUp className="size-4" aria-hidden="true" />
                            发送
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      <div className="dev-driving-status" role="status">
                        {thinking ? (
                          <span className="dev-thinking-shimmer">{statusText}</span>
                        ) : (
                          statusText
                        )}
                      </div>
                      {speaking && (
                        <button
                          type="button"
                          data-slot="voice-driving-interrupt"
                          className="dev-driving-interrupt"
                          onClick={(event) => {
                            event.stopPropagation();
                            controls?.stopSpeaking();
                          }}
                        >
                          <VolumeX className="size-5" aria-hidden="true" />
                          <span>点击打断</span>
                        </button>
                      )}
                    </>
                  )}
                </div>

                <footer className="dev-driving-dock">
                  <div className="dev-driving-circle-wrap">
                    <button
                      type="button"
                      data-slot="voice-pilot-primary-toggle"
                      aria-label={paused ? "取消静音" : "静音"}
                      aria-pressed={paused}
                      className={`dev-driving-circle ${paused ? "active" : "neutral"}`}
                      onClick={controls?.togglePause}
                    >
                      {paused ? (
                        <MicOff className="size-8" aria-hidden="true" />
                      ) : (
                        <Mic className="size-8" aria-hidden="true" />
                      )}
                    </button>
                    <span className={`dev-driving-circle-label ${paused ? "active" : ""}`}>
                      {paused ? "取消静音" : "静音"}
                    </span>
                  </div>
                  <div className="dev-driving-circle-wrap">
                    <button
                      type="button"
                      data-slot="voice-pilot-stop"
                      aria-label="长按结束语音"
                      data-holding={holdingEnd ? "true" : undefined}
                      className="dev-driving-circle end"
                      onPointerDown={onEndPointerDown}
                      onPointerMove={onEndPointerMove}
                      onPointerUp={onEndPointerRelease}
                      onPointerCancel={onEndPointerRelease}
                      onLostPointerCapture={onEndPointerRelease}
                      onContextMenu={(event) => event.preventDefault()}
                      onClick={(event) => {
                        if (event.detail === 0) controls?.stop();
                      }}
                    >
                      <svg className="dev-driving-hold-ring" viewBox="0 0 96 96" aria-hidden="true">
                        <circle cx="48" cy="48" r="46" />
                      </svg>
                      <X className="size-8" aria-hidden="true" />
                    </button>
                    <span className="dev-driving-circle-label">结束</span>
                  </div>
                </footer>
              </div>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export function VoiceDrivingReturnHandle({ sessionId }: { sessionId: string }) {
  const startRef = useRef<{ id: number; y: number; x: number } | null>(null);
  const openDriving = () => {
    useVoicePilotStore.getState().patch(sessionId, { surface: "driving" });
  };
  return (
    <button
      type="button"
      data-slot="voice-driving-return"
      className="dev-driving-return-handle"
      onClick={openDriving}
      onPointerDown={(event) => {
        if (event.button !== 0 || event.isPrimary === false) return;
        startRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
      }}
      onPointerUp={(event) => {
        const start = startRef.current;
        startRef.current = null;
        if (!start || start.id !== event.pointerId) return;
        const dy = start.y - event.clientY;
        const dx = Math.abs(event.clientX - start.x);
        if (dy > 32 && dy >= dx * 1.3) openDriving();
      }}
      onPointerCancel={() => {
        startRef.current = null;
      }}
    >
      <ChevronUp className="size-4" aria-hidden="true" />
      <span>返回驾驶模式</span>
    </button>
  );
}
