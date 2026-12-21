import type { VoiceCopilotAction, VoiceRealtimeClientMessage } from "@dev-anywhere/shared";
import { submitChatInput } from "@/components/chat/submit-chat-input";
import { toast } from "@/components/toast";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { EMPTY_SLICE, useChatStore, type ChatMessage } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { isVoicePilotAgentBusy } from "./voice-pilot-agent-state";
import {
  approvalDescription,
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

export class VoicePilotAgent {
  private readonly announced = new Set<string>();
  private readonly submitted = new Set<string>();
  private answers: Answers = {};
  private currentRequest?: string;
  private requestAtSpeech?: string | null;
  private version: number;
  private previousResult?: ChatMessage;
  private unsubscribe: () => void;
  private unsubscribePilot: () => void;
  private unsubscribeSession: () => void;
  private context?: Extract<VoiceRealtimeClientMessage, { type: "session_context" }>;
  private dispatchTimer?: ReturnType<typeof setTimeout>;
  private interruptedDraft: VoicePilotDraft = null;
  private autoSend = false;
  private immediateNextDispatch = false;

  constructor(
    private readonly id: string,
    private readonly graceMs: number,
    private readonly send: (event: VoiceRealtimeClientMessage) => boolean,
    private readonly onDispatch: () => void,
  ) {
    this.version = this.chat.turnCompletionVersion;
    this.previousResult = latestAssistant(this.chat.messages);
    this.unsubscribe = useChatStore.subscribe((state, previous) => {
      const chat = state.bySessionId[id];
      const last = previous.bySessionId[id];
      if (
        chat?.turnCompletionVersion !== last?.turnCompletionVersion ||
        chat?.pendingApprovals !== last?.pendingApprovals
      )
        this.sync();
    });
    this.unsubscribePilot = useVoicePilotStore.subscribe((state, previous) => {
      if (
        (state.bySessionId[id]?.phase === "speaking") !==
        (previous.bySessionId[id]?.phase === "speaking")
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
    this.send({ type: "speak_text", content });
  }

  private syncContext(force = false) {
    const state = useSessionStore.getState();
    const agentBusy = isVoicePilotAgentBusy({
      sessionState: state.sessions.find((item) => item.sessionId === this.id)?.state,
      agentPhase: state.agentStatusBySessionId[this.id]?.phase,
      ptyState: state.ptyStateBySessionId[this.id]?.state,
    });
    const approval = this.approval;
    const pendingApproval =
      approval && !this.submitted.has(approval.requestId)
        ? approvalDescription(approval, Object.keys(this.answers).length)
        : null;
    const text = latestAssistant(this.chat.messages)?.text.trim();
    const ttsPlaying = this.pilot?.phase === "speaking";
    const chars = Array.from(text ?? "");
    const lastAssistantText =
      chars.length > 800
        ? chars.slice(0, 400).join("") + "\n…\n" + chars.slice(-400).join("")
        : text || null;
    if (
      !force &&
      agentBusy === this.context?.agentBusy &&
      pendingApproval === this.context.pendingApproval &&
      ttsPlaying === this.context.ttsPlaying &&
      lastAssistantText === this.context.lastAssistantText
    )
      return;
    const next = {
      type: "session_context" as const,
      agentBusy,
      pendingApproval,
      lastAssistantText,
      ttsPlaying,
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
    if (chat.turnCompletionVersion > this.version) {
      const result = latestAssistant(chat.messages);
      if (
        result &&
        (result.id !== this.previousResult?.id || result.text !== this.previousResult.text)
      ) {
        const content = summarizeAgentResult(result.text);
        if (content) {
          if (!this.send({ type: "agent_event", kind: "result", content })) return;
          recordVoicePilotDiagnostic({
            sessionId: this.id,
            scope: "runtime",
            event: "agent-result-sent",
          });
        }
      }
      this.version = chat.turnCompletionVersion;
      this.previousResult = result;
    }
    if (!approval || this.announced.has(approval.requestId)) return;
    if (
      this.send({ type: "agent_event", kind: "approval", content: approvalDescription(approval) })
    ) {
      this.announced.add(approval.requestId);
    }
  }

  interrupt() {
    this.requestAtSpeech = this.approval?.requestId ?? null;
    this.interruptedDraft = this.pilot?.pendingDispatch ?? this.interruptedDraft;
    clearTimeout(this.dispatchTimer);
    useVoicePilotStore.getState().patch(this.id, { pendingDispatch: null });
  }

  pause() {
    clearTimeout(this.dispatchTimer);
    this.interruptedDraft = null;
    this.immediateNextDispatch = false;
  }

  expectImmediateDispatch() {
    this.immediateNextDispatch = true;
  }

  discardDraft() {
    this.pause();
    this.autoSend = false;
    this.requestAtSpeech = undefined;
    useVoicePilotStore.getState().patch(this.id, { pendingDispatch: null });
  }

  resume() {
    if (this.autoSend && this.pilot?.pendingDispatch) this.schedule(this.pilot.pendingDispatch);
    this.sync(true);
  }

  handle(action: VoiceCopilotAction) {
    // A provisional breath does not consume the approval target or a manual send.
    if (action.kind === "chat") return;
    const immediate = this.immediateNextDispatch;
    this.immediateNextDispatch = false;
    const draft = this.interruptedDraft;
    this.interruptedDraft = null;
    const target = this.requestAtSpeech;
    this.requestAtSpeech = undefined;
    switch (action.kind) {
      case "ignore":
        if (draft) {
          if (this.autoSend) this.schedule(draft);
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
          useVoicePilotStore.getState().patch(this.id, { pendingDispatch: draft });
        }
        const approval = this.approval;
        if (!approval || this.submitted.has(approval.requestId)) return;
        if (target !== undefined && target !== approval.requestId) {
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
        this.submitted.add(approval.requestId);
        this.syncContext();
        break;
      }
    }
  }

  private schedule(draft: NonNullable<VoicePilotDraft>) {
    this.autoSend = true;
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
    if (!relayClientRef?.sendControl({ type: "session_worker_abort", sessionId: this.id })) {
      toast.warning("停止任务失败，请检查开发机连接");
    }
  }

  dispose() {
    this.pause();
    this.unsubscribe();
    this.unsubscribeSession();
    this.unsubscribePilot();
  }
}
