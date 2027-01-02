import type { VoiceRealtimeServerMessage } from "@dev-anywhere/shared";
import { toast } from "@/components/toast";
import { screenWakeLockManager } from "@/lib/screen-wake-lock-manager";
import { useSessionStore } from "@/stores/session-store";
import { voiceAudioSession, type VoiceAudioSessionLease } from "./browser-audio-session";
import { PcmStreamPlayer } from "./pcm-stream-player";
import { int16PcmEnvelope } from "./pcm-waveform";
import { createSpeechCapture, type VoiceSpeechCapture } from "./speech-capture";
import { startVoiceBackground } from "./voice-background-keepalive";
import { VoicePilotAgent } from "./voice-pilot-agent";
import { recordVoicePilotDiagnostic } from "./voice-pilot-diagnostics";
import {
  DEFAULT_VOICE_PILOT_STATE,
  useVoicePilotStore,
  type VoicePilotState,
} from "./voice-pilot-store";
import { voicePilotWakeLockScopeKey } from "./voice-pilot-wake-lock";
import { voicePlaybackContext } from "./voice-playback-context";
import { connectRealtimeVoice } from "./voice-realtime-transport";

const store = useVoicePilotStore.getState;

function describeVoiceStartError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") {
      return "麦克风权限未开启，请允许访问后重试";
    }
    if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
      return "未检测到麦克风设备，请连接耳机或麦克风后重试";
    }
    if (error.name === "NotReadableError" || error.name === "TrackStartError") {
      return "麦克风当前不可用或正被占用，请检查设备后重试";
    }
  }
  return error instanceof Error ? error.message : "无法开启实时语音，请重试";
}

