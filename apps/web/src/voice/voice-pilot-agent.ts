import type { VoiceCopilotAction, VoiceRealtimeClientMessage } from "@dev-anywhere/shared";
import { submitChatInput } from "@/components/chat/submit-chat-input";
import { abortSessionTurn } from "@/components/chat/turn-abort";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { EMPTY_SLICE, useChatStore, type ChatMessage } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { isVoicePilotAgentBusy } from "./voice-pilot-agent-state";
import {
  approvalDescription,
  extractSpeakableSegment,
  resolveSpokenApproval,
  summarizeAgentResult,
  type Answers,
} from "./voice-pilot-approval";
import { recordVoicePilotDiagnostic } from "./voice-pilot-diagnostics";
import { useVoicePilotStore, type VoicePilotState } from "./voice-pilot-store";

type VoicePilotDraft = VoicePilotState["pendingDispatch"];

function latestAssistant(messages: ChatMessage[]) {
  for (let i = messages.length - 1; i >= 0; --i) {
    const message = messages[i];
    if (message.role === "assistant" && !message.isPartial && message.text.trim()) return message;
  }
}

function latestAssistantAny(messages: ChatMessage[]) {
  for (let i = messages.length - 1; i >= 0; --i) {
    const message = messages[i];
    if (message.role === "assistant" && message.text.trim()) return message;
  }
}

export class VoicePilotAgent {
  private readonly announced = new Set<string>();
  private answers: Answers = {};
  private currentRequest?: string;
  private requestAtSpeech?: string | null;
  private questionIndexAtSpeech?: number;
  private version: number;
  private previousResult?: ChatMessage;
  private pendingResultText?: string;
  private lastSpokenText?: string;
  private lastSpeakKind: "result" | "other" = "other";
  private streamSeq = 0;
  private streamMessageId?: string;
  private streamId?: string;
  private streamCursor = 0;
  private streamRawPrefix = "";
  private streamSentAny = false;
  private streamClosed = false;
  private streamStartedPlayback = false;
  private streamSpokenText = "";
  private lastStreamedText = "";
  private streamAbortedMessageId?: string;
  private unsubscribe: () => void;
  private unsubscribePilot: () => void;
  private unsubscribeSession: () => void;
  private context?: Extract<VoiceRealtimeClientMessage, { type: "session_context" }>;
  private dispatchTimer?: ReturnType<typeof setTimeout>;
  private interruptedDraft: VoicePilotDraft = null;
  private autoSend = false;
  private manualDraftLocked = false;
  private immediateNextDispatch = false;

  constructor(
    private readonly id: string,
    private readonly graceMs: number,
    private readonly send: (event: VoiceRealtimeClientMessage) => boolean,
    private readonly onDispatch: () => void,
    private readonly onStopSpeaking?: (playbackId?: string) => void,
  ) {
    this.version = this.chat.turnCompletionVersion;
    this.previousResult = latestAssistant(this.chat.messages);
    const existing = latestAssistantAny(this.chat.messages);
    if (existing) {
      this.streamMessageId = existing.id;
      this.streamCursor = existing.text.length;
      this.streamRawPrefix = existing.text;
      this.streamClosed = !existing.isPartial;
    }
    this.unsubscribe = useChatStore.subscribe((state, previous) => {
      const chat = state.bySessionId[id];
      const last = previous.bySessionId[id];
      if (
        chat?.turnCompletionVersion !== last?.turnCompletionVersion ||
        chat?.pendingApprovals !== last?.pendingApprovals ||
        chat?.messages !== last?.messages
      )
        this.sync();
    });
    this.unsubscribePilot = useVoicePilotStore.subscribe((state, previous) => {
      const current = state.bySessionId[id];
      const prior = previous.bySessionId[id];
      if (
        (current?.phase === "speaking") !== (prior?.phase === "speaking") ||
        current?.playbackId !== prior?.playbackId ||
        state.speakerLockEnabled !== previous.speakerLockEnabled
      )
        this.syncContext();
    });
    this.unsubscribeSession = useSessionStore.subscribe((state, previous) => {
      if (
        state.sessions !== previous.sessions ||
        state.agentStatusBySessionId[id] !== previous.agentStatusBySessionId[id] ||
        state.ptyStateBySessionId[id] !== previous.ptyStateBySessionId[id]
      )
        this.syncContext();
    });
  }

