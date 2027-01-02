import { randomUUID } from "node:crypto";
import type { VoiceCopilotAction, VoiceRealtimeServerMessage } from "@dev-anywhere/shared";
import {
  fallbackAction,
  type ArkCleanResult,
  type ArkCleaner,
  type VoiceContext,
  type VoiceSpeakerRole,
} from "./ark-cleaner.js";
import type { AsrFinalUtterance } from "./volcengine-asr.js";
import { VoiceError } from "./voice-error.js";

export interface VoiceTurnDiagnosticEntry {
  event: "asr_final" | "copilot_action";
  questionId: string;
  replyId?: string;
  rawTranscript: string;
  accumulatedTranscript: string;
  action?: VoiceCopilotAction;
  speakerId?: string;
  speakerRole?: VoiceSpeakerRole;
  lockedSpeaker?: boolean;
  arkStatus?: ArkCleanResult["status"];
}

type CleanerPort = Pick<ArkCleaner, "clean" | "enabled"> &
  Partial<Pick<ArkCleaner, "cleanDetailed">>;

const MAX_TRANSCRIPT_CHARS = 1024 * 1024;
const PRIMARY_MIN_CHARS = 6;
const PRIMARY_MIN_DURATION_MS = 1200;
const ECHO_WINDOW_MS = 4000;
const ECHO_OVERLAP_THRESHOLD = 0.72;

function spokenLength(text: string) {
  return Array.from(text.replace(/[\p{P}\p{S}\s]/gu, "")).length;
}

function normalizeForEcho(text: string) {
  return text.toLowerCase().replace(/[\p{P}\p{S}\s]/gu, "");
}

function echoContainment(candidate: string, spoken: string): number {
  const a = normalizeForEcho(candidate);
  const b = normalizeForEcho(spoken);
  if (a.length < 4 || b.length < 4) return 0;
  if (b.includes(a)) return 1;
  const charsA = Array.from(a);
  if (charsA.length < 2) return 0;
  const gramsB = new Set<string>();
  const charsB = Array.from(b);
  for (let i = 0; i < charsB.length - 1; i++) gramsB.add(charsB[i] + charsB[i + 1]);
  let hits = 0;
  const total = charsA.length - 1;
  for (let i = 0; i < total; i++) {
    if (gramsB.has(charsA[i] + charsA[i + 1])) hits++;
  }
  return hits / total;
}

interface FrozenSnapshot {
  context: VoiceContext;
  approvalId: string | null | undefined;
  playbackId: string | null | undefined;
  ttsActive: boolean;
}

// A definite ASR segment is a breath, not a submission. The combined draft survives
// canceled cleanup requests and belongs to the most recent question until committed.
export class RealtimeTurns {
  private context: VoiceContext = { agentBusy: false, pendingApproval: null };
  private pendingTranscript = "";
  private pendingSpeakerId?: string;
  private pendingSpeakerMixed = false;
  private pendingDurationMs?: number;
  private pendingBeforeUtterance?: {
    text: string;
    speakerId?: string;
    mixed: boolean;
    durationMs?: number;
  };
  private savedDraft?: {
    text: string;
    speakerId?: string;
    mixed: boolean;
    durationMs?: number;
  };
  private questionId?: string;
  private speaking = false;
  private deferredSpeech = false;
  private deferredSnapshot?: FrozenSnapshot;
  private pendingApprovalSnapshot?: {
    pendingApproval: string | null;
    approvalId: string | null | undefined;
  };
  private batchQueue: AsrFinalUtterance[] = [];
  private discardingSpeech = false;
  private pendingForceFlush = false;
  private paused = false;
  private settleTimer?: NodeJS.Timeout;
  private cleaning?: { controller: AbortController; forced: boolean; snapshot: FrozenSnapshot };
  private asrEpoch = 0;
  private speakerLockEnabled = false;
  private primarySpeakerId?: string;
  private otherValidStreak = 0;
  private lastPrimaryCommand?: string;
  private lastSpokenText?: string;
  private lastSpokenAt = 0;