class VoicePilotSession {
  private readonly lifetime = new AbortController();
  private readonly wakeScope: string;
  private lease?: VoiceAudioSessionLease;
  private capture?: VoiceSpeechCapture;
  private player?: PcmStreamPlayer;
  private socket?: ReturnType<typeof connectRealtimeVoice>;
  readonly agent: VoicePilotAgent;
  private background?: ReturnType<typeof startVoiceBackground>;
  private recovery?: AbortController;
  private ready = false;
  private hasBeenReady = false;
  private paused = false;
  private playing = false;
  private playingReply?: string;
  private playbackGen = 0;
  private asrEpoch = 0;
  private firstAudio = false;
  private started = false;
  private currentQuestion?: string;
  private readonly discardedQuestions = new Set<string>();
  private discardUntilSpeech = false;
  private turnPrefix = "";
  private prefixBeforeSegment = "";
  private currentSegment = "";
  private dialogId?: string;
  private readonly handledReplies = new Set<string>();
  private reconnectAttempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectResetTimer?: ReturnType<typeof setTimeout>;
  private playbackTimer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly id: string,
    dispatchGraceMs: number,
    private readonly stop: () => void,
  ) {
    this.wakeScope = voicePilotWakeLockScopeKey(id);
    this.agent = new VoicePilotAgent(
      id,
      dispatchGraceMs,
      (message) =>
        Boolean(this.ready && this.capture && !this.paused && this.socket?.send(message)),
      () => this.player?.playDispatchCue(),
      (playbackId) => this.stopSpeaking(playbackId),
    );
  }

  private patch(changes: Partial<VoicePilotState>) {
    if (!this.lifetime.signal.aborted) store().patch(this.id, changes);
  }

  private trace(event: string) {
    recordVoicePilotDiagnostic({ sessionId: this.id, scope: "realtime", event });
  }

  async start() {
    const viewMode = store().bySessionId[this.id]?.viewMode ?? "expanded";
    this.patch({ ...DEFAULT_VOICE_PILOT_STATE, viewMode, enabled: true, phase: "connecting" });
    this.trace("connecting");
    try {
      // Keep all activation-sensitive calls in the click stack, even with an uncached config.
      void screenWakeLockManager
        .enable(this.wakeScope)
        .catch(() => this.trace("wake-lock-unavailable"));
      this.lease = voiceAudioSession.acquire("capture");
      const playback = voicePlaybackContext.prepare();
      const capture = createSpeechCapture({
        signal: this.lifetime.signal,
        onFrame: ({ pcm, activityLevel }) => {
          if (!this.ready || this.paused || this.lifetime.signal.aborted) return;
          this.socket?.send(pcm);
          if (!this.playing) store().meter(this.id, activityLevel, int16PcmEnvelope(pcm, 2));
        },
        onEnded: this.onForeground,
      });
      const sessionTitle = useSessionStore
        .getState()
        .sessions.find((s) => s.sessionId === this.id)?.name;
      this.background = startVoiceBackground(sessionTitle ?? "", {
        play: () => this.setPaused(false),
        pause: () => this.setPaused(true),
        stop: this.stop,
      });
      document.addEventListener("visibilitychange", this.onForeground);
      window.addEventListener("focus", this.onForeground);
      this.socket = connectRealtimeVoice({
        sessionId: this.id,
        sessionTitle: sessionTitle || undefined,
        onMessage: (message) => this.receive(message),
        onAudio: (pcm) => {
          if (!this.playing || this.paused || this.lifetime.signal.aborted || !this.player) return;
          try {
            this.player.enqueue(pcm);
          } catch {
            this.fail("音频播放中断，请重试");
            return;
          }
          if (!this.firstAudio) {
            this.firstAudio = true;
            this.agent.confirmPlaybackStarted();
            this.trace("first-pcm");
          }
        },
        onError: (message) => this.fail(message),
      });
      const [context, device] = await Promise.all([playback, capture]);
      if (this.lifetime.signal.aborted) {
        device.stop();
        return;
      }
      this.capture = device;
      this.capture.setPaused(this.paused);
      recordVoicePilotDiagnostic({
        sessionId: this.id,
        scope: "capture",
        event: "source-ready",
        details: { source: device.source, processor: device.processor },
      });
      let level = 0;
      this.player = new PcmStreamPlayer(context, 24000, {
        onActivityLevel: (value) => {
          level = value;
        },
        onPlaybackChunk: (pcm) => store().meter(this.id, level, int16PcmEnvelope(pcm, 3)),
      });
      this.beginIfReady();
      if (device.microphoneUnavailable()) this.onForeground();
    } catch (error) {
      this.fail(describeVoiceStartError(error));
    }
  }

  private beginIfReady(resuming = false) {
    if (!this.ready || !this.capture || this.paused) return;
    if (!this.started) {
      this.capture.start();
      this.started = true;
      this.trace("listening");
    }
    this.patch({ phase: this.capture.microphoneUnavailable() ? "connecting" : "listening" });
    if (!resuming) this.agent.sync(true);
  }

  private silence(targetPlaybackId?: string) {
    if (targetPlaybackId && this.playingReply && targetPlaybackId !== this.playingReply) return;
    this.playbackGen++;
    clearTimeout(this.playbackTimer);
    this.playing = false;
    this.playingReply = undefined;
    this.player?.stop();
    this.patch({
      activityLevel: 0,
      waveform: [],
      playbackId: null,
      ...(this.ready && !this.paused ? { phase: "listening" } : {}),
    });
  }

  stopSpeaking(targetPlaybackId?: string) {
    if (this.lifetime.signal.aborted) return;
    const id = targetPlaybackId ?? this.playingReply;
    if (id && this.playingReply && id !== this.playingReply) return;
    this.agent.notePlaybackStopped();
    this.silence(id);
    if (this.ready && id) this.socket?.send({ type: "stop_playback", playbackId: id });
  }

  replayLast() {
    if (this.lifetime.signal.aborted || this.paused || !this.ready) return;
    this.agent.replayLast();
  }

  private appendToPrefix(segment: string) {
    const part = segment.trim();
    if (!part) return;
    this.turnPrefix = !this.turnPrefix
      ? part
      : /[，。！？；、,.!?;:：]$/u.test(this.turnPrefix)
        ? this.turnPrefix + part
        : this.turnPrefix + "，" + part;
  }

  private receive(message: VoiceRealtimeServerMessage) {
    if (this.lifetime.signal.aborted) return;
    if (message.type === "session_ended") {
      this.trace("idle-timeout");
      this.stop();
      toast.info(`超过 ${message.idleMinutes} 分钟未检测到语音，已自动退出 Voice Pilot`, {
        duration: 4000,
      });
      return;
    }
    if (message.type === "error") {
      if (message.errorCode === "not_configured") store().setConfigured(false);
      if (
        message.errorCode === "connection_lost" &&
        message.recoverable &&
        !this.paused &&
        this.reconnectAttempts < 2
      ) {
        this.reconnectAttempts++;
        clearTimeout(this.reconnectTimer);
        clearTimeout(this.reconnectResetTimer);
        this.ready = false;
        this.silence();
        this.patch({ phase: "connecting", error: null });
        this.trace("reconnecting");
        this.reconnectTimer = setTimeout(() => {
          if (this.lifetime.signal.aborted || this.paused) return;
          const sessionTitle = useSessionStore
            .getState()
            .sessions.find((s) => s.sessionId === this.id)?.name;
          const sent = this.socket?.send({
            type: "start",
            sessionId: this.id,
            sessionTitle: sessionTitle || undefined,
          });
          if (!sent) this.fail(message.error);
        }, 350 * this.reconnectAttempts);
        return;
      }
      this.fail(message.error);
      return;
    }
    if (message.type === "speaker_state") {
      if (message.asrEpoch >= this.asrEpoch) {
        this.asrEpoch = message.asrEpoch;
        this.patch({ speakerLocked: message.locked });
      }
      return;
    }
    if (message.type === "ready") {
      const sameDialogue = this.ready && this.dialogId === message.dialogId;
      if (message.asrEpoch !== undefined) {
        this.asrEpoch = message.asrEpoch;
        this.patch({ speakerLocked: false });
      }
      clearTimeout(this.reconnectTimer);
      clearTimeout(this.reconnectResetTimer);
      if (this.hasBeenReady && message.dialogId !== this.dialogId) {
        this.currentQuestion = undefined;
        this.turnPrefix = "";
        this.prefixBeforeSegment = "";
        this.currentSegment = "";
        this.handledReplies.clear();
        this.discardedQuestions.clear();
        this.discardUntilSpeech = false;
        this.patch({
          silentHold: false,
          userTranscript: "",
          userTranscriptFinal: false,
          speakerLocked: false,
        });
      }
      this.dialogId = message.dialogId;
      this.ready = true;
      this.hasBeenReady = true;
      this.reconnectResetTimer = setTimeout(() => {
        this.reconnectAttempts = 0;
      }, 5000);
      this.trace("ready");
      // Resume replaces only the recognizer. A readout may already be playing.
      if (sameDialogue) return;
      store().setConfigured(true);
      if (this.paused) this.socket?.send({ type: "pause" });
      this.beginIfReady();
      return;
    }
    if (this.paused || !this.ready) return;
    const isPlaybackControl =
      message.type === "copilot_action" &&
      (message.action.kind === "stop_speaking" || message.action.kind === "replay_last");
    if (
      !isPlaybackControl &&
      "questionId" in message &&
      message.questionId &&
      this.discardedQuestions.has(message.questionId)
    )
      return;
    if (
      !isPlaybackControl &&
      this.discardUntilSpeech &&
      (message.type === "user_transcript" ||
        message.type === "user_speech_ended" ||
        message.type === "copilot_action")
    )
      return;
    switch (message.type) {
      case "user_speech_started": {
        this.discardUntilSpeech = false;
        this.prefixBeforeSegment = this.turnPrefix;
        this.currentSegment = "";
        if (message.interrupted) this.silence();
        this.currentQuestion = message.questionId;
        this.agent.interrupt();
        this.patch({
          ...(message.interrupted ? { phase: "listening" } : {}),
          userTranscript: this.turnPrefix,
          userTranscriptFinal: false,
          silentHold: false,
        });
        this.trace(message.interrupted ? "barge-in" : "speech-started");
        break;
      }
      case "user_transcript": {
        if (message.final) this.trace("transcript-final");
        this.currentSegment = message.text;
        const combined = !this.turnPrefix
          ? message.text
          : !message.text
            ? this.turnPrefix
            : /[，。！？；、,.!?;:：]$/u.test(this.turnPrefix)
              ? this.turnPrefix + message.text
              : this.turnPrefix + "，" + message.text;
        this.patch({ userTranscript: combined, userTranscriptFinal: message.final });
        break;
      }
      case "user_speech_ended":
        this.patch({ userTranscriptFinal: true });
        break;
      case "tts_started": {
        const nextPlaybackId = message.playbackId ?? message.replyId;
        if (this.playing && this.playingReply !== nextPlaybackId) this.silence();
        this.playbackGen++;
        clearTimeout(this.playbackTimer);
        this.playing = true;
        this.playingReply = nextPlaybackId;
        this.firstAudio = false;
        this.trace("tts-started");
        this.patch({
          phase: "speaking",
          playbackId: nextPlaybackId ?? null,
          waveform: [],
          activityLevel: 0,
        });
        break;
      }
      case "tts_finished": {
        const targetId = message.playbackId ?? message.replyId;
        if (!this.playing || (this.playingReply && targetId && this.playingReply !== targetId))
          return;
        this.trace("tts-finished");
        const gen = this.playbackGen;
        // The network can finish well before the last sample reaches the speaker,
        // and a suspended AudioContext pauses playback without draining queuedMs.
        clearTimeout(this.playbackTimer);
        const checkDrain = () => {
          if (gen !== this.playbackGen || !this.playing) return;
          const snap = this.player?.snapshot();
          const queued = snap?.queuedMs ?? 0;
          if (
            snap &&
            (snap.contextState === "suspended" || snap.contextState === "interrupted") &&
            queued > 0
          ) {
            this.playbackTimer = setTimeout(checkDrain, 250);
            return;
          }
          if (
            snap &&
            snap.contextState === "running" &&
            Number.isFinite(snap.contextTime) &&
            queued > 0
          ) {
            this.playbackTimer = setTimeout(checkDrain, Math.max(16, queued));
            return;
          }
          this.playing = false;
          this.playingReply = undefined;
          this.patch({
            phase: "listening",
            playbackId: null,
            waveform: [],
            activityLevel: 0,
          });
        };
        const queued = this.player?.snapshot().queuedMs ?? 0;
        if (queued > 0) this.playbackTimer = setTimeout(checkDrain, queued);
        else checkDrain();
        break;
      }
      case "copilot_action": {
        if (message.replyId) {
          if (this.handledReplies.has(message.replyId)) return;
          this.handledReplies.add(message.replyId);
        }
        // Local playback controls never wipe an older held draft or get blocked by questionId filters.
        if (message.action.kind === "stop_speaking" || message.action.kind === "replay_last") {
          this.agent.handle(message.action);
          if (message.questionId && message.questionId === this.currentQuestion) {
            this.turnPrefix = this.prefixBeforeSegment;
            this.currentSegment = "";
            const kept = this.turnPrefix.trim();
            this.patch({
              silentHold: Boolean(kept),
              userTranscript: this.turnPrefix,
              userTranscriptFinal: Boolean(kept),
            });
          }
          break;
        }
        const isPinnedApproval =
          message.action.kind === "resolve_approval" && Boolean(message.action.approvalId);
        if (
          !isPinnedApproval &&
          message.questionId &&
          this.currentQuestion &&
          message.questionId !== this.currentQuestion
        )
          return;
        if (message.action.kind === "chat") {
          this.appendToPrefix(this.currentSegment);
          this.patch({
            silentHold: Boolean(this.turnPrefix.trim()),
            userTranscript: this.turnPrefix,
            userTranscriptFinal: true,
          });
        } else if (message.action.kind === "resolve_approval") {
          if (isPinnedApproval) {
            const unrelated =
              Boolean(message.questionId) &&
              Boolean(this.currentQuestion) &&
              message.questionId !== this.currentQuestion;
            this.agent.handle(message.action, unrelated);
            break;
          }
          this.patch({
            silentHold: Boolean(this.turnPrefix.trim()),
            userTranscript: this.turnPrefix,
            userTranscriptFinal: Boolean(this.turnPrefix),
          });
        } else {
          this.turnPrefix = "";
          this.prefixBeforeSegment = "";
          this.patch({ silentHold: false, userTranscript: "", userTranscriptFinal: false });
        }
        this.currentSegment = "";
        this.agent.handle(message.action);
        break;
      }
    }
  }

  updateTitle(name: string) {
    this.background?.setTitle(name);
  }

  discardDraft() {
    if (this.lifetime.signal.aborted) return;
    if (this.currentQuestion) this.discardedQuestions.add(this.currentQuestion);
    this.discardUntilSpeech = true;
    this.currentQuestion = undefined;
    this.turnPrefix = "";
    this.prefixBeforeSegment = "";
    this.currentSegment = "";
    this.agent.discardDraft();
    this.patch({
      silentHold: false,
      userTranscript: "",
      userTranscriptFinal: false,
      pendingDispatch: null,
    });
    if (this.ready) this.socket?.send({ type: "discard_pending" });
  }

  flushHeldTranscriptNow() {
    if (this.lifetime.signal.aborted || this.paused || !this.ready) return;
    const pilot = store().bySessionId[this.id];
    if (!pilot?.userTranscript.trim() && !pilot?.silentHold) return;
    if (!this.socket?.send({ type: "flush_pending" })) return;
    this.patch({ silentHold: false });
    this.agent.expectImmediateDispatch();
  }

  private readonly onForeground = () => this.recoverAudio(false);

  private recoverAudio(fromGesture: boolean) {
    this.recovery?.abort();
    const { capture, player } = this;
    if (
      this.lifetime.signal.aborted ||
      this.paused ||
      !capture ||
      !player ||
      (!fromGesture && document.visibilityState === "hidden")
    )
      return;
    this.background?.restore();
    const recovery = new AbortController();
    this.recovery = recovery;
    const { signal } = recovery;
    const requireGesture = () => {
      if (signal.aborted || this.lifetime.signal.aborted || this.paused) return;
      // Keep the dialogue, but stop recognition until the next explicit gesture.
      this.setPaused(true);
      this.patch({ phase: "error", error: "返回前台后请轻触恢复麦克风" });
      this.trace("microphone-needs-gesture");
    };
    const later = (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    };
    // An interrupted WebKit context may leave resume() pending indefinitely.
    later(requireGesture, 5000);
    let contextsReady = false;
    let micReady = false;
    const restored = () => {
      if (signal.aborted || !contextsReady || !micReady) return;
      recovery.abort();
      if (this.ready && !this.playing) this.patch({ phase: "listening" });
    };
    const check = () => {
      if (signal.aborted) return;
      if (!capture.microphoneUnavailable()) {
        micReady = true;
        restored();
        return;
      }
      if (!this.playing) this.patch({ phase: "connecting" });
      void capture.recoverMicrophone().then(() => {
        if (signal.aborted) return;
        const verify = () => {
          if (capture.microphoneUnavailable()) return requireGesture();
          micReady = true;
          this.trace("microphone-restored");
          restored();
        };
        if (capture.microphoneUnavailable()) later(verify, 400);
        else verify();
      }, requireGesture);
    };
    // Both calls must still be in the gesture when the user taps Retry.
    void Promise.all([player.resume(), capture.resumeContext()]).then(() => {
      contextsReady = true;
      restored();
    }, requireGesture);
    if (fromGesture) check();
    else later(check, 400);
  }

  togglePause() {
    if (this.lifetime.signal.aborted) return false;
    this.setPaused(!this.paused);
    return true;
  }

  private setPaused(paused: boolean) {
    if (this.lifetime.signal.aborted || this.paused === paused) return;
    this.paused = paused;
    this.recovery?.abort();
    this.capture?.setPaused(paused);
    this.background?.setPaused(paused);
    if (paused) {
      this.socket?.send({ type: "pause" });
      clearTimeout(this.reconnectTimer);
      clearTimeout(this.reconnectResetTimer);
      this.agent.pause();
      this.silence();
      // ASR closes on pause, so only finalized segments can still be submitted.
      this.currentSegment = "";
      this.patch({
        phase: "paused",
        userTranscript: this.turnPrefix,
        userTranscriptFinal: !!this.turnPrefix,
        silentHold: !!this.turnPrefix,
      });
    } else {
      this.patch({ phase: "connecting", error: null });
      if (!this.ready && this.hasBeenReady) {
        const sessionTitle = useSessionStore
          .getState()
          .sessions.find((s) => s.sessionId === this.id)?.name;
        this.socket?.send({
          type: "start",
          sessionId: this.id,
          sessionTitle: sessionTitle || undefined,
        });
      } else this.socket?.send({ type: "resume" });
      this.beginIfReady(true);
      this.recoverAudio(true);
      this.agent.resume();
    }
    this.trace(paused ? "paused" : "resumed");
  }

  private fail(error: string) {
    if (this.lifetime.signal.aborted) return;
    this.trace("error");
    this.close();
    store().patch(this.id, {
      enabled: true,
      phase: "error",
      error,
      pendingDispatch: null,
      activityLevel: 0,
      waveform: [],
    });
  }

  close() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.recovery?.abort();
    document.removeEventListener("visibilitychange", this.onForeground);
    window.removeEventListener("focus", this.onForeground);
    this.background?.close();
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.reconnectResetTimer);
    clearTimeout(this.playbackTimer);
    this.socket?.close();
    this.agent.dispose();
    this.capture?.stop();
    this.player?.stop();
    this.lease?.release();
    void screenWakeLockManager.disable(this.wakeScope).catch(() => undefined);
    this.trace("closed");
  }
}

