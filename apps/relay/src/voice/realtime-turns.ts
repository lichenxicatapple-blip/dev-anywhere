import { randomUUID } from "node:crypto";
import type { VoiceCopilotAction, VoiceRealtimeServerMessage } from "@dev-anywhere/shared";
import { fallbackAction, type ArkCleaner, type VoiceContext } from "./ark-cleaner.js";
import { VoiceError } from "./voice-error.js";

export interface VoiceTurnDiagnosticEntry {
  event: "asr_final" | "copilot_action";
  questionId: string;
  replyId?: string;
  rawTranscript: string;
  accumulatedTranscript: string;
  action?: VoiceCopilotAction;
}

const MAX_TRANSCRIPT_CHARS = 1024 * 1024;

function spokenLength(text: string) {
  return Array.from(text.replace(/[\p{P}\p{S}\s]/gu, "")).length;
}

// A definite ASR segment is a breath, not a submission. The combined draft survives
// canceled cleanup requests and belongs to the most recent question until committed.
export class RealtimeTurns {
  private context: VoiceContext = { agentBusy: false, pendingApproval: null };
  private pendingTranscript = "";
  private questionId?: string;
  private speaking = false;
  private deferredSpeech = false;
  private discardingSpeech = false;
  private pendingForceFlush = false;
  private paused = false;
  private settleTimer?: NodeJS.Timeout;
  private cleaning?: { controller: AbortController; forced: boolean };

  constructor(
    private readonly send: (message: VoiceRealtimeServerMessage) => void,
    private readonly cleaner: Pick<ArkCleaner, "clean" | "enabled">,
    private readonly interrupt: () => boolean,
    private readonly log?: (entry: VoiceTurnDiagnosticEntry) => void,
    private readonly isTtsSpeaking?: () => boolean,
    private readonly onCleaningChange?: () => void,
  ) {}

  isActive() {
    // An unanswered approval or a held draft alone must not keep recognition alive.
    return (
      this.context.agentBusy ||
      !!this.context.ttsPlaying ||
      this.speaking ||
      (this.cleaner.enabled && !!this.cleaning)
    );
  }

  setContext({ agentBusy, pendingApproval, lastAssistantText = null, ttsPlaying }: VoiceContext) {
    this.context = {
      agentBusy,
      pendingApproval,
      lastAssistantText,
      ttsPlaying: Boolean(ttsPlaying),
    };
  }

  private cancelCleanup() {
    clearTimeout(this.settleTimer);
    this.cleaning?.controller.abort();
    this.cleaning = undefined;
  }

  onResult(text: string, definite: boolean) {
    if (this.discardingSpeech) {
      if (definite) this.discardingSpeech = false;
      return;
    }
    text = text.trim();
    if (this.paused || (!text && (!this.speaking || !definite))) return;
    if (!this.speaking) {
      const ttsActive = this.context.ttsPlaying || this.isTtsSpeaking?.();
      const length = ttsActive && !this.pendingTranscript ? spokenLength(text) : undefined;
      if (length === 0 || (length === 1 && !definite)) return;
      this.cancelCleanup();
      this.questionId = randomUUID();
      // A single finalized syllable during playback needs a decision before barge-in.
      this.deferredSpeech = length === 1;
      if (!this.deferredSpeech) {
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
    const join =
      this.pendingTranscript && !/[，。！？；、,.!?;:：]$/u.test(this.pendingTranscript)
        ? "，"
        : "";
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
    });
    if (this.deferredSpeech) void this.flushPending();
    else this.schedule();
  }

  private startSpeech(questionId: string) {
    const interrupted = this.interrupt() || Boolean(this.context.ttsPlaying);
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

  async flushPending(force = false) {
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
    this.cleaning = { controller, forced: force };
    this.onCleaningChange?.();
    const { questionId, pendingTranscript: rawTranscript } = this;
    const context = this.deferredSpeech ? { ...this.context, ttsPlaying: true } : this.context;
    let action: VoiceCopilotAction;
    try {
      action = await this.cleaner.clean(rawTranscript, context, controller.signal, force);
    } catch {
      if (controller.signal.aborted) return;
      action = fallbackAction(rawTranscript);
    }
    if (this.cleaning?.controller !== controller) return;
    this.cleaning = undefined;
    this.onCleaningChange?.();
    if (action.kind !== "chat") this.pendingTranscript = "";
    // A card may have been answered or replaced on screen while Ark was working.
    if (
      (action.kind === "resolve_approval" &&
        (!context.pendingApproval || context.pendingApproval !== this.context.pendingApproval)) ||
      (action.kind === "abort_agent" && (!context.agentBusy || !this.context.agentBusy))
    ) {
      action = { kind: "ignore", transcript: rawTranscript };
    }
    const replyId = randomUUID();
    this.log?.({
      event: "copilot_action",
      questionId,
      replyId,
      rawTranscript,
      accumulatedTranscript: rawTranscript,
      action,
    });
    if (this.deferredSpeech) {
      this.deferredSpeech = false;
      if (action.kind === "ignore") {
        if (action.tone) this.send({ type: "copilot_action", questionId, replyId, action });
        return;
      }
      this.startSpeech(questionId);
      this.send({ type: "user_transcript", questionId, text: rawTranscript, final: true });
      this.send({ type: "user_speech_ended", questionId });
    }
    this.send({ type: "copilot_action", questionId, replyId, action });
  }

  discardPending() {
    this.cancelCleanup();
    this.pendingTranscript = "";
    this.pendingForceFlush = false;
    // Repeated taps must not release the current breath before its terminal frame.
    if (this.speaking) this.discardingSpeech = true;
    this.speaking = false;
    this.deferredSpeech = false;
    this.questionId = undefined;
  }

  setPaused(paused: boolean) {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      // The retired recognizer will never finalize an in-progress breath.
      if (this.speaking) {
        this.speaking = false;
        this.deferredSpeech = false;
      }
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