  private get chat() {
    return useChatStore.getState().bySessionId[this.id] ?? EMPTY_SLICE;
  }

  private get approval() {
    return this.chat.pendingApprovals.find((item) => item.status === "pending");
  }

  private get pilot() {
    return useVoicePilotStore.getState().bySessionId[this.id];
  }

  private tell(content: string) {
    this.lastSpeakKind = "other";
    this.send({ type: "speak_text", content });
  }

  confirmPlaybackStarted() {
    if (this.lastSpeakKind === "result" && this.pendingResultText) {
      this.lastSpokenText = this.pendingResultText;
      if (this.streamClosed || !this.streamId) {
        this.streamSpokenText = "";
        this.streamStartedPlayback = false;
      }
      useVoicePilotStore.getState().patch(this.id, { canReplayLast: true });
    }
    if (this.streamId && !this.streamClosed) {
      this.streamStartedPlayback = true;
    }
  }

  notePlaybackStopped() {
    if (this.streamMessageId && !this.streamClosed) {
      this.streamAbortedMessageId = this.streamMessageId;
      this.streamClosed = true;
    }
  }

  replayLast(): boolean {
    const activeStream = Boolean(this.streamId && this.streamSentAny && !this.streamClosed);
    const activeText =
      activeStream && this.streamStartedPlayback && this.streamSpokenText
        ? this.streamSpokenText
        : "";
    const target = activeText || this.lastSpokenText;
    if (activeStream) {
      this.notePlaybackStopped();
    }
    if (target) {
      this.lastSpeakKind = "other";
      return this.send({ type: "speak_text", content: target });
    }
    const latest = latestAssistant(this.chat.messages);
    const summary = latest ? summarizeAgentResult(latest.text) : "";
    if (!summary) {
      this.tell("还没有可重播的回复。");
      return false;
    }
    const sent = this.send({ type: "speak_text", content: summary });
    if (sent) {
      this.pendingResultText = summary;
      this.lastSpeakKind = "result";
    }
    return sent;
  }

  private syncContext(force = false) {
    const state = useSessionStore.getState();
    const agentBusy = isVoicePilotAgentBusy({
      sessionState: state.sessions.find((item) => item.sessionId === this.id)?.state,
      agentPhase: state.agentStatusBySessionId[this.id]?.phase,
      ptyState: state.ptyStateBySessionId[this.id]?.state,
    });
    const approval = this.approval;
    const questionIndex = Object.keys(this.answers).length;
    const pendingApproval =
      approval && !approval.submitted ? approvalDescription(approval, questionIndex) : null;
    const approvalId =
      approval && !approval.submitted ? `${approval.requestId}:${questionIndex}` : null;
    const text = latestAssistant(this.chat.messages)?.text.trim();
    const ttsPlaying = this.pilot?.phase === "speaking";
    const playbackId = ttsPlaying ? (this.pilot?.playbackId ?? null) : null;
    const speakerLockEnabled = useVoicePilotStore.getState().speakerLockEnabled;
    const chars = Array.from(text ?? "");
    const lastAssistantText =
      chars.length > 800
        ? chars.slice(0, 400).join("") + "\n…\n" + chars.slice(-400).join("")
        : text || null;
    if (
      !force &&
      agentBusy === this.context?.agentBusy &&
      pendingApproval === this.context.pendingApproval &&
      approvalId === this.context.approvalId &&
      ttsPlaying === this.context.ttsPlaying &&
      playbackId === this.context.playbackId &&
      speakerLockEnabled === Boolean(this.context.speakerLockEnabled) &&
      lastAssistantText === this.context.lastAssistantText
    )
      return;
    const next = {
      type: "session_context" as const,
      agentBusy,
      pendingApproval,
      approvalId,
      lastAssistantText,
      ttsPlaying,
      playbackId,
      ...(speakerLockEnabled ? { speakerLockEnabled: true } : {}),
    };
    if (this.send(next)) this.context = next;
  }

