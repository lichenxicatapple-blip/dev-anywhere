import { useCallback, useEffect, useRef, useState } from "react";
import {
  encodePcm16ToMuLaw,
  voicePilotMessageId,
  MESSAGE_ENVELOPE_VERSION,
} from "@dev-anywhere/shared";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { toVoiceWsUrl } from "@/voice/voice-ws-url";
import { useScreenWakeLockScope } from "@/hooks/use-screen-wake-lock";
import {
  EMPTY_SLICE,
  useChatStore,
  type ChatMessage,
  type ToolApprovalRequest,
} from "@/stores/chat-store";
import { useAppStore } from "@/stores/app-store";
import { useSessionStore } from "@/stores/session-store";
import {
  voiceAudioSession,
  type VoiceAudioSessionLease,
  type VoiceAudioSessionMode,
} from "@/voice/browser-audio-session";
import { int16PcmEnvelope } from "@/voice/pcm-waveform";
import { PcmStreamPlayer, type PcmStreamPlayerEvent } from "@/voice/pcm-stream-player";
import {
  createSpeechCapture,
  resolveVoiceSpeechSource,
  type VoiceSpeechCapture,
} from "@/voice/speech-capture";
import { SpeakerLock } from "@/voice/speaker-lock";
import { SpeechInputPipeline } from "@/voice/speech-input-pipeline";
import {
  VoiceAsrTransport,
  type VoiceAsrAttemptCompletionReason,
} from "@/voice/voice-asr-transport";
import { voicePlaybackContext } from "@/voice/voice-playback-context";
import { speakOnDevice } from "@/voice/local-speech";
import { prepareSpeechText, speakableReply } from "@/voice/speech-text";
import { describeToolApprovalForSpeech } from "@/voice/tool-approval-speech";
import { useVoiceKeywords } from "@/voice/use-voice-keywords";
import type { VoiceKeyword } from "@/voice/voice-keywords";
import { routeVoiceText, voiceModeCommand, type VoiceCommand } from "@/voice/voice-command-router";
import { isVoicePilotAgentBusy } from "@/voice/voice-pilot-agent-state";
import { createVoicePilotEarcon, type VoicePilotEarcon } from "@/voice/voice-pilot-earcon";
import {
  createVoicePilotSessionMachine,
  type VoicePilotEffect,
  type VoicePilotEvent,
  type VoicePilotSessionMachine,
} from "@/voice/voice-pilot-session-machine";
import { VoiceTurnBuffer } from "@/voice/voice-turn-buffer";
import {
  recordVoicePilotDiagnostic,
  type VoicePilotDiagnosticInput,
  type VoicePilotDiagnosticScope,
} from "@/voice/voice-pilot-diagnostics";
import {
  DEFAULT_VOICE_PILOT_STATE,
  useVoicePilotStore,
  type VoicePilotState,
} from "@/voice/voice-pilot-store";
import { voicePilotWakeLockScopeKey } from "@/voice/voice-pilot-wake-lock";

const ASR_SAMPLE_RATE = 16000;
const TTS_SAMPLE_RATE = 24000;
const VOICE_TURN_IDLE_MS = 3000;
const SYSTEM_AUDIO_CAPTURE_GUARD_MS = 180;
const WAVEFORM_BINS_PER_PCM_CHUNK = 8;
// Keep enough audio to cover local VAD confirmation and provider startup.
const SPEECH_PRE_ROLL_MS = 1200;
const MU_LAW_BYTES_PER_SECOND = ASR_SAMPLE_RATE;
const VOICE_CLOSE_NOTICE =
  "Voice Pilot 已经关闭。请恢复正常的文字交流，不再沿用之前的语音回复要求。这条通知只需简短确认。";
const APPROVAL_DECISION_HINT = "当前正在等待审批，请说允许、始终允许或拒绝。";
const DYNAMIC_APPROVAL_DECISION_HINT = "当前审批包含多个选项，请在页面审批卡中选择。";
const QUESTION_DECISION_HINT = "当前有问题需要回答，请在页面卡片中作答。";

declare global {
  interface Window {
    __devAnywhereVoicePilotTurnIdleMs?: number;
  }
}

interface TtsClientStats {
  retried: boolean;
  requestId: string;
  requestedAt: number;
  startedAt: number | null;
  firstPcmAt: number | null;
  pcmBytes: number;
  pcmChunks: number;
}

type VoiceTraceOptions = Omit<VoicePilotDiagnosticInput, "sessionId" | "scope" | "event">;

function toVoiceTraceDetails(
  details: Record<string, unknown>,
): NonNullable<VoiceTraceOptions["details"]> {
  const normalized: NonNullable<VoiceTraceOptions["details"]> = {};
  for (const [key, value] of Object.entries(details)) {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      normalized[key] = value;
    }
  }
  return normalized;
}

type SpeechQueueItem =
  | {
      kind: "assistant";
      replay: string;
      key: string;
      text: string;
      messageId: string;
    }
  | {
      kind: "approval";
      key: string;
      text: string;
      messageId: string;
      requestId: string;
    };

type VoiceSocketMessage =
  | { type: "ready"; attemptId?: string }
  | { type: "partial"; attemptId?: string; text: string }
  | { type: "final"; attemptId?: string; text: string }
  | { type: "started"; requestId?: string | null }
  | { type: "finished"; requestId?: string | null }
  | { type: "closed"; attemptId?: string; code?: number; reason?: string }
  | {
      type: "error";
      attemptId?: string;
      error?: string;
      errorCode?: string;
      requestId?: string | null;
    };

function browserAudioSessionType(): string | null {
  return (
    (
      navigator as Navigator & {
        audioSession?: { type?: string };
      }
    ).audioSession?.type ?? null
  );
}

function parseSocketMessage(data: unknown): VoiceSocketMessage | null {
  if (typeof data !== "string") return null;
  try {
    const parsed = JSON.parse(data) as { type?: unknown };
    if (typeof parsed.type !== "string") return null;
    return parsed as VoiceSocketMessage;
  } catch {
    return null;
  }
}

function firstPendingApproval(approvals: ToolApprovalRequest[]): ToolApprovalRequest | null {
  return approvals.find((approval) => approval.status === "pending") ?? null;
}

function hasDynamicApprovalOptions(approval: ToolApprovalRequest | null): boolean {
  // 问答是“回答问题”，不是“批准工具”：不论几道题，一句“允许”都不能当作答案。
  if (approval?.cursorPrompt?.type === "ask_question") return true;
  if (approval?.cursorPrompt?.type === "create_plan") return false;
  return Boolean(approval?.options?.length);
}

function dynamicApprovalHint(approval: ToolApprovalRequest | null): string {
  return approval?.cursorPrompt?.type === "ask_question"
    ? QUESTION_DECISION_HINT
    : DYNAMIC_APPROVAL_DECISION_HINT;
}

function pendingApprovalQueue(approvals: ToolApprovalRequest[]): ToolApprovalRequest[] {
  return approvals.filter((approval) => approval.status === "pending");
}

function approvalQueueContext(
  approvals: ToolApprovalRequest[],
  requestId: string,
): { position: number; total: number } {
  const queue = pendingApprovalQueue(approvals);
  const index = queue.findIndex((approval) => approval.requestId === requestId);
  return {
    position: index >= 0 ? index + 1 : 1,
    total: Math.max(1, queue.length),
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : fallback;
}

function renderTurnBufferText(
  snapshot: { draft: string; partial: string } | null | undefined,
): string {
  if (!snapshot) return "";
  const { draft, partial } = snapshot;
  if (draft && partial) return `${draft}\n${partial}`;
  return draft || partial;
}

function approvalPromptText(
  description: string,
  queue?: { position: number; total: number },
  useApprovalCard = false,
): string {
  const trimmed = description.trim().replace(/[。.!?！？\s]+$/u, "");
  const body = `需要审批：${trimmed || "有一个工具操作正在等待审批"}`;
  const decisionHint = useApprovalCard
    ? "请在页面审批卡中选择一个选项。"
    : "请说允许、始终允许或拒绝。";
  if (queue && queue.total > 1) {
    return `有 ${queue.total} 个工具审批待处理。第 ${queue.position} 个，共 ${queue.total} 个。${body}。${decisionHint}`;
  }
  return `${body}。${decisionHint}`;
}

function speechTextFingerprint(text: string): string {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return `${text.length}:${Math.abs(hash)}`;
}

function defaultVoiceTurnIdleMs(): number {
  if (typeof window === "undefined") return VOICE_TURN_IDLE_MS;
  const override = window.__devAnywhereVoicePilotTurnIdleMs;
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return override;
  }
  return VOICE_TURN_IDLE_MS;
}

function voiceTurnIdleMsFromSeconds(seconds: unknown, fallbackMs: number): number {
  if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) {
    return fallbackMs;
  }
  const ms = seconds * 1000;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : fallbackMs;
}