  constructor(
    private readonly send: (message: VoiceRealtimeServerMessage) => void,
    private readonly cleaner: CleanerPort,
    private readonly interrupt: (playbackId?: string) => boolean,
    private readonly log?: (entry: VoiceTurnDiagnosticEntry) => void,
    private readonly isTtsSpeaking?: () => boolean,
    private readonly onCleaningChange?: () => void,
    private readonly getPlaybackId?: () => string | undefined,
    private readonly onSpeakerState?: (state: { asrEpoch: number; locked: boolean }) => void,
  ) {}

  isActive() {
    // An unanswered approval or a held draft alone must not keep recognition alive.
    return (
      this.context.agentBusy ||
      !!this.context.ttsPlaying ||
      this.speaking ||
      this.deferredSpeech ||
      (this.cleaner.enabled && !!this.cleaning)
    );
  }

  setContext({
    agentBusy,
    pendingApproval,
    approvalId = null,
    lastAssistantText = null,
    ttsPlaying,
    playbackId = null,
    speakerLockEnabled = false,
  }: VoiceContext) {
    const wasEnabled = this.speakerLockEnabled;
    this.speakerLockEnabled = Boolean(speakerLockEnabled);
    this.context = {
      agentBusy,
      pendingApproval,
      approvalId,
      lastAssistantText,
      ttsPlaying: Boolean(ttsPlaying),
      playbackId,
    };
    if (wasEnabled && !this.speakerLockEnabled && this.primarySpeakerId) {
      this.primarySpeakerId = undefined;
      this.otherValidStreak = 0;
      this.lastPrimaryCommand = undefined;
      this.onSpeakerState?.({ asrEpoch: this.asrEpoch, locked: false });
    }
  }

  recordSpokenText(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.lastSpokenText = trimmed;
    this.lastSpokenAt = Date.now();
  }

  resetEpoch(epoch: number) {
    this.asrEpoch = epoch;
    this.cancelCleanup();
    this.primarySpeakerId = undefined;
    this.otherValidStreak = 0;
    this.lastPrimaryCommand = undefined;
    this.pendingForceFlush = false;
    this.discardingSpeech = false;
    this.deferredSpeech = false;
    this.deferredSnapshot = undefined;
    this.pendingApprovalSnapshot = undefined;
    this.pendingBeforeUtterance = undefined;
    this.savedDraft = undefined;
    this.batchQueue = [];
    if (this.pendingTranscript) {
      this.pendingSpeakerId = undefined;
      this.pendingSpeakerMixed = true;
      this.pendingDurationMs = undefined;
    }
    this.onSpeakerState?.({ asrEpoch: this.asrEpoch, locked: false });
  }

  private isTtsActiveNow(): boolean {
    return Boolean(this.context.ttsPlaying || this.isTtsSpeaking?.());
  }

  private captureSnapshot(): FrozenSnapshot {
    const ttsActive = this.isTtsActiveNow();
    const playbackId = this.context.playbackId ?? this.getPlaybackId?.() ?? null;
    const context: VoiceContext = {
      agentBusy: this.context.agentBusy,
      pendingApproval: this.context.pendingApproval,
      approvalId: this.context.approvalId ?? null,
      lastAssistantText: this.context.lastAssistantText ?? null,
      ttsPlaying: ttsActive,
      playbackId,
    };
    return {
      context,
      approvalId: this.context.approvalId ?? null,
      playbackId,
      ttsActive,
    };
  }

  private speakerRole(speakerId: string | undefined, mixed: boolean): VoiceSpeakerRole {
    if (!this.speakerLockEnabled || !this.primarySpeakerId || !speakerId || mixed) return "unknown";
    return speakerId === this.primarySpeakerId ? "primary" : "other";
  }