  sync(forceContext = false) {
    const chat = this.chat;
    const approval = this.approval;
    if (this.currentRequest !== approval?.requestId) {
      this.currentRequest = approval?.requestId;
      this.answers = {};
    }
    this.syncContext(forceContext);
    this.syncStreaming();
    if (chat.turnCompletionVersion > this.version) {
      const result = latestAssistant(chat.messages);
      const alreadyStreamed =
        Boolean(result) &&
        ((this.streamMessageId === result?.id && (this.streamSentAny || this.streamClosed)) ||
          (Boolean(this.lastStreamedText) && result?.text.trim() === this.lastStreamedText));
      if (
        result &&
        !alreadyStreamed &&
        (result.id !== this.previousResult?.id || result.text !== this.previousResult.text)
      ) {
        const content = summarizeAgentResult(result.text);
        if (content) {
          if (!this.send({ type: "agent_event", kind: "result", content })) return;
          this.pendingResultText = content;
          this.lastSpeakKind = "result";
          recordVoicePilotDiagnostic({
            sessionId: this.id,
            scope: "runtime",
            event: "agent-result-sent",
          });
        }
      }
      this.version = chat.turnCompletionVersion;
      this.previousResult = result;
      this.lastStreamedText = "";
    }
    if (!approval || this.announced.has(approval.requestId)) return;
    if (
      this.send({ type: "agent_event", kind: "approval", content: approvalDescription(approval) })
    ) {
      this.lastSpeakKind = "other";
      this.announced.add(approval.requestId);
    }
  }

  private syncStreaming() {
    const active = latestAssistantAny(this.chat.messages);
    if (!active) return;
    if (active.id !== this.streamMessageId) {
      if (this.streamId && this.streamSentAny && !this.streamClosed) {
        this.send({ type: "speak_stream", streamId: this.streamId, chunk: "", final: true });
      }
      if (!active.isPartial) {
        // Completed on first sight: let turnCompletionVersion handle legacy agent_event: result.
        return;
      }
      this.streamMessageId = active.id;
      this.streamId = `s-${++this.streamSeq}`;
      this.streamCursor = 0;
      this.streamRawPrefix = "";
      this.streamSentAny = false;
      this.streamClosed = false;
      this.streamStartedPlayback = false;
      this.streamSpokenText = "";
    }
    if (this.streamClosed || this.streamAbortedMessageId === active.id) return;
    if (!active.text.startsWith(this.streamRawPrefix)) {
      this.streamId = `s-${++this.streamSeq}`;
      this.streamCursor = 0;
      this.streamRawPrefix = "";
      this.streamSentAny = false;
      this.streamStartedPlayback = false;
      this.streamSpokenText = "";
    }
    if (!this.streamId) this.streamId = `s-${++this.streamSeq}`;
    const isFinal = !active.isPartial;
    const { nextCursor, spoken } = extractSpeakableSegment(active.text, this.streamCursor, isFinal);
    if (!spoken && !(isFinal && this.streamSentAny)) return;
    if (
      !this.send({
        type: "speak_stream",
        streamId: this.streamId,
        chunk: spoken,
        final: isFinal,
      })
    )
      return;
    this.streamCursor = nextCursor;
    this.streamRawPrefix = active.text.slice(0, nextCursor);
    if (spoken) {
      if (!this.streamSentAny) {
        recordVoicePilotDiagnostic({
          sessionId: this.id,
          scope: "runtime",
          event: "agent-result-sent",
        });
      }
      this.streamSentAny = true;
      this.streamSpokenText = this.streamSpokenText
        ? this.streamSpokenText + "\n" + spoken
        : spoken;
      this.lastStreamedText = active.text.trim();
      this.lastSpeakKind = "result";
    }
    if (isFinal) {
      this.streamClosed = true;
      this.previousResult = active;
      this.lastStreamedText = active.text.trim();
      const summary = summarizeAgentResult(active.text);
      if (summary) {
        this.pendingResultText = summary;
        this.lastSpeakKind = "result";
        if (this.streamStartedPlayback || this.pilot?.phase === "speaking") {
          this.lastSpokenText = summary;
          useVoicePilotStore.getState().patch(this.id, { canReplayLast: true });
        }
      }
    }
  }