// AppShell owns a single controller. Starting remains synchronous with either entry click.
export function createVoicePilotControls(dispatchGraceMs: number) {
  let session: VoicePilotSession | undefined;
  function stop() {
    if (!session) return;
    const closing = session;
    session = undefined;
    closing.close();
    store().clear(closing.id);
  }
  function start(id: string) {
    const active = store().activeSessionId;
    const sessions = useSessionStore.getState().sessions;
    if (active && active !== id) {
      const title = sessions.find((item) => item.sessionId === active)?.name || active.slice(0, 8);
      toast.info("正在「" + title + "」中实时语音，请先结束当前语音或点击浮窗返回");
      return;
    }
    if (store().configured === false) {
      toast.info("请先在「设置 → Voice Pilot」配置豆包实时语音。");
      return;
    }
    const target = sessions.find((item) => item.sessionId === id);
    if (!target || target.state === "terminated" || target.mode !== "json") {
      toast.info("请先连接开发机");
      return;
    }
    if (session && store().bySessionId[id]?.phase !== "error") {
      store().patch(id, { viewMode: "expanded" });
      return;
    }
    session?.close();
    session = new VoicePilotSession(id, dispatchGraceMs, stop);
    void session.start();
  }
  return {
    start,
    stop,
    updateTitle(name: string) {
      session?.updateTitle(name);
    },
    togglePause() {
      // A recoverable microphone interruption keeps the voice session.
      if (session && !session.togglePause()) start(session.id);
    },
    flushPendingDispatchNow() {
      session?.agent.flushPendingDispatchNow();
    },
    flushHeldTranscriptNow() {
      session?.flushHeldTranscriptNow();
    },
    discardDraft() {
      session?.discardDraft();
    },
    stopSpeaking() {
      session?.stopSpeaking();
    },
    replayLast() {
      session?.replayLast();
    },
  };
}