  private updateSoftLock(
    speakerId: string | undefined,
    mixed: boolean,
    durationMs: number | undefined,
    text: string,
    rawTranscript: string,
    snapshot: FrozenSnapshot,
    forceDispatch: boolean,
    status: ArkCleanResult["status"],
  ) {
    if (!this.speakerLockEnabled || status !== "ok" || forceDispatch || !speakerId || mixed) return;
    const suspectedEcho =
      Boolean(this.lastSpokenText) &&
      (snapshot.ttsActive || Date.now() - this.lastSpokenAt < ECHO_WINDOW_MS) &&
      echoContainment(rawTranscript, this.lastSpokenText!) >= ECHO_OVERLAP_THRESHOLD;
    if (suspectedEcho) return;
    const strong =
      spokenLength(text) >= PRIMARY_MIN_CHARS &&
      (durationMs === undefined || durationMs >= PRIMARY_MIN_DURATION_MS);
    if (!this.primarySpeakerId) {
      if (!strong) return;
      this.primarySpeakerId = speakerId;
      this.otherValidStreak = 0;
      this.lastPrimaryCommand = text.slice(0, 80);
      this.onSpeakerState?.({ asrEpoch: this.asrEpoch, locked: true });
      return;
    }
    if (speakerId === this.primarySpeakerId) {
      this.otherValidStreak = 0;
      if (strong) this.lastPrimaryCommand = text.slice(0, 80);
      return;
    }
    if (!strong) return;
    this.otherValidStreak++;
    if (this.otherValidStreak >= 2) {
      this.primarySpeakerId = speakerId;
      this.otherValidStreak = 0;
      this.lastPrimaryCommand = text.slice(0, 80);
      this.onSpeakerState?.({ asrEpoch: this.asrEpoch, locked: true });
    }
  }

  private cancelCleanup() {
    clearTimeout(this.settleTimer);
    this.cleaning?.controller.abort();
    this.cleaning = undefined;
  }

  onFinalBatch(batch: AsrFinalUtterance[]) {
    if (this.paused || !batch.length) return;
    if (this.discardingSpeech) {
      this.discardingSpeech = false;
      this.batchQueue = [];
      return;
    }
    const items = batch.filter((u) => u.text.trim() || this.speaking);
    if (!items.length) {
      if (!this.pendingTranscript) {
        this.deferredSnapshot = undefined;
        this.pendingApprovalSnapshot = undefined;
      }
      return;
    }
    this.batchQueue.push(...items);
    this.drainBatchQueue();
  }

  private drainBatchQueue() {
    while (this.batchQueue.length && !this.paused && !this.deferredSpeech && !this.cleaning) {
      const next = this.batchQueue.shift()!;
      const text = next.text.trim();
      if (!text && !this.speaking) continue;
      // Split across speaker boundaries so two voices are never concatenated into one draft.
      if (
        text &&
        this.pendingTranscript &&
        this.pendingSpeakerId &&
        next.speakerId &&
        next.speakerId !== this.pendingSpeakerId
      ) {
        this.speaking = false;
        this.batchQueue.unshift(next);
        void this.flushPending(false, true);
        return;
      }
      this.consumeUtterance(next.text, true, next.speakerId, next.durationMs);
      if (this.deferredSpeech || this.cleaning) return;
    }
  }

  onResult(text: string, definite: boolean, speakerId?: string, durationMs?: number) {
    if (this.paused) return;
    if (definite && this.discardingSpeech) {
      this.discardingSpeech = false;
      return;
    }
    if (this.discardingSpeech) return;
    this.consumeUtterance(text, definite, speakerId, durationMs);
  }