  interrupt() {
    this.requestAtSpeech = this.approval?.requestId ?? null;
    this.questionIndexAtSpeech = Object.keys(this.answers).length;
    this.interruptedDraft = this.pilot?.pendingDispatch ?? this.interruptedDraft;
    clearTimeout(this.dispatchTimer);
    useVoicePilotStore.getState().patch(this.id, { pendingDispatch: null });
  }

  pause() {
    clearTimeout(this.dispatchTimer);
    this.interruptedDraft = null;
    this.immediateNextDispatch = false;
    if (this.streamId && this.streamSentAny && !this.streamClosed) {
      this.send({ type: "speak_stream", streamId: this.streamId, chunk: "", final: true });
      this.streamClosed = true;
    }
  }

  expectImmediateDispatch() {
    this.immediateNextDispatch = true;
  }

  discardDraft() {
    this.pause();
    this.autoSend = false;
    this.manualDraftLocked = false;
    this.requestAtSpeech = undefined;
    this.questionIndexAtSpeech = undefined;
    useVoicePilotStore.getState().patch(this.id, { pendingDispatch: null });
  }

  resume() {
    if (this.autoSend && !this.manualDraftLocked && this.pilot?.pendingDispatch)
      this.schedule(this.pilot.pendingDispatch);
    this.sync(true);
  }