function useEventCallback<T extends (...args: never[]) => unknown>(callback: T): T {
  const callbackRef = useRef(callback);
  useEffect(() => {
    callbackRef.current = callback;
  });
  return useCallback(((...args: Parameters<T>) => callbackRef.current(...args)) as T, []);
}

export function VoicePilotController({
  sessionId,
  turnIdleMs = defaultVoiceTurnIdleMs(),
}: {
  sessionId: string;
  turnIdleMs?: number;
}) {
  const pilot = useVoicePilotStore((s) => s.bySessionId[sessionId] ?? DEFAULT_VOICE_PILOT_STATE);
  const enabled = pilot.enabled;
  const messages = useChatStore((s) => s.bySessionId[sessionId]?.messages ?? EMPTY_SLICE.messages);
  const pendingApprovals = useChatStore(
    (s) => s.bySessionId[sessionId]?.pendingApprovals ?? EMPTY_SLICE.pendingApprovals,
  );
  const turnCompletionVersion = useChatStore(
    (s) => s.bySessionId[sessionId]?.turnCompletionVersion ?? EMPTY_SLICE.turnCompletionVersion,
  );
  const agentBusy = useSessionStore((s) => {
    const session = s.sessions.find((item) => item.sessionId === sessionId);
    const agentStatus = s.agentStatusBySessionId[sessionId];
    const ptyState = s.ptyStateBySessionId[sessionId];
    return isVoicePilotAgentBusy({
      sessionState: session?.state,
      agentPhase: agentStatus?.phase,
      ptyState: ptyState?.state,
    });
  });
  const wakeLock = useScreenWakeLockScope(voicePilotWakeLockScopeKey(sessionId));
  const asrTransportRef = useRef<VoiceAsrTransport | null>(null);
  const ttsRef = useRef<WebSocket | null>(null);
  const localSpeechRef = useRef<AbortController | null>(null);
  const captureRef = useRef<VoiceSpeechCapture | null>(null);
  const setupGenerationRef = useRef(0);
  const speakerLockRef = useRef<SpeakerLock | null>(null);
  const speechInputRef = useRef<SpeechInputPipeline | null>(null);
  const asrAttemptIdRef = useRef<string | null>(null);
  const listeningStartRef = useRef<{ generation: number; promise: Promise<void> } | null>(null);
  const captureShutdownRef = useRef<Promise<void>>(Promise.resolve());
  const playbackRefreshRequiredRef = useRef(false);
  const playerRef = useRef<PcmStreamPlayer | null>(null);
  const audioSessionLeaseRef = useRef<VoiceAudioSessionLease | null>(null);
  const pilotRef = useRef<VoicePilotState>(pilot);
  const messagesRef = useRef<ChatMessage[]>(messages);
  const approvalsRef = useRef<ToolApprovalRequest[]>(pendingApprovals);
  const agentBusyRef = useRef(agentBusy);
  const pendingSpeechRef = useRef<string[]>([]);
  const speechQueueRef = useRef<SpeechQueueItem[]>([]);
  const bufferedSpeechRef = useRef<SpeechQueueItem | null>(null);
  const activeSpeechRef = useRef<SpeechQueueItem | null>(null);
  const turnBufferRef = useRef<VoiceTurnBuffer | null>(null);
  const configuredTurnIdleMsRef = useRef(turnIdleMs);
  const spokenAssistantTextByIdRef = useRef<Map<string, string>>(new Map());
  const assistantHistoryPrimedRef = useRef(false);
  const spokenApprovalRequestIdRef = useRef<string | null>(null);
  const scheduledApprovalRequestIdsRef = useRef<Set<string>>(new Set());
  const captureGenerationRef = useRef(0);
  const captureMutedUntilRef = useRef(0);
  const ttsPlaybackEndAtRef = useRef(0);
  const activeTtsRequestIdRef = useRef<string | null>(null);
  const ttsStatsRef = useRef<Map<string, TtsClientStats>>(new Map());
  // 当前轮的语音 partial 气泡 id; 提交/取消/cleanup 时清空
  const voicePartialIdRef = useRef<string | null>(null);
  const sessionMachineRef = useRef<VoicePilotSessionMachine | null>(null);
  const awaitingTurnCompletionRef = useRef(false);
  const observedTurnCompletionVersionRef = useRef(turnCompletionVersion);
  const lastPauseRequestSeqRef = useRef(pilot.pauseRequestSeq);
  const lastResumeRequestSeqRef = useRef(pilot.resumeRequestSeq);
  const resumingStandbyRef = useRef(false);
  agentBusyRef.current = agentBusy;

  const traceVoice = useCallback(
    (scope: VoicePilotDiagnosticScope, event: string, options: VoiceTraceOptions = {}): void => {
      recordVoicePilotDiagnostic({ sessionId, scope, event, ...options });
    },
    [sessionId],
  );

  const setAudioSessionMode = useCallback(
    (mode: VoiceAudioSessionMode): void => {
      const previousType = browserAudioSessionType();
      try {
        if (!audioSessionLeaseRef.current) {
          audioSessionLeaseRef.current = voiceAudioSession.acquire(mode);
        } else {
          audioSessionLeaseRef.current.setMode(mode);
        }
        traceVoice("audio-session", "mode-applied", {
          details: { mode, previousType, currentType: browserAudioSessionType() },
        });
      } catch (error) {
        traceVoice("audio-session", "mode-failed", {
          details: {
            mode,
            previousType,
            currentType: browserAudioSessionType(),
            error: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
    },
    [traceVoice],
  );

  const releaseAudioSession = useCallback((): void => {
    const previousType = browserAudioSessionType();
    audioSessionLeaseRef.current?.release();
    audioSessionLeaseRef.current = null;
    traceVoice("audio-session", "released", {
      details: { previousType, currentType: browserAudioSessionType() },
    });
  }, [traceVoice]);

  function ensureSessionMachine(): VoicePilotSessionMachine {
    if (!sessionMachineRef.current) {
      const previous = useVoicePilotStore.getState().bySessionId[sessionId]?.phase;
      sessionMachineRef.current = createVoicePilotSessionMachine(
        previous === "suspended" || previous === "standby" ? "suspended" : "idle",
      );
    }
    return sessionMachineRef.current;
  }

  const sendVoiceInput = useEventCallback((text: string, messageId: string): boolean => {
    return (
      relayClientRef?.sendEnvelope({
        type: "user_input",
        sessionId,
        payload: { text, messageId },
        seq: 0,
        timestamp: Date.now(),
        source: "client",
        version: MESSAGE_ENVELOPE_VERSION,
      }) ?? false
    );
  });

  // A close notice is its own turn. Never inject it into active work or an approval.
  // Suspend, transient errors and unmounts do not request this notification.
  const connected = useAppStore((state) => state.connected);
  useEffect(() => {
    if (enabled || !pilot.closeNoticePending || agentBusy || firstPendingApproval(pendingApprovals))
      return;
    const store = useVoicePilotStore.getState();
    if (!store.bySessionId[sessionId]?.closeNoticePending) return;
    const messageId = `${sessionId}-voice-close-${Date.now()}`;
    if (sendVoiceInput(VOICE_CLOSE_NOTICE, messageId)) {
      store.markCloseNotified(sessionId);
      traceVoice("runtime", "agent-notified-of-close", { details: { messageId } });
    }
  }, [
    agentBusy,
    connected,
    enabled,
    pendingApprovals,
    pilot.closeNoticePending,
    sendVoiceInput,
    sessionId,
    traceVoice,
  ]);

  async function dispatchEffects(effects: VoicePilotEffect[]): Promise<void> {
    for (const effect of effects) {
      switch (effect.type) {
        case "loadConfig":
          void loadConfigAndConnectRuntime();
          break;
        case "requestMicPermission":
          void sendMachineEvent({ type: "micPermissionGranted" });
          break;
        case "requestWakeLock":
          void wakeLock.enable().catch((err: unknown) => {
            reportProviderError(errorMessage(err, "无法保持屏幕常亮"));
          });
          break;
        case "releaseWakeLock":
          void wakeLock.disable().catch(() => undefined);
          break;
        case "stopCapture":
          await stopCapture();
          break;
        case "beginListening": {
          const resuming = resumingStandbyRef.current;
          resumingStandbyRef.current = false;
          if (shouldCaptureNow()) {
            await beginListening(true);
          } else {
            await stopCapture();
            if (resuming && voicePilotEnabled() && currentPilotPhase() === "listening") {
              await playEarcon("listening-start").catch(() => undefined);
            }
            syncCapturePhaseWithAgentState();
          }
          break;
        }
        case "playCue":
          await preparePlayback();
          await playEarcon(effect.cue);
          break;
        case "appendFinalToTurnBuffer":
          turnBufferRef.current?.appendFinal(effect.text);
          upsertVoicePartialBubble();
          break;
        case "cancelTurnBuffer":
          turnBufferRef.current?.cancel();
          break;
        case "speakText":
        case "speakStatic": {
          if (currentPilotPhase() === "standby") break;
          await preparePlayback();
          if (currentPilotPhase() === "standby") break;
          const socket = ttsRef.current;
          if (!socket || socket.readyState !== WebSocket.OPEN) {
            pendingSpeechRef.current.push(effect.text);
            break;
          }
          sendSpeechNow(socket, effect.text);
          break;
        }
        case "submitText": {
          if (!sendVoiceInput(effect.text, effect.messageId)) {
            await sendMachineEvent({ type: "agentSubmitFailed", error: "开发机连接不可用" });
            break;
          }
          awaitingTurnCompletionRef.current = true;
          traceVoice("runtime", "user-text-submitted", {
            details: { chars: effect.text.length, messageId: effect.messageId },
          });
          break;
        }
        case "approveTool":
          awaitingTurnCompletionRef.current = true;
          relayClientRef?.sendControl({
            type: "tool_approve",
            sessionId,
            payload: { toolId: effect.requestId, whitelistTool: effect.whitelistTool },
          });
          break;
        case "denyTool":
          awaitingTurnCompletionRef.current = true;
          relayClientRef?.sendControl({
            type: "tool_deny",
            sessionId,
            payload: { toolId: effect.requestId },
          });
          break;
        case "cleanup":
          cleanupRuntime();
          break;
        case "enterStandby": {
          // Detach every cloud path before acknowledging the pause.
          const player = playerRef.current;
          cleanupRuntime(false);
          spokenApprovalRequestIdRef.current = null;
          if (player) {
            try {
              await player.resume();
              if (currentPilotPhase() === "standby") {
                player.enqueue(createVoicePilotEarcon("user-end", TTS_SAMPLE_RATE).pcm);
              }
            } catch {
              // A blocked audio output must not undo a pause.
            }
          }
          break;
        }
        case "suspendRuntime":
          stopLocal();
          cleanupRuntime(false);
          break;
        case "setError":
          releaseAudioSession();
          useVoicePilotStore.getState().setError(sessionId, effect.error);
          break;
        default: {
          const _exhaustiveEffect: never = effect;
          throw new Error(`Unhandled Voice Pilot effect: ${JSON.stringify(_exhaustiveEffect)}`);
        }
      }
    }
  }

  function queueLatestVisibleAssistantBeforeApproval(): void {
    const lastAssistant = [...messagesRef.current]
      .reverse()
      .find((message) => message.role === "assistant" && message.text.trim());
    if (!lastAssistant) return;
    speakAssistantMessage(lastAssistant, true);
  }

  const scheduleApprovalSpeech = useEventCallback((approval: ToolApprovalRequest): void => {
    if (!voicePilotEnabled()) return;
    if (scheduledApprovalRequestIdsRef.current.has(approval.requestId)) return;
    scheduledApprovalRequestIdsRef.current.add(approval.requestId);
    queueLatestVisibleAssistantBeforeApproval();
    enqueueApprovalText(
      approval,
      approvalPromptText(
        describeToolApprovalForSpeech(approval),
        approvalQueueContext(approvalsRef.current, approval.requestId),
        hasDynamicApprovalOptions(approval),
      ),
    );
  });

  const sendMachineEvent = useEventCallback(async (event: VoicePilotEvent): Promise<void> => {
    const machine = ensureSessionMachine();
    const previousPhase = machine.getPhase();
    const transition = machine.send(event);
    const nextPhase = machine.getPhase();
    traceVoice("state-machine", "transition", {
      details: {
        input: event.type,
        previousPhase,
        nextPhase,
        effectCount: transition.effects.length,
      },
    });
    const defersListeningPhase = transition.effects.some(
      (effect) => effect.type === "beginListening",
    );
    if (!defersListeningPhase) {
      useVoicePilotStore.getState().setPhase(sessionId, nextPhase);
    }
    await dispatchEffects(transition.effects);
    if (defersListeningPhase && voicePilotEnabled() && machine.getPhase() === nextPhase) {
      useVoicePilotStore.getState().setPhase(sessionId, nextPhase);
    }
  });

  const voicePilotEnabled = useEventCallback((): boolean => {
    return Boolean(useVoicePilotStore.getState().bySessionId[sessionId]?.enabled);
  });

  const currentPilotPhase = useEventCallback((): VoicePilotState["phase"] => {
    return (
      sessionMachineRef.current?.getPhase() ??
      useVoicePilotStore.getState().bySessionId[sessionId]?.phase ??
      pilotRef.current.phase
    );
  });

  const handleKeyword = useEventCallback((command: VoiceKeyword) => {
    if (!voicePilotEnabled() || document.hidden) return;
    const phase = currentPilotPhase();
    if (command === "resume") {
      if (phase !== "standby") return;
      resumingStandbyRef.current = true;
      stopLocal();
      void sendMachineEvent({ type: "resumeRequested" });
    } else if (["listening", "waiting", "speaking", "approval"].includes(phase)) {
      void sendMachineEvent({ type: "standbyRequested" });
    }
  });
  // The approval phase spans both reading the prompt and listening for a decision.
  const [listeningForDecision, setListeningForDecision] = useState(false);
  const { feed: feedKeyword, stopLocal } = useVoiceKeywords({
    sessionId,
    enabled,
    phase: pilot.phase,
    listeningForDecision,
    onKeyword: handleKeyword,
  });

  useEffect(() => {
    if (!enabled || pilot.phase !== "standby" || pilot.wakeStatus !== "unavailable") return;
    const notice = new AbortController();
    void speakOnDevice("已暂停。语音唤醒不可用，恢复时请点继续。", notice.signal);
    return () => notice.abort();
  }, [enabled, pilot.phase, pilot.wakeStatus, sessionId]);

  const shouldCaptureNow = useEventCallback((): boolean => {
    const phase = currentPilotPhase();
    if (phase === "approval") {
      return Boolean(firstPendingApproval(approvalsRef.current));
    }
    if (phase === "listening") {
      return !agentBusyRef.current && !firstPendingApproval(approvalsRef.current);
    }
    return false;
  });

  function hasQueuedOrActiveSpeech(): boolean {
    return Boolean(activeSpeechRef.current) || speechQueueRef.current.length > 0;
  }

  const syncCapturePhaseWithAgentState = useEventCallback((): void => {
    if (!voicePilotEnabled() || !sessionMachineRef.current) return;
    const phase = currentPilotPhase();
    const hasApproval = Boolean(firstPendingApproval(approvalsRef.current));
    if (phase === "listening" && agentBusyRef.current && !hasApproval) {
      awaitingTurnCompletionRef.current = true;
      void sendMachineEvent({ type: "agentBecameBusy" });
      return;
    }
    if (
      phase === "waiting" &&
      !awaitingTurnCompletionRef.current &&
      !agentBusyRef.current &&
      !hasApproval &&
      !hasQueuedOrActiveSpeech()
    ) {
      void sendMachineEvent({ type: "agentBecameIdle" });
    }
  });

  const acceptsAsrInput = useCallback((): boolean => {
    const phase = currentPilotPhase();
    if (phase === "approval") return Boolean(firstPendingApproval(approvalsRef.current));
    if (phase === "listening") {
      return !agentBusyRef.current && !firstPendingApproval(approvalsRef.current);
    }
    return false;
  }, [currentPilotPhase]);

  function reportProviderError(error: string): void {
    if (!voicePilotEnabled() || !sessionMachineRef.current) return;
    void sendMachineEvent({ type: "providerError", error }).catch((err: unknown) => {
      if (!voicePilotEnabled()) return;
      useVoicePilotStore.getState().setError(sessionId, errorMessage(err, error));
    });
  }

  async function loadConfigAndConnectRuntime(): Promise<void> {
    if (!voicePilotEnabled()) return;
    const generation = ++setupGenerationRef.current;
    const current = () =>
      generation === setupGenerationRef.current &&
      voicePilotEnabled() &&
      currentPilotPhase() === "starting";
    const relay = relayClientRef;
    if (!relay) {
      await sendMachineEvent({ type: "providerError", error: "开发机连接不可用" });
      return;
    }
    try {
      const result = await relay.requestVoiceConfig();
      if (!current()) return;
      if (!result.config?.configured) {
        await sendMachineEvent({ type: "providerError", error: "请先在设置里配置 Voice Pilot。" });
        return;
      }
      configuredTurnIdleMsRef.current = voiceTurnIdleMsFromSeconds(
        result.config.turnIdleSeconds,
        turnIdleMs,
      );
      const store = useVoicePilotStore.getState();
      if (store.bySessionId[sessionId]?.speaker === "off") {
        speakerLockRef.current?.dispose();
        speakerLockRef.current = null;
      } else if (!speakerLockRef.current) {
        const lock = new SpeakerLock({
          url: toVoiceWsUrl("/voice/speaker"),
          state: (state) => store.setSpeaker(sessionId, state),
          cue: () => playEarcon("listening-start"),
          checking: (checking) => turnBufferRef.current?.setCheckingSpeaker(checking),
          interrupted: () => {
            turnBufferRef.current?.cancel();
            discardVoicePartialBubble();
            void playEarcon("playback-interrupted").catch(() => undefined);
          },
          final: (text) => {
            if (voicePilotEnabled() && acceptsAsrInput() && !captureMuted())
              handleFinalAsrText(text);
          },
          failed: () => {
            void playEarcon("playback-interrupted").catch(() => undefined);
            void sendMachineEvent({ type: "suspendRequested" });
          },
        });
        speakerLockRef.current = lock;
        await lock.load();
        if (!current()) return;
      }
      await sendMachineEvent({ type: "configReady" });
      if (!voicePilotEnabled() || currentPilotPhase() !== "starting") return;
      ensureVoiceRuntime();
    } catch (err) {
      if (!current()) return;
      await sendMachineEvent({
        type: "providerError",
        error: errorMessage(err, "读取语音设置失败"),
      });
    }
  }

  useEffect(() => {
    pilotRef.current = pilot;
  }, [pilot]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    approvalsRef.current = pendingApprovals;
  }, [pendingApprovals]);

  const stopCapture = useCallback(
    async (originatingStartGeneration?: number): Promise<void> => {
      setListeningForDecision(false);
      const attemptId = asrAttemptIdRef.current;
      const generation = captureGenerationRef.current + 1;
      captureGenerationRef.current = generation;
      const speechInput = speechInputRef.current;
      speechInputRef.current = null;
      speechInput?.cancel();
      speakerLockRef.current?.pause();
      turnBufferRef.current?.setCheckingSpeaker(false);
      if (attemptId) {
        traceVoice("capture", "stopped", {
          attemptId,
          details: speechInput ? { ...speechInput.snapshot() } : undefined,
        });
      }
      asrAttemptIdRef.current = null;
      const store = useVoicePilotStore.getState();
      store.setActivityLevel(sessionId, 0);
      store.clearWaveform(sessionId);
      const inFlightStart = listeningStartRef.current;
      if (inFlightStart && inFlightStart.generation !== originatingStartGeneration) {
        traceVoice("capture", "startup-cancelled", {
          details: { generation: inFlightStart.generation },
        });
        await inFlightStart.promise.catch(() => undefined);
        traceVoice("capture", "startup-settled", {
          details: { generation: inFlightStart.generation },
        });
      }
      const capture = captureRef.current;
      captureRef.current = null;
      if (capture) {
        traceVoice("capture", "release-started", { attemptId });
        const previousShutdown = captureShutdownRef.current;
        const shutdown = (async () => {
          await previousShutdown.catch(() => undefined);
          await capture.stop();
        })();
        captureShutdownRef.current = shutdown;
        try {
          await shutdown;
          traceVoice("capture", "release-finished", { attemptId });
        } catch (error) {
          traceVoice("capture", "release-failed", {
            attemptId,
            details: { error: error instanceof Error ? error.message : String(error) },
          });
          throw error;
        }
      } else {
        await captureShutdownRef.current;
      }
      if (
        audioSessionLeaseRef.current &&
        captureGenerationRef.current === generation &&
        !captureRef.current
      ) {
        setAudioSessionMode("playback");
      }
    },
    [sessionId, setAudioSessionMode, traceVoice],
  );

  const preparePlayback = useCallback(async (): Promise<void> => {
    await captureShutdownRef.current;
    setAudioSessionMode("playback");
    const refreshRequired = playbackRefreshRequiredRef.current;
    traceVoice("playback", "prepare-started", {
      details: {
        refreshAfterCapture: refreshRequired,
        ...playerRef.current?.snapshot(),
      },
    });
    if (refreshRequired) {
      await voicePlaybackContext.reactivateAfterCapture();
      playbackRefreshRequiredRef.current = false;
    } else {
      await voicePlaybackContext.prepare();
    }
    traceVoice("playback", "prepare-finished", {
      details: {
        refreshedAfterCapture: refreshRequired,
        ...playerRef.current?.snapshot(),
      },
    });
  }, [setAudioSessionMode, traceVoice]);

  const muteCaptureFor = useCallback((durationMs: number) => {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    captureMutedUntilRef.current = Math.max(
      captureMutedUntilRef.current,
      performance.now() + durationMs,
    );
  }, []);

  const captureMuted = useCallback(() => {
    return performance.now() < captureMutedUntilRef.current;
  }, []);

  const discardVoicePartialBubble = useCallback(() => {
    const id = voicePartialIdRef.current;
    voicePartialIdRef.current = null;
    if (!id) return;
    useChatStore.getState().removeMessage(sessionId, id);
  }, [sessionId]);

  const upsertVoicePartialBubble = useCallback(() => {
    const text = renderTurnBufferText(turnBufferRef.current?.getSnapshot());
    if (!text) {
      discardVoicePartialBubble();
      return;
    }
    if (!voicePartialIdRef.current) {
      voicePartialIdRef.current = voicePilotMessageId(sessionId, Date.now());
    }
    useChatStore.getState().upsertUserMessage(sessionId, {
      id: voicePartialIdRef.current,
      role: "user",
      text,
      isPartial: true,
      inputMethod: "voice",
      timestamp: Date.now(),
      toolCalls: [],
    });
  }, [discardVoicePartialBubble, sessionId]);

  const beginListening = useEventCallback((playStartCue: boolean): Promise<void> => {
    if (captureRef.current) return Promise.resolve();
    const inFlightStart = listeningStartRef.current;
    if (inFlightStart) {
      if (inFlightStart.generation === captureGenerationRef.current) {
        return inFlightStart.promise;
      }
      return inFlightStart.promise
        .catch(() => undefined)
        .then(() => {
          if (!voicePilotEnabled() || !shouldCaptureNow()) return;
          return beginListening(playStartCue);
        });
    }

    const generation = captureGenerationRef.current + 1;
    captureGenerationRef.current = generation;
    traceVoice("capture", "preparing", {
      details: { generation, playStartCue },
    });
    const store = useVoicePilotStore.getState();
    store.setActivityLevel(sessionId, 0);
    store.clearWaveform(sessionId);

    const startPromise = (async () => {
      await captureShutdownRef.current;
      if (captureGenerationRef.current !== generation || !shouldCaptureNow()) return;
      setListeningForDecision(currentPilotPhase() === "approval");
      stopLocal();
      const transport = asrTransportRef.current;
      if (!transport) throw new Error("语音识别连接不可用");
      setAudioSessionMode("capture");
      playbackRefreshRequiredRef.current = true;

      if (store.bySessionId[sessionId]?.speaker !== "off" && !speakerLockRef.current) {
        throw new Error("声纹检查尚未就绪");
      }

      const speechInput = new SpeechInputPipeline({
        preRollBytes: Math.ceil((SPEECH_PRE_ROLL_MS * MU_LAW_BYTES_PER_SECOND) / 1000),
        openStream: async () => {
          if (captureGenerationRef.current !== generation || !shouldCaptureNow()) {
            throw new Error("语音识别已取消");
          }
          const attemptId = `${sessionId}-asr-${Date.now()}-${generation}`;
          turnBufferRef.current?.startRecognition();
          asrAttemptIdRef.current = attemptId;
          traceVoice("asr", "speech-attempt-starting", { attemptId });
          const attempt = await transport.startAttempt({
            sessionId,
            attemptId,
            sampleRate: ASR_SAMPLE_RATE,
            encoding: "mulaw",
          });
          if (captureGenerationRef.current !== generation || !shouldCaptureNow()) {
            attempt.abort();
            throw new Error("语音识别已取消");
          }
          traceVoice("asr", "provider-ready", { attemptId });
          return attempt;
        },
        onError: (error) => {
          traceVoice("asr", "speech-attempt-failed", {
            attemptId: asrAttemptIdRef.current,
            details: { error: errorMessage(error, "语音识别失败") },
          });
          if (asrAttemptIdRef.current) {
            handleAsrAttemptError(errorMessage(error, "语音识别失败"), asrAttemptIdRef.current);
          }
        },
      });
      speechInputRef.current = speechInput;

      const speakerGate = speakerLockRef.current;
      const source = resolveVoiceSpeechSource();
      const capture = await createSpeechCapture({
        source,
        onFrame: ({ pcm, activityLevel, speechProbability }) => {
          if (captureGenerationRef.current !== generation || !acceptsAsrInput()) return;
          if (captureMuted()) {
            useVoicePilotStore.getState().setActivityLevel(sessionId, 0);
            return;
          }
          // When locked, only the verified transcript may pause normal listening.
          if (!speakerGate) feedKeyword(pcm);
          const currentStore = useVoicePilotStore.getState();
          currentStore.setActivityLevel(sessionId, activityLevel);
          currentStore.appendWaveform(
            sessionId,
            int16PcmEnvelope(pcm, WAVEFORM_BINS_PER_PCM_CHUNK),
          );
          if (speechProbability > 0.5) turnBufferRef.current?.noteVoiceFrame();
          if (speakerGate) speakerGate.frame({ pcm, activityLevel, speechProbability });
          else speechInput.pushFrame(encodePcm16ToMuLaw(pcm));
        },
        onSpeechStart: () => {
          if (captureGenerationRef.current !== generation || !acceptsAsrInput()) return;
          traceVoice("capture", "speech-start", {
            details: { ...speechInput.snapshot() },
          });
          if (speakerGate) speakerGate.start();
          else speechInput.speechStarted();
        },
        onSpeechEnd: () => {
          if (captureGenerationRef.current !== generation || !acceptsAsrInput()) return;
          traceVoice("capture", "speech-end", {
            attemptId: asrAttemptIdRef.current,
            details: { ...speechInput.snapshot() },
          });
          if (speakerGate) speakerGate.end();
          else speechInput.speechFinished();
        },
      });
      if (captureGenerationRef.current !== generation || !shouldCaptureNow()) {
        speechInput.cancel();
        if (speechInputRef.current === speechInput) speechInputRef.current = null;
        await capture.stop();
        return;
      }
      captureRef.current = capture;
      traceVoice("capture", "source-ready", {
        details: { source: capture.source, sampleRate: ASR_SAMPLE_RATE },
      });

      if (playStartCue && (!speakerGate || speakerGate.ready)) {
        await preparePlayback();
        await playEarcon("listening-start");
      }
      if (
        captureGenerationRef.current !== generation ||
        captureRef.current !== capture ||
        !shouldCaptureNow()
      ) {
        if (captureGenerationRef.current === generation) await stopCapture(generation);
        return;
      }
      if (playStartCue) {
        setAudioSessionMode("capture");
        playbackRefreshRequiredRef.current = true;
      }
      await capture.start();
      if (captureGenerationRef.current === generation) speakerGate?.resume();
      traceVoice("capture", "listening", {
        details: { source: capture.source },
      });
    })().catch(async (error: unknown) => {
      traceVoice("capture", "start-failed", {
        attemptId: asrAttemptIdRef.current,
        details: { error: error instanceof Error ? error.message : String(error) },
      });
      if (captureGenerationRef.current === generation) await stopCapture(generation);
      throw error;
    });

    const trackedPromise = startPromise.finally(() => {
      if (listeningStartRef.current?.promise === trackedPromise) {
        listeningStartRef.current = null;
      }
    });
    listeningStartRef.current = { generation, promise: trackedPromise };
    return trackedPromise;
  });

  useEffect(() => {
    if (!enabled || !asrTransportRef.current) return;
    if (!shouldCaptureNow()) {
      void stopCapture()
        .then(() => syncCapturePhaseWithAgentState())
        .catch((err: unknown) => {
          if (!voicePilotEnabled()) return;
          useVoicePilotStore.getState().setError(sessionId, errorMessage(err, "停止语音采集失败"));
        });
      return;
    }
    void beginListening(false).catch((err: unknown) => {
      if (!voicePilotEnabled()) return;
      useVoicePilotStore.getState().setError(sessionId, errorMessage(err, "语音识别连接不可用"));
    });
  }, [
    agentBusy,
    beginListening,
    enabled,
    sessionId,
    shouldCaptureNow,
    stopCapture,
    syncCapturePhaseWithAgentState,
    voicePilotEnabled,
  ]);

  const playEarcon = useCallback(
    async (kind: VoicePilotEarcon) => {
      const player = playerRef.current;
      if (!player) throw new Error("Voice Pilot 音频尚未准备好");
      const earcon = createVoicePilotEarcon(kind, TTS_SAMPLE_RATE);
      traceVoice("playback", "earcon-starting", {
        details: { kind, durationMs: earcon.durationMs, ...player.snapshot() },
      });
      await player.resume();
      const queuedMs = player.enqueue(earcon.pcm);
      const waitMs = Number.isFinite(queuedMs) ? queuedMs : earcon.durationMs;
      const guardedWaitMs = Math.max(0, waitMs) + SYSTEM_AUDIO_CAPTURE_GUARD_MS;
      muteCaptureFor(guardedWaitMs);
      await sleep(guardedWaitMs);
      traceVoice("playback", "earcon-finished", {
        details: { kind, ...player.snapshot() },
      });
    },
    [muteCaptureFor, traceVoice],
  );

  const cleanupRuntime = useCallback(
    (resetMachine = true) => {
      traceVoice("runtime", "cleanup-started");
      setupGenerationRef.current++;
      resumingStandbyRef.current = false;
      const captureShutdown = stopCapture();
      if (!resetMachine) speakerLockRef.current?.suspend();
      turnBufferRef.current?.dispose();
      localSpeechRef.current?.abort();
      localSpeechRef.current = null;
      playerRef.current?.stop();
      captureMutedUntilRef.current = 0;
      ttsPlaybackEndAtRef.current = 0;
      const asrTransport = asrTransportRef.current;
      const tts = ttsRef.current;
      asrTransportRef.current = null;
      ttsRef.current = null;
      asrTransport?.dispose();
      tts?.close();
      turnBufferRef.current = null;
      playerRef.current = null;
      pendingSpeechRef.current = [];
      speechQueueRef.current = [];
      bufferedSpeechRef.current = null;
      activeSpeechRef.current = null;
      activeTtsRequestIdRef.current = null;
      ttsStatsRef.current.clear();
      scheduledApprovalRequestIdsRef.current.clear();
      awaitingTurnCompletionRef.current = false;
      discardVoicePartialBubble();
      if (resetMachine) {
        speakerLockRef.current?.dispose();
        speakerLockRef.current = null;
        sessionMachineRef.current = null;
      }
      void captureShutdown.finally(releaseAudioSession);
      traceVoice("runtime", "cleanup-finished");
    },
    [discardVoicePartialBubble, releaseAudioSession, stopCapture, traceVoice],
  );

  const ttsSequence = useRef(0);
  const sendSpeechNow = useCallback(
    (socket: WebSocket, text: string, retried = false) => {
      const requestId = `${sessionId}-tts-${Date.now()}-${++ttsSequence.current}`;
      activeTtsRequestIdRef.current = requestId;
      ttsStatsRef.current.set(requestId, {
        retried,
        requestId,
        requestedAt: performance.now(),
        startedAt: null,
        firstPcmAt: null,
        pcmBytes: 0,
        pcmChunks: 0,
      });
      traceVoice("tts", "request-sent", {
        requestId,
        details: { textChars: text.length, socketState: socket.readyState },
      });
      socket.send(
        JSON.stringify({
          type: "speak",
          requestId,
          text,
        }),
      );
    },
    [sessionId, traceVoice],
  );

  const flushPendingSpeech = useCallback(async (): Promise<void> => {
    const socket = ttsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (pendingSpeechRef.current.length === 0) return;
    await preparePlayback();
    if (!voicePilotEnabled() || ttsRef.current !== socket) return;
    const pending = pendingSpeechRef.current.splice(0);
    for (const text of pending) {
      sendSpeechNow(socket, text);
    }
  }, [preparePlayback, sendSpeechNow, voicePilotEnabled]);

  // A following sentence may arrive before the synthesis finishes, or while
  // its final samples are still playing. Start it in either case, with no cue.
  function continueBufferedSpeech(): boolean {
    const active = bufferedSpeechRef.current;
    const next = speechQueueRef.current[0];
    const socket = ttsRef.current;
    if (
      active?.kind !== "assistant" ||
      !active.messageId ||
      active !== activeSpeechRef.current ||
      next?.kind !== "assistant" ||
      next.messageId !== active.messageId ||
      socket?.readyState !== WebSocket.OPEN
    )
      return false;
    bufferedSpeechRef.current = null;
    speechQueueRef.current.shift();
    activeSpeechRef.current = next;
    useVoicePilotStore.getState().setLastSpokenText(sessionId, next.replay);
    sendSpeechNow(socket, next.text);
    return true;
  }

  function enqueueSpeechItem(item: SpeechQueueItem): void {
    if (!voicePilotEnabled() || currentPilotPhase() === "standby") return;
    if (activeSpeechRef.current?.key === item.key) return;
    if (speechQueueRef.current.some((queued) => queued.key === item.key)) return;
    speechQueueRef.current.push(item);
    if (!continueBufferedSpeech()) void drainSpeechQueue();
  }

  async function drainSpeechQueue(): Promise<void> {
    if (!voicePilotEnabled() || activeSpeechRef.current) return;
    const next = speechQueueRef.current.shift();
    if (!next) return;
    activeSpeechRef.current = next;
    try {
      if (next.kind === "approval") {
        spokenApprovalRequestIdRef.current = next.requestId;
        await sendMachineEvent({ type: "approvalArrived", requestId: next.requestId });
        if (!voicePilotEnabled()) {
          activeSpeechRef.current = null;
          return;
        }
        const currentApproval = firstPendingApproval(approvalsRef.current);
        if (currentApproval?.requestId !== next.requestId) {
          activeSpeechRef.current = null;
          void drainSpeechQueue();
          return;
        }
        useVoicePilotStore.getState().setApproval(sessionId, next.requestId);
      }
      useVoicePilotStore
        .getState()
        .setLastSpokenText(sessionId, next.kind === "assistant" ? next.replay : next.text);
      await sendMachineEvent({
        type: "assistantTextReady",
        text: next.text,
        messageId: next.messageId,
      });
    } catch (err) {
      activeSpeechRef.current = null;
      useVoicePilotStore.getState().setError(sessionId, errorMessage(err, "语音播报排队失败"));
    }
  }

  const enqueueAssistantText = useEventCallback(
    (text: string, messageId = "", replay?: string): void => {
      const spokenText = replay ? text : prepareSpeechText(text);
      if (!/[\p{L}\p{N}]/u.test(spokenText)) return;
      traceVoice("runtime", "assistant-text-queued", {
        details: {
          chars: spokenText.length,
          sourceChars: text.trim().length,
          messageId: messageId || null,
        },
      });
      const key = messageId
        ? `assistant:${messageId}:${speechTextFingerprint(spokenText)}`
        : `assistant:${Date.now()}:${Math.random().toString(36).slice(2)}`;
      enqueueSpeechItem({
        kind: "assistant",
        key: replay ? key + ":" + replay.length : key,
        text: spokenText,
        replay: replay ?? spokenText,
        messageId,
      });
    },
  );

  function enqueueApprovalText(approval: ToolApprovalRequest, text: string): void {
    const spokenText = prepareSpeechText(text);
    if (!spokenText) return;
    enqueueSpeechItem({
      kind: "approval",
      key: `approval:${approval.requestId}`,
      text: spokenText,
      messageId: approval.requestId,
      requestId: approval.requestId,
    });
  }

  const speak = useCallback(
    (text: string, messageId = "") => {
      enqueueAssistantText(text, messageId);
    },
    [enqueueAssistantText],
  );

  const commitRecognizedInput = useCallback(
    (text: string) => {
      const now = Date.now();
      const messageId = voicePartialIdRef.current ?? voicePilotMessageId(sessionId, now);
      voicePartialIdRef.current = null;
      useChatStore.getState().upsertUserMessage(sessionId, {
        id: messageId,
        role: "user",
        text,
        isPartial: false,
        inputMethod: "voice",
        timestamp: now,
        toolCalls: [],
      });
      useSessionStore.getState().updateSessionState(sessionId, "working", now);
      return messageId;
    },
    [sessionId],
  );

  const handleCommand = useCallback(
    (command: VoiceCommand): boolean => {
      const store = useVoicePilotStore.getState();
      // 命令文本不进消息历史: 任何命令路径先丢弃当前轮的 partial 气泡
      discardVoicePartialBubble();
      if (command.type === "pause" || command.type === "resume") {
        handleKeyword(command.type);
        return true;
      }
      if (command.type === "repeat") {
        speak(pilotRef.current.lastSpokenText || "还没有可以复述的内容。");
        return true;
      }
      if (command.type === "exit") {
        store.disable(sessionId);
        return true;
      }
      const approval = firstPendingApproval(approvalsRef.current);
      if (
        approval &&
        (command.type === "approve_once" ||
          command.type === "approve_always" ||
          command.type === "deny_once")
      ) {
        if (hasDynamicApprovalOptions(approval)) {
          speak(dynamicApprovalHint(approval));
          return true;
        }
        void sendMachineEvent({
          type: "approvalResolved",
          action:
            command.type === "approve_once"
              ? "approve"
              : command.type === "approve_always"
                ? "approve_always"
                : "deny",
          requestId: approval.requestId,
        });
        return true;
      }
      return true;
    },
    [discardVoicePartialBubble, handleKeyword, sendMachineEvent, sessionId, speak],
  );

  const handleCompletedVoiceTurn = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const approval = firstPendingApproval(approvalsRef.current);
      const route = routeVoiceText(trimmed, {
        phase: useVoicePilotStore.getState().bySessionId[sessionId]?.phase ?? "listening",
        approvalPromptActive: Boolean(approval),
      });
      if (route.kind === "command") {
        traceVoice("runtime", "voice-command-routed", {
          details: { command: route.command.type },
        });
        // 命令路径的 cue / cap 状态由 handleCommand 触发的 machine event 管
        handleCommand(route.command);
        return;
      }
      traceVoice("runtime", "voice-text-routed", {
        details: { chars: route.text.length, approvalPromptActive: Boolean(approval) },
      });
      // 文本路径: turnIdleElapsed effect 触发 stopCapture + playCue user-end
      await sendMachineEvent({ type: "turnIdleElapsed" });
      if (!voicePilotEnabled() || !["submitting", "approval"].includes(currentPilotPhase())) return;
      if (approval) {
        traceVoice("runtime", "approval-guidance-requested", {
          details: { chars: route.text.length },
        });
        discardVoicePartialBubble();
        speak(
          hasDynamicApprovalOptions(approval)
            ? dynamicApprovalHint(approval)
            : APPROVAL_DECISION_HINT,
        );
        return;
      }
      const messageId = commitRecognizedInput(route.text);
      await sendMachineEvent({ type: "userEndCueDone", text: route.text, messageId });
    },
    [
      commitRecognizedInput,
      currentPilotPhase,
      voicePilotEnabled,
      discardVoicePartialBubble,
      handleCommand,
      sendMachineEvent,
      sessionId,
      speak,
      traceVoice,
    ],
  );

  const handleFinalAsrText = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      // Do not wait for the normal end-of-turn delay to stop sending audio.
      const command = voiceModeCommand(trimmed);
      if (command) {
        if (command === "pause") handleKeyword(command);
        else {
          turnBufferRef.current?.appendPartial("");
          discardVoicePartialBubble();
        }
        return;
      }
      void sendMachineEvent({ type: "asrFinal", text: trimmed });
    },
    [discardVoicePartialBubble, handleKeyword, sendMachineEvent],
  );

  const handleAsrAttemptComplete = useEventCallback(
    (attemptId: string, reason: VoiceAsrAttemptCompletionReason | "error"): void => {
      traceVoice("asr", "attempt-complete", {
        attemptId,
        details: { reason },
      });
      if (!acceptsAsrInput() || asrAttemptIdRef.current !== attemptId) return;
      // A VAD segment may end well before the user's turn. Rearming can synchronously
      // start a queued continuation, which takes ownership of the next attempt ID.
      asrAttemptIdRef.current = null;
      // Approval requires a final transcript and a normally closed attempt.
      if (
        currentPilotPhase() === "approval" &&
        (reason !== "closed" || turnBufferRef.current?.getSnapshot().partial)
      ) {
        turnBufferRef.current?.cancel();
        discardVoicePartialBubble();
      }
      turnBufferRef.current?.finishRecognition();
      const hasDraft = turnBufferRef.current?.getSnapshot().hasDraft;
      if (speechInputRef.current?.rearm()) {
        traceVoice("capture", hasDraft ? "rearmed-after-segment" : "rearmed-after-empty-attempt", {
          attemptId,
          details: { reason },
        });
        return;
      }

      traceVoice("capture", "restarting-after-attempt", {
        attemptId,
        details: { reason },
      });
      const transport = asrTransportRef.current;
      void stopCapture()
        .then(() => {
          if (transport !== asrTransportRef.current || !voicePilotEnabled() || !shouldCaptureNow())
            return;
          return beginListening(reason === "error");
        })
        .catch((error: unknown) => {
          if (!voicePilotEnabled()) return;
          reportProviderError(errorMessage(error, "重新开始语音采集失败"));
        });
    },
  );

  const handleAsrAttemptError = useEventCallback((error: string, attemptId: string): void => {
    if (asrAttemptIdRef.current !== attemptId || !acceptsAsrInput()) return;
    traceVoice("asr", "attempt-error", { attemptId, details: { error } });
    if (/not.configured|invalid.api.key|unauthorized|HTTP (401|403)/i.test(error)) {
      reportProviderError(error);
      return;
    }
    handleAsrAttemptComplete(attemptId, "error");
  });

  function ensureVoiceRuntime(): void {
    if (turnBufferRef.current || asrTransportRef.current || ttsRef.current || playerRef.current) {
      return;
    }

    traceVoice("runtime", "creating");

    turnBufferRef.current = new VoiceTurnBuffer({
      idleTimeoutMs: configuredTurnIdleMsRef.current,
      onTurnReady: (text) => {
        void handleCompletedVoiceTurn(text);
      },
    });
    const asrTransport = new VoiceAsrTransport({
      url: toVoiceWsUrl("/voice/asr"),
      onPartial: (text, attemptId) => {
        if (!acceptsAsrInput() || asrAttemptIdRef.current !== attemptId) return;
        traceVoice("asr", "partial-received", {
          attemptId,
          details: { chars: text.length },
        });
        turnBufferRef.current?.appendPartial(text);
        upsertVoicePartialBubble();
      },
      onFinal: (text, attemptId) => {
        traceVoice("asr", "final-received", {
          attemptId,
          details: { chars: text.length },
        });
        if (!acceptsAsrInput() || asrAttemptIdRef.current !== attemptId) return;
        handleFinalAsrText(text);
      },
      onAttemptError: (error, attemptId) => {
        handleAsrAttemptError(error, attemptId);
      },
      onAttemptComplete: (attemptId, reason) => {
        handleAsrAttemptComplete(attemptId, reason);
      },
      onTransportError: (error) => {
        traceVoice("asr", "transport-error", {
          attemptId: asrAttemptIdRef.current,
          details: { error },
        });
        // startAttempt reconnects on demand. An idle socket closing must not end the session.
        if (currentPilotPhase() === "starting") reportProviderError(error);
      },
      onTrace: (event, details) => {
        traceVoice("asr", event, {
          attemptId: asrAttemptIdRef.current,
          details: toVoiceTraceDetails(details),
        });
      },
    });
    asrTransportRef.current = asrTransport;
    const player = new PcmStreamPlayer(voicePlaybackContext.get(), TTS_SAMPLE_RATE, {
      onActivityLevel: (level) => {
        if (playerRef.current !== player) return;
        useVoicePilotStore.getState().setActivityLevel(sessionId, level);
      },
      onPlaybackChunk: (chunk) => {
        if (playerRef.current !== player) return;
        useVoicePilotStore
          .getState()
          .appendWaveform(sessionId, int16PcmEnvelope(chunk, WAVEFORM_BINS_PER_PCM_CHUNK));
      },
      onPlaybackEvent: (playbackEvent: PcmStreamPlayerEvent) => {
        const details = {
          contextState: playbackEvent.contextState,
          contextTime: playbackEvent.contextTime,
          nextStartTime: playbackEvent.nextStartTime,
          queuedMs: playbackEvent.queuedMs,
          ...(typeof playbackEvent.bytes === "number" ? { bytes: playbackEvent.bytes } : {}),
          ...(typeof playbackEvent.durationMs === "number"
            ? { durationMs: playbackEvent.durationMs }
            : {}),
          ...(playbackEvent.error ? { error: playbackEvent.error } : {}),
        };
        traceVoice("playback", playbackEvent.event, {
          requestId: activeTtsRequestIdRef.current,
          details,
        });
      },
    });
    playerRef.current = player;
    // The cloud lock owns a separate authenticated socket. Never stream its audio
    // through the ordinary recognizer, even if registration or reconnect fails.
    void (speakerLockRef.current ? Promise.resolve() : asrTransport.connect())
      .then(() => {
        if (asrTransportRef.current !== asrTransport || !voicePilotEnabled()) return;
        traceVoice("asr", "websocket-open");
        return sendMachineEvent({ type: "asrReady" });
      })
      .catch((error: unknown) => {
        if (asrTransportRef.current !== asrTransport || !voicePilotEnabled()) return;
        reportProviderError(errorMessage(error, "语音识别连接不可用"));
      });
    connectTts(player);
    traceVoice("runtime", "created", {
      details: { playbackContextState: player.snapshot().contextState },
    });
  }

  async function completePlayback(player: PcmStreamPlayer, interrupted: boolean): Promise<void> {
    const item = activeSpeechRef.current;
    const queuedPlaybackMs = Math.max(0, ttsPlaybackEndAtRef.current - performance.now());
    if (queuedPlaybackMs > 0) {
      await sleep(queuedPlaybackMs);
    }
    if (playerRef.current !== player || !voicePilotEnabled() || activeSpeechRef.current !== item)
      return;
    bufferedSpeechRef.current = null;
    ttsPlaybackEndAtRef.current = 0;
    const store = useVoicePilotStore.getState();
    store.setActivityLevel(sessionId, 0);
    store.clearWaveform(sessionId);
    await sendMachineEvent({ type: "ttsFinished", interrupted });
    if (playerRef.current !== player || !voicePilotEnabled()) return;
    activeSpeechRef.current = null;
    if (speechQueueRef.current.length > 0) {
      await drainSpeechQueue();
      return;
    }
    await sendMachineEvent({ type: "assistantEndCueDone" });
    syncCapturePhaseWithAgentState();
  }

  function connectTts(player: PcmStreamPlayer, failures = 0): void {
    const tts = new WebSocket(toVoiceWsUrl("/voice/tts"));
    tts.binaryType = "arraybuffer";
    ttsRef.current = tts;

    function finishPlayback(interrupted = false): void {
      const id = activeTtsRequestIdRef.current;
      if (id) ttsStatsRef.current.delete(id);
      activeTtsRequestIdRef.current = null;
      if (!interrupted) {
        bufferedSpeechRef.current = activeSpeechRef.current;
        if (continueBufferedSpeech()) return;
      }
      void completePlayback(player, interrupted).catch((err: unknown) => {
        if (playerRef.current === player)
          reportProviderError(errorMessage(err, "语音播报状态更新失败"));
      });
    }

    function recoverPlayback(retryable: boolean): void {
      const id = activeTtsRequestIdRef.current;
      const item = activeSpeechRef.current;
      if (!id || !item) return;
      const stats = ttsStatsRef.current.get(id);
      activeTtsRequestIdRef.current = null;
      ttsStatsRef.current.delete(id);
      // Do not play the beginning twice when audio already reached the speaker.
      if (stats?.pcmBytes) {
        finishPlayback(true);
        return;
      }
      void (async () => {
        if (retryable && !stats?.retried) {
          await sleep(500);
          if (activeSpeechRef.current !== item || !voicePilotEnabled()) return;
          if (tts.readyState === WebSocket.OPEN && ttsRef.current === tts) {
            sendSpeechNow(tts, item.text, true);
            return;
          }
        }
        const controller = new AbortController();
        localSpeechRef.current = controller;
        const played = await speakOnDevice(item.text, controller.signal);
        if (controller.signal.aborted || activeSpeechRef.current !== item) return;
        localSpeechRef.current = null;
        traceVoice("tts", "local-fallback", { requestId: id, details: { played } });
        finishPlayback(!played);
      })();
    }

    tts.addEventListener("message", (event) => {
      if (ttsRef.current !== tts || !voicePilotEnabled()) return;
      if (event.data instanceof ArrayBuffer) {
        if (!activeTtsRequestIdRef.current) return;
        const chunk = new Uint8Array(event.data);
        const requestId = activeTtsRequestIdRef.current;
        const stats = requestId ? ttsStatsRef.current.get(requestId) : null;
        if (stats) {
          if (stats.firstPcmAt === null) {
            stats.firstPcmAt = performance.now();
            traceVoice("tts", "first-pcm-received", {
              requestId,
              details: {
                firstPcmMs: stats.firstPcmAt - stats.requestedAt,
                bytes: chunk.byteLength,
                ...player.snapshot(),
              },
            });
          }
          stats.pcmBytes += chunk.byteLength;
          stats.pcmChunks += 1;
        }
        const queuedMs = playerRef.current?.enqueue(chunk) ?? 0;
        if (Number.isFinite(queuedMs) && queuedMs > 0) {
          ttsPlaybackEndAtRef.current = Math.max(
            ttsPlaybackEndAtRef.current,
            performance.now() + queuedMs,
          );
          muteCaptureFor(queuedMs + SYSTEM_AUDIO_CAPTURE_GUARD_MS);
        }
        return;
      }
      const msg = parseSocketMessage(event.data);
      if (!msg) return;
      if (msg.type === "started") {
        const requestId = msg.requestId ?? activeTtsRequestIdRef.current;
        if (!requestId || requestId !== activeTtsRequestIdRef.current) return;
        const stats = requestId ? ttsStatsRef.current.get(requestId) : null;
        if (stats) stats.startedAt = performance.now();
        traceVoice("tts", "provider-started", {
          requestId,
          details: { startedMs: stats ? performance.now() - stats.requestedAt : 0 },
        });
        return;
      }
      if (msg.type === "finished") {
        const requestId = msg.requestId ?? activeTtsRequestIdRef.current;
        if (activeSpeechRef.current && (!requestId || requestId !== activeTtsRequestIdRef.current))
          return;
        const stats = requestId ? ttsStatsRef.current.get(requestId) : null;
        traceVoice("tts", "provider-finished", {
          requestId,
          details: {
            durationMs: stats ? performance.now() - stats.requestedAt : 0,
            pcmBytes: stats?.pcmBytes ?? 0,
            pcmChunks: stats?.pcmChunks ?? 0,
            ...player.snapshot(),
          },
        });
        finishPlayback();
      }
      if (msg.type === "error") {
        traceVoice("tts", "provider-error", {
          requestId: msg.requestId ?? activeTtsRequestIdRef.current,
          details: {
            errorCode: msg.errorCode ?? null,
            error: msg.error ?? "语音播报失败",
            ...player.snapshot(),
          },
        });
        if (msg.requestId && msg.requestId !== activeTtsRequestIdRef.current) return;
        if (msg.errorCode === "not_configured") {
          reportProviderError("请先在设置里配置 Voice Pilot。");
          return;
        }
        const retryable = !/InvalidParameter|HTTP 4(?!29)\d\d/i.test(msg.error ?? "");
        recoverPlayback(retryable);
      }
      // `closed` is a provider-socket lifecycle notification. Bailian may close the
      // upstream TTS socket normally after a finished request; active failures are
      // reported through `error` above, while browser websocket failures still hit
      // the native `close` listener below.
    });
    tts.addEventListener("close", (event) => {
      if (ttsRef.current !== tts || !voicePilotEnabled()) return;
      traceVoice("tts", "websocket-closed", {
        requestId: activeTtsRequestIdRef.current,
        details: { code: event.code, reason: event.reason, wasClean: event.wasClean },
      });
      if (activeTtsRequestIdRef.current) recoverPlayback(false);
      if (failures >= 3) {
        reportProviderError("语音播报连接已断开");
        return;
      }
      void sleep(500 * 2 ** failures).then(() => {
        if (ttsRef.current === tts && voicePilotEnabled()) connectTts(player, failures + 1);
      });
    });
    tts.addEventListener("error", () => {
      if (ttsRef.current !== tts || !voicePilotEnabled()) return;
      traceVoice("tts", "websocket-error", {
        requestId: activeTtsRequestIdRef.current,
      });
      // The following close event owns reconnection.
    });
    tts.addEventListener("open", () => {
      if (ttsRef.current !== tts || currentPilotPhase() === "suspended") return;
      failures = 0;
      traceVoice("tts", "websocket-open");
      void sendMachineEvent({ type: "ttsReady" }).catch((err: unknown) => {
        useVoicePilotStore.getState().setError(sessionId, errorMessage(err, "语音播报连接不可用"));
      });
      void flushPendingSpeech().catch((err: unknown) => {
        if (!voicePilotEnabled()) return;
        useVoicePilotStore.getState().setError(sessionId, errorMessage(err, "准备语音播报失败"));
      });
    });
  }

  const speakAssistantMessage = useEventCallback((message: ChatMessage, flush = false) => {
    const spoken = spokenAssistantTextByIdRef.current;
    const previous = spoken.get(message.id) ?? "";
    const text = speakableReply(message.text, message.isPartial && !flush);
    if (!text || text === previous) return;
    // A shorter snapshot can be a correction still in flight. Never replay a
    // prefix that the user has already heard.
    if (previous.startsWith(text) && !flush && message.isPartial) return;
    const delta = text.startsWith(previous) ? text.slice(previous.length).trim() : text;
    if (!text.startsWith(previous) && message.isPartial && !flush) return;
    spoken.set(message.id, text);
    if (!/[\p{L}\p{N}]/u.test(delta)) return;
    const queued = speechQueueRef.current.at(-1);
    if (queued?.kind === "assistant" && queued.messageId === message.id) {
      queued.text += delta;
      queued.replay = text;
      return;
    }
    enqueueAssistantText(delta, message.id, text);
  });

  useEffect(() => {
    if (!enabled) {
      if (sessionMachineRef.current) {
        void sendMachineEvent({ type: "disableRequested" }).catch((err: unknown) => {
          useVoicePilotStore.getState().setError(sessionId, errorMessage(err, "停止语音助手失败"));
        });
      } else {
        cleanupRuntime();
        void wakeLock.disable().catch(() => undefined);
      }
      return;
    }

    void sendMachineEvent({ type: "enableRequested" }).catch((err: unknown) => {
      useVoicePilotStore.getState().setError(sessionId, errorMessage(err, "启动语音助手失败"));
    });

    return () => {
      const store = useVoicePilotStore.getState();
      const previous = store.bySessionId[sessionId];
      if (previous?.enabled && previous.phase === "standby") {
        store.setPhase(sessionId, "suspended");
      } else if (
        previous?.enabled &&
        ["loading", "initializing", "retrying", "failed"].includes(previous.speaker)
      ) {
        store.disable(sessionId);
      }
      cleanupRuntime();
      void wakeLock.disable().catch(() => undefined);
    };
    // wakeLock methods are stable in the real hook; tests provide fixed spies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cleanupRuntime, enabled, sessionId]);

  useEffect(() => {
    if (!enabled) return;

    const suspend = (): void => {
      traceVoice("runtime", "page-hidden");
      void sendMachineEvent({ type: "suspendRequested" }).catch((err: unknown) => {
        if (!voicePilotEnabled()) return;
        useVoicePilotStore
          .getState()
          .setError(sessionId, errorMessage(err, "暂停 Voice Pilot 失败"));
      });
    };
    const suspendWhenHidden = (): void => {
      if (document.visibilityState === "hidden") suspend();
    };

    document.addEventListener("visibilitychange", suspendWhenHidden);
    window.addEventListener("pagehide", suspend);
    return () => {
      document.removeEventListener("visibilitychange", suspendWhenHidden);
      window.removeEventListener("pagehide", suspend);
    };
  }, [enabled, sendMachineEvent, sessionId, traceVoice, voicePilotEnabled]);

  useEffect(() => {
    if (!enabled) {
      lastPauseRequestSeqRef.current = pilot.pauseRequestSeq;
      lastResumeRequestSeqRef.current = pilot.resumeRequestSeq;
      return;
    }
    if (pilot.pauseRequestSeq !== lastPauseRequestSeqRef.current) {
      lastPauseRequestSeqRef.current = pilot.pauseRequestSeq;
      handleKeyword("pause");
    }
    if (pilot.resumeRequestSeq === lastResumeRequestSeqRef.current) return;
    lastResumeRequestSeqRef.current = pilot.resumeRequestSeq;
    if (currentPilotPhase() === "standby") {
      handleKeyword("resume");
      return;
    }
    if (currentPilotPhase() !== "suspended") return;
    traceVoice("runtime", "resume-requested");
    void sendMachineEvent({ type: "resumeRequested" }).catch((err: unknown) => {
      if (!voicePilotEnabled()) return;
      useVoicePilotStore.getState().setError(sessionId, errorMessage(err, "继续 Voice Pilot 失败"));
    });
  }, [
    currentPilotPhase,
    enabled,
    handleKeyword,
    pilot.pauseRequestSeq,
    pilot.resumeRequestSeq,
    sendMachineEvent,
    sessionId,
    traceVoice,
    voicePilotEnabled,
  ]);

  useEffect(() => {
    if (!enabled) {
      assistantHistoryPrimedRef.current = false;
      spokenAssistantTextByIdRef.current.clear();
      return;
    }
    const lastAssistant = [...messages]
      .reverse()
      .find((message) => message.role === "assistant" && message.text.trim());
    if (!assistantHistoryPrimedRef.current || currentPilotPhase() === "standby") {
      if (lastAssistant?.text.trim()) {
        spokenAssistantTextByIdRef.current.set(
          lastAssistant.id,
          speakableReply(lastAssistant.text, lastAssistant.isPartial),
        );
      }
      assistantHistoryPrimedRef.current = true;
      return;
    }
    if (
      !lastAssistant ||
      currentPilotPhase() === "suspended" ||
      (pilot.speaker !== "off" && !asrTransportRef.current)
    )
      return;
    speakAssistantMessage(lastAssistant);
  }, [enabled, messages, speakAssistantMessage, currentPilotPhase, pilot.speaker, pilot.phase]);

  useEffect(() => {
    if (!enabled) {
      observedTurnCompletionVersionRef.current = turnCompletionVersion;
      awaitingTurnCompletionRef.current = false;
      return;
    }
    if (observedTurnCompletionVersionRef.current === turnCompletionVersion) return;
    observedTurnCompletionVersionRef.current = turnCompletionVersion;
    awaitingTurnCompletionRef.current = false;
    // The assistant-message effect above queues speech first when both updates arrive together.
    syncCapturePhaseWithAgentState();
  }, [enabled, syncCapturePhaseWithAgentState, turnCompletionVersion]);

  useEffect(() => {
    if (
      !enabled ||
      pilot.phase === "suspended" ||
      pilot.phase === "standby" ||
      pilot.phase === "starting"
    )
      return;
    const approval = firstPendingApproval(pendingApprovals);
    if (!approval) {
      spokenApprovalRequestIdRef.current = null;
      scheduledApprovalRequestIdsRef.current.clear();
      if (pilot.approvalRequestId) {
        useVoicePilotStore.getState().setApproval(sessionId, null);
        void sendMachineEvent({
          type: "approvalCleared",
          requestId: pilot.approvalRequestId,
        }).then(() => syncCapturePhaseWithAgentState());
      }
      return;
    }
    if (
      spokenApprovalRequestIdRef.current !== approval.requestId &&
      !scheduledApprovalRequestIdsRef.current.has(approval.requestId)
    ) {
      useVoicePilotStore.getState().setApproval(sessionId, approval.requestId);
      void sendMachineEvent({ type: "approvalArrived", requestId: approval.requestId });
      scheduleApprovalSpeech(approval);
    } else {
      useVoicePilotStore.getState().setApproval(sessionId, approval.requestId);
    }
  }, [
    enabled,
    messages,
    pendingApprovals,
    pilot.approvalRequestId,
    pilot.phase,
    scheduleApprovalSpeech,
    sendMachineEvent,
    sessionId,
    speakAssistantMessage,
    syncCapturePhaseWithAgentState,
  ]);

  return null;
}