  private consumeUtterance(
    rawText: string,
    definite: boolean,
    speakerId?: string,
    durationMs?: number,
  ) {
    const text = rawText.trim();
    if (definite && !text && !this.pendingTranscript) {
      this.deferredSnapshot = undefined;
      this.pendingApprovalSnapshot = undefined;
    }
    if (this.paused || (!text && (!this.speaking || !definite))) return;
    if (spokenLength(text) > 0 && !this.pendingApprovalSnapshot) {
      this.pendingApprovalSnapshot = {
        pendingApproval: this.context.pendingApproval,
        approvalId: this.context.approvalId ?? null,
      };
    }
    if (!this.speaking) {
      const ttsActive = this.isTtsActiveNow();
      // Never cancel or touch playback on interim speech; defer all playback speech until definite + Ark verdict.
      if (ttsActive && !this.pendingTranscript) {
        if (spokenLength(text) > 0 && !this.deferredSnapshot) {
          this.deferredSnapshot = this.captureSnapshot();
        }
        if (spokenLength(text) === 0 || !definite) {
          if (definite && spokenLength(text) === 0) this.deferredSnapshot = undefined;
          return;
        }
        this.cancelCleanup();
        this.questionId = randomUUID();
        this.deferredSpeech = true;
      } else {
        this.cancelCleanup();
        this.questionId = randomUUID();
        this.deferredSpeech = false;
        this.deferredSnapshot = undefined;
        this.speaking = true;
        this.startSpeech(this.questionId);
      }
    }
    const questionId = this.questionId!;
    if (!this.deferredSpeech) {
      this.send({ type: "user_transcript", questionId, text, final: definite });
      if (!definite) return;
      this.speaking = false;
      this.send({ type: "user_speech_ended", questionId });
    }
    // DDC can retract a filler after its interim text interrupted the previous draft.
    if (!text) {
      this.send({
        type: "copilot_action",
        questionId,
        action: this.pendingTranscript ? { kind: "chat" } : { kind: "ignore", transcript: "" },
      });
      this.schedule();
      return;
    }
    this.pendingBeforeUtterance = {
      text: this.pendingTranscript,
      speakerId: this.pendingSpeakerId,
      mixed: this.pendingSpeakerMixed,
      durationMs: this.pendingDurationMs,
    };
    const join =
      this.pendingTranscript && !/[，。！？；、,.!?;:：]$/u.test(this.pendingTranscript)
        ? "，"
        : "";
    if (!this.pendingTranscript) {
      this.pendingSpeakerId = speakerId;
      this.pendingSpeakerMixed = false;
      this.pendingDurationMs = durationMs;
    } else if (speakerId !== this.pendingSpeakerId) {
      this.pendingSpeakerId = undefined;
      this.pendingSpeakerMixed = true;
      this.pendingDurationMs = undefined;
    } else if (this.pendingDurationMs !== undefined && durationMs !== undefined) {
      this.pendingDurationMs += durationMs;
    }
    this.pendingTranscript += join + text;
    if (this.pendingTranscript.length > MAX_TRANSCRIPT_CHARS)
      throw new VoiceError("upstream_error", "口述内容过长，请分段发送");
    if (!this.deferredSpeech)
      this.send({ type: "copilot_action", questionId, action: { kind: "chat" } });
    this.log?.({
      event: "asr_final",
      questionId,
      rawTranscript: text,
      accumulatedTranscript: this.pendingTranscript,
      speakerId,
      speakerRole: this.speakerRole(this.pendingSpeakerId, this.pendingSpeakerMixed),
      lockedSpeaker: Boolean(this.primarySpeakerId),
    });
    if (this.deferredSpeech) void this.flushPending();
    else this.schedule();
  }

  private startSpeech(questionId: string, playbackId?: string) {
    const interrupted = this.interrupt(playbackId) || this.isTtsActiveNow();
    this.send({ type: "user_speech_started", questionId, interrupted });
  }

  private schedule() {
    if (this.speaking) return;
    // Consume the tap even if DDC withdrew the entire draft. It belongs to this breath only.
    if (this.pendingForceFlush) {
      this.pendingForceFlush = false;
      if (this.pendingTranscript) void this.flushPending(true);
      return;
    }
    if (!this.pendingTranscript) return;
    const shortCommand =
      (this.context.agentBusy || this.context.pendingApproval) &&
      this.pendingTranscript.length <= 12;
    const delay = this.cleaner.enabled ? (shortCommand ? 200 : 550) : 1200;
    this.settleTimer = setTimeout(() => void this.flushPending(), delay);
  }