  handle(action: VoiceCopilotAction, unrelatedDeferred = false) {
    // A provisional breath or local playback control does not consume approval target or drafts.
    if (action.kind === "chat") return;
    if (action.kind === "stop_speaking") {
      this.onStopSpeaking?.(action.playbackId);
      return;
    }
    if (action.kind === "replay_last") {
      this.replayLast();
      return;
    }
    const immediate = this.immediateNextDispatch;
    this.immediateNextDispatch = false;
    const draft = this.interruptedDraft;
    this.interruptedDraft = null;
    const target = this.requestAtSpeech;
    const targetIndex = this.questionIndexAtSpeech;
    this.requestAtSpeech = undefined;
    this.questionIndexAtSpeech = undefined;
    switch (action.kind) {
      case "ignore":
        if (draft) {
          if (this.autoSend && !this.manualDraftLocked) this.schedule(draft);
          else useVoicePilotStore.getState().patch(this.id, { pendingDispatch: draft });
        }
        break;
      case "dispatch": {
        const nextText = action.text.trim();
        if (!nextText) break;
        const join = (prefix: string, suffix: string) =>
          !prefix
            ? suffix
            : /[，。！？；、,.!?;:：]$/u.test(prefix)
              ? prefix + suffix
              : prefix + "，" + suffix;
        // Keep blocked manual drafts isolated so subsequent speech cannot auto-send them.
        if (this.manualDraftLocked && draft) {
          useVoicePilotStore.getState().patch(this.id, { pendingDispatch: draft });
          break;
        }
        // If an earlier premature dispatch was interrupted before sending, keep its text too.
        const mergedText =
          draft && !nextText.includes(draft.text) ? join(draft.text, nextText) : nextText;
        const mergedRaw =
          draft && !action.rawTranscript.includes(draft.rawTranscript)
            ? join(draft.rawTranscript, action.rawTranscript)
            : action.rawTranscript;
        const nextDraft = { text: mergedText, rawTranscript: mergedRaw };
        if (immediate) {
          clearTimeout(this.dispatchTimer);
          useVoicePilotStore.getState().patch(this.id, { pendingDispatch: nextDraft });
          this.flushPendingDispatchNow();
        } else {
          this.schedule(nextDraft);
        }
        break;
      }
      case "abort_agent":
        this.abort();
        break;
      case "resolve_approval": {
        // A confirmation can interrupt a pending command. Restore its preview, but
        // require a separate send so confirming a tool cannot also run the draft.
        if (draft) {
          this.autoSend = false;
          this.manualDraftLocked = true;
          useVoicePilotStore.getState().patch(this.id, { pendingDispatch: draft });
        }
        const approval = this.approval;
        if (!approval || approval.submitted) return;
        const currentIndex = Object.keys(this.answers).length;
        const currentApprovalId = `${approval.requestId}:${currentIndex}`;
        const matchesRemote =
          action.approvalId === undefined || action.approvalId === currentApprovalId;
        const matchesLocal =
          unrelatedDeferred ||
          ((target === undefined || target === approval.requestId) &&
            (targetIndex === undefined || targetIndex === currentIndex));
        if (!matchesRemote || !matchesLocal) {
          this.tell("确认内容已变化，请重新确认。");
          return;
        }
        const result = resolveSpokenApproval(this.id, approval, action, this.answers);
        if ("error" in result) return this.tell(result.error);
        if ("answers" in result) {
          this.answers = result.answers;
          const index = Object.keys(result.answers).length;
          this.syncContext();
          this.tell(approvalDescription(approval, index));
          return;
        }
        if (!relayClientRef?.sendControl(result.control)) {
          this.tell("确认发送失败，请重试。");
          return;
        }
        useChatStore.getState().markApprovalSubmitted(this.id, approval.requestId);
        this.syncContext();
        break;
      }
    }
  }

  private schedule(draft: NonNullable<VoicePilotDraft>) {
    this.autoSend = true;
    this.manualDraftLocked = false;
    clearTimeout(this.dispatchTimer);
    useVoicePilotStore.getState().patch(this.id, { pendingDispatch: draft });
    if (this.graceMs <= 0) {
      this.flushPendingDispatchNow();
      return;
    }
    this.dispatchTimer = setTimeout(() => this.flushPendingDispatchNow(), this.graceMs);
  }

  flushPendingDispatchNow() {
    // A blocked or failed send stays manual through pause/resume and ambient interruptions.
    this.autoSend = false;
    this.manualDraftLocked = true;
    clearTimeout(this.dispatchTimer);
    const pilot = this.pilot;
    const draft = pilot?.pendingDispatch;
    if (!draft || (pilot.phase !== "listening" && pilot.phase !== "speaking")) return;
    if (this.approval) return this.tell("请先完成当前确认，再发送指令。");
    const state = useSessionStore.getState().sessions.find((s) => s.sessionId === this.id)?.state;
    if (state === "compacting") return this.tell("Agent 正在压缩上下文，请稍后再发送。");
    if (!submitChatInput(this.id, draft.text, state === "working")) {
      this.tell("发送失败，请检查连接后重试。");
      return;
    }
    this.manualDraftLocked = false;
    this.onDispatch();
    recordVoicePilotDiagnostic({
      sessionId: this.id,
      scope: "runtime",
      event: state === "working" ? "user-text-queued" : "user-text-submitted",
    });
    useVoicePilotStore.getState().patch(this.id, {
      pendingDispatch: null,
      userTranscript: "",
      userTranscriptFinal: false,
      silentHold: false,
    });
  }

  private abort() {
    abortSessionTurn(this.id);
  }

  dispose() {
    this.pause();
    this.unsubscribe();
    this.unsubscribeSession();
    this.unsubscribePilot();
  }
}