  async flushPending(force = false, fromSplit = false) {
    if (this.paused) return;
    if (this.speaking) {
      if (force) this.pendingForceFlush = true;
      return;
    }
    if (!this.pendingTranscript || !this.questionId) return;
    // A manual send supersedes an automatic check. Repeated taps share the forced request.
    if (this.cleaning && (!force || this.cleaning.forced)) return;
    this.cancelCleanup();
    const controller = new AbortController();
    const snapshot = this.deferredSnapshot ?? this.captureSnapshot();
    this.cleaning = { controller, forced: force, snapshot };
    this.onCleaningChange?.();
    const {
      questionId,
      pendingTranscript: rawTranscript,
      pendingSpeakerId,
      pendingSpeakerMixed,
      pendingDurationMs,
      deferredSpeech,
    } = this;
    const speakerRole = this.speakerRole(pendingSpeakerId, pendingSpeakerMixed);
    const cleanerContext: VoiceContext = {
      ...snapshot.context,
      speaker: speakerRole,
      lastPrimaryCommand: this.lastPrimaryCommand ?? null,
    };
    let result: ArkCleanResult;
    try {
      if (this.cleaner.cleanDetailed) {
        result = await this.cleaner.cleanDetailed(
          rawTranscript,
          cleanerContext,
          controller.signal,
          force,
        );
      } else {
        const action = await this.cleaner.clean(
          rawTranscript,
          cleanerContext,
          controller.signal,
          force,
        );
        result = { action, status: this.cleaner.enabled ? "ok" : "disabled" };
      }
    } catch {
      if (controller.signal.aborted) return;
      result = { action: fallbackAction(rawTranscript), status: "error" };
    }
    if (this.cleaning?.controller !== controller) return;
    this.cleaning = undefined;
    this.onCleaningChange?.();
    let action = result.action;
    const isEchoDuringPlayback =
      Boolean(this.lastSpokenText) &&
      snapshot.ttsActive &&
      echoContainment(rawTranscript, this.lastSpokenText!) >= ECHO_OVERLAP_THRESHOLD;
    if (result.status !== "ok" && snapshot.ttsActive && deferredSpeech) {
      if (result.status !== "disabled" || isEchoDuringPlayback) {
        action = { kind: "ignore", transcript: rawTranscript };
      }
    }
    // Defense in depth: never let an "other" speaker execute control or approval intents.
    if (
      speakerRole === "other" &&
      (action.kind === "resolve_approval" ||
        action.kind === "abort_agent" ||
        action.kind === "stop_speaking" ||
        action.kind === "replay_last" ||
        action.kind === "chat")
    ) {
      action = { kind: "ignore", transcript: rawTranscript };
    }
    const beforeUtterance = this.pendingBeforeUtterance;
    this.pendingBeforeUtterance = undefined;
    const pinnedApproval = this.pendingApprovalSnapshot;
    let restoredDraftText: string | undefined;
    if (action.kind === "chat" && fromSplit) {
      this.savedDraft = {
        text: this.pendingTranscript,
        speakerId: this.pendingSpeakerId,
        mixed: this.pendingSpeakerMixed,
        durationMs: this.pendingDurationMs,
      };
      this.pendingTranscript = "";
      this.pendingSpeakerId = undefined;
      this.pendingSpeakerMixed = false;
      this.pendingDurationMs = undefined;
    } else if (action.kind === "stop_speaking" || action.kind === "replay_last") {
      this.pendingTranscript = beforeUtterance?.text ?? "";
      this.pendingSpeakerId = beforeUtterance?.speakerId;
      this.pendingSpeakerMixed = beforeUtterance?.mixed ?? false;
      this.pendingDurationMs = beforeUtterance?.durationMs;
      if (!this.pendingTranscript && this.savedDraft) {
        this.pendingTranscript = this.savedDraft.text;
        this.pendingSpeakerId = this.savedDraft.speakerId;
        this.pendingSpeakerMixed = this.savedDraft.mixed;
        this.pendingDurationMs = this.savedDraft.durationMs;
        this.savedDraft = undefined;
        restoredDraftText = this.pendingTranscript;
      }
      this.pendingApprovalSnapshot = undefined;
    } else if (action.kind !== "chat") {
      this.pendingTranscript = "";
      this.pendingSpeakerId = undefined;
      this.pendingSpeakerMixed = false;
      this.pendingDurationMs = undefined;
      this.pendingApprovalSnapshot = undefined;
      if (action.kind === "ignore" && this.savedDraft) {
        this.pendingTranscript = this.savedDraft.text;
        this.pendingSpeakerId = this.savedDraft.speakerId;
        this.pendingSpeakerMixed = this.savedDraft.mixed;
        this.pendingDurationMs = this.savedDraft.durationMs;
        this.savedDraft = undefined;
        restoredDraftText = this.pendingTranscript;
      } else {
        this.savedDraft = undefined;
      }
    }
    // A card, task, or playback target may have changed while Ark was classifying.
    const approvalAtStart = pinnedApproval
      ? pinnedApproval.pendingApproval
      : snapshot.context.pendingApproval;
    const approvalIdAtStart = pinnedApproval ? pinnedApproval.approvalId : snapshot.approvalId;
    const approvalChanged =
      !approvalAtStart ||
      approvalAtStart !== this.context.pendingApproval ||
      approvalIdAtStart !== this.context.approvalId;
    if (
      (action.kind === "resolve_approval" && approvalChanged) ||
      (action.kind === "abort_agent" && (!snapshot.context.agentBusy || !this.context.agentBusy))
    ) {
      action = { kind: "ignore", transcript: rawTranscript };
    } else if (action.kind === "resolve_approval" && approvalIdAtStart) {
      action = { ...action, approvalId: approvalIdAtStart };
    }
    if (action.kind === "stop_speaking") {
      const targetPlayback = action.playbackId ?? snapshot.playbackId ?? undefined;
      const currentPlayback = this.context.playbackId ?? this.getPlaybackId?.();
      if (
        !snapshot.ttsActive ||
        (targetPlayback && currentPlayback && targetPlayback !== currentPlayback)
      ) {
        action = { kind: "ignore", transcript: rawTranscript };
      } else {
        this.interrupt(targetPlayback);
        action = targetPlayback
          ? { kind: "stop_speaking", playbackId: targetPlayback }
          : { kind: "stop_speaking" };
      }
    }
    if (action.kind === "dispatch") {
      this.updateSoftLock(
        pendingSpeakerId,
        pendingSpeakerMixed,
        pendingDurationMs,
        action.text,
        rawTranscript,
        snapshot,
        force,
        result.status,
      );
    }
    const replyId = randomUUID();
    this.log?.({
      event: "copilot_action",
      questionId,
      replyId,
      rawTranscript,
      accumulatedTranscript: rawTranscript,
      action,
      speakerId: pendingSpeakerId,
      speakerRole,
      lockedSpeaker: Boolean(this.primarySpeakerId),
      arkStatus: result.status,
    });
    const emitRestoredDraft = () => {
      if (!restoredDraftText) return;
      this.send({ type: "user_transcript", questionId, text: restoredDraftText, final: true });
      this.send({ type: "copilot_action", questionId, action: { kind: "chat" } });
    };
    if (deferredSpeech) {
      this.deferredSpeech = false;
      this.deferredSnapshot = undefined;
      if (action.kind === "ignore") {
        if (action.tone) this.send({ type: "copilot_action", questionId, replyId, action });
        this.drainBatchQueue();
        return;
      }
      if (action.kind === "stop_speaking" || action.kind === "replay_last") {
        this.send({ type: "copilot_action", questionId, replyId, action });
        this.drainBatchQueue();
        return;
      }
      if (action.kind === "resolve_approval") {
        // Never emit a late user_speech_started that could re-target a swapped approval card on Web.
        this.send({ type: "copilot_action", questionId, replyId, action });
        this.drainBatchQueue();
        return;
      }
      if (action.kind === "dispatch" || action.kind === "abort_agent") {
        const currentPlayback = this.context.playbackId ?? this.getPlaybackId?.();
        const canCancelTarget =
          snapshot.playbackId && (!currentPlayback || currentPlayback === snapshot.playbackId);
        this.startSpeech(questionId, canCancelTarget ? snapshot.playbackId! : undefined);
        this.send({ type: "user_transcript", questionId, text: rawTranscript, final: true });
        this.send({ type: "user_speech_ended", questionId });
      }
    }
    this.send({ type: "copilot_action", questionId, replyId, action });
    emitRestoredDraft();
    this.drainBatchQueue();
  }

  discardPending() {
    this.cancelCleanup();
    this.pendingTranscript = "";
    this.pendingSpeakerId = undefined;
    this.pendingSpeakerMixed = false;
    this.pendingDurationMs = undefined;
    this.pendingBeforeUtterance = undefined;
    this.pendingApprovalSnapshot = undefined;
    this.savedDraft = undefined;
    this.pendingForceFlush = false;
    this.batchQueue = [];
    // Repeated taps must not release the current breath before its terminal frame.
    if (this.speaking) this.discardingSpeech = true;
    this.speaking = false;
    this.deferredSpeech = false;
    this.deferredSnapshot = undefined;
    this.questionId = undefined;
  }

  setPaused(paused: boolean) {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      // The retired recognizer will never finalize an in-progress breath.
      if (this.speaking) {
        this.speaking = false;
      }
      this.deferredSpeech = false;
      this.deferredSnapshot = undefined;
      this.batchQueue = [];
      this.discardingSpeech = false;
      this.pendingForceFlush = false;
      this.cancelCleanup();
    } else this.schedule();
  }

  close() {
    this.discardPending();
    this.discardingSpeech = false;
    this.paused = true;
  }
}
