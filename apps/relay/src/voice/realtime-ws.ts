import { randomUUID } from "node:crypto";
import {
  VoiceRealtimeClientMessageSchema,
  type VoiceRealtimeClientMessage,
  type VoiceTtsTone,
  type VoiceRealtimeServerMessage,
} from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import { WebSocket } from "ws";
import type { VoiceConfigStore } from "./config-store.js";
import type { VoiceProvider } from "./provider.js";
import { RealtimeTurns } from "./realtime-turns.js";
import { createVoiceTurnLogger } from "./turn-log.js";
import { startVoiceCapture, type VoiceCapture } from "./voice-capture.js";
import { VoiceError } from "./voice-error.js";
import { VolcengineAsrClient } from "./volcengine-asr.js";
import { VolcengineTtsClient } from "./volcengine-tts.js";

type Start = Extract<VoiceRealtimeClientMessage, { type: "start" }>;

interface Connection {
  turnTone?: VoiceTtsTone;
  capture?: VoiceCapture;
  asr?: VolcengineAsrClient;
  startAsr(): void;
  tts: VolcengineTtsClient;
  turns: RealtimeTurns;
  idleTimer?: NodeJS.Timeout;
  syncIdle(reset?: boolean): void;
  paused: boolean;
  ready: boolean;
  pending: Buffer[];
  pendingBytes: number;
}

export function handleVoiceRealtimeConnection(
  ws: WebSocket,
  store: VoiceConfigStore,
  logger: Logger,
  provider: VoiceProvider,
  dataDir?: string,
): () => void {
  const turnLogger = createVoiceTurnLogger(dataDir);
  let active: Connection | undefined;

  function send(data: VoiceRealtimeServerMessage | Buffer) {
    if (ws.readyState === WebSocket.OPEN)
      ws.send(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }

  function disconnect(): void {
    const previous = active;
    active = undefined;
    clearTimeout(previous?.idleTimer);
    previous?.turns.close();
    previous?.capture?.close();
    previous?.asr?.close();
    previous?.tts.close();
  }

  function fail(error: unknown) {
    disconnect();
    const failure = error instanceof VoiceError ? error : new VoiceError("upstream_error");
    logger.warn({ code: failure.code, reason: failure.reason }, "Voice recognition session ended");
    send({
      type: "error",
      errorCode: failure.code,
      error: failure.message,
      recoverable: failure.recoverable,
    });
  }

  function connect(start: Start) {
    disconnect();
    const config = store.readSecret();
    if (!config.appId || !config.accessToken) return fail(new VoiceError("not_configured"));
    const dialogId = randomUUID();
    const cleaner = provider.createCleaner(config);
    const tts = new VolcengineTtsClient(
      config,
      {
        started: (replyId) => send({ type: "tts_started", replyId }),
        audio: send,
        finished: finishSpeech,
        error: (error, replyId) => {
          // Synthesis has its own connection. A failed readout must not end dictation.
          logger.warn({ code: error.code, reason: error.reason }, "Voice synthesis failed");
          finishSpeech(replyId);
        },
      },
      provider.socketFactory,
    );
    const session = { sessionId: start.sessionId, sessionTitle: start.sessionTitle, dialogId };
    const capture = startVoiceCapture(dataDir, session);
    const logSession = { ...session, wavFile: capture?.wavFile };
    const turns = new RealtimeTurns(
      (message) => {
        if (message.type === "copilot_action") {
          const { action } = message;
          if (action.kind === "dispatch" || (action.kind === "ignore" && action.tone))
            connection.turnTone = action.tone;
          capture?.record("copilot_action", message);
        }
        send(message);
      },
      cleaner,
      () => {
        const interrupted = tts.cancel();
        syncIdle();
        return interrupted;
      },
      (entry) => turnLogger?.(logSession, entry),
      () => tts.isSpeaking(),
      syncIdle,
    );
    const connection: Connection = {
      capture,
      tts,
      turns,
      startAsr,
      syncIdle,
      paused: false,
      ready: false,
      pending: [],
      pendingBytes: 0,
    };
    active = connection;

    function finishSpeech(replyId: string) {
      if (active !== connection) return;
      send({ type: "tts_finished", replyId });
      syncIdle();
    }

    // Repeated context snapshots don't buy more time. Busy periods remove the
    // deadline entirely, so the last transition back to idle grants a full window.
    function syncIdle(reset = false) {
      const idleMinutes = config.idleTimeoutMinutes;
      if (!idleMinutes || active !== connection) return;
      const busy = !connection.paused && (turns.isActive() || tts.isSpeaking());
      if (reset || busy) {
        clearTimeout(connection.idleTimer);
        connection.idleTimer = undefined;
      }
      if (busy || connection.idleTimer) return;
      connection.idleTimer = setTimeout(() => {
        if (active !== connection) return;
        send({ type: "session_ended", reason: "idle_timeout", idleMinutes });
        disconnect();
        ws.close(1000, "idle_timeout");
      }, idleMinutes * 60_000);
      connection.idleTimer.unref();
    }

    function startAsr() {
      const isCurrent = () => active === connection && connection.asr === asr;
      const asr = new VolcengineAsrClient(
        config,
        start.sessionId,
        {
          onReady() {
            if (!isCurrent()) return;
            connection.ready = true;
            syncIdle(true);
            send({ type: "ready", dialogId, speaker: config.speaker });
            for (const chunk of connection.pending) asr.sendPcm(chunk);
            connection.pending = [];
            connection.pendingBytes = 0;
          },
          onRawFrame(payload) {
            if (isCurrent()) capture?.record("asr_frame", payload);
          },
          onDefinite() {
            if (isCurrent()) capture?.checkpoint();
          },
          onResult(text, definite) {
            if (!isCurrent()) return;
            turns.onResult(text, definite);
            syncIdle(text.trim().length > 0);
          },
          onError(error) {
            if (!isCurrent()) return;
            connection.asr = undefined;
            connection.ready = false;
            fail(error);
          },
        },
        { socketFactory: provider.socketFactory, enableDdc: !cleaner.enabled },
      );
      connection.asr = asr;
      asr.start();
    }

    syncIdle();
    startAsr();
    cleaner.prewarm();
    tts.prewarm();
  }

  ws.on("message", (data, binary) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const bytes = Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data);
    try {
      if (binary) {
        if (!active || active.paused || !bytes.length) return;
        active.capture?.append(bytes);
        if (active.ready) return active.asr?.sendPcm(bytes);
        active.pendingBytes += bytes.length;
        if (active.pendingBytes > 1024 * 1024 || active.pending.length >= 512)
          throw new VoiceError("upstream_error", "等待语音服务就绪时输入过多");
        active.pending.push(bytes);
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(bytes.toString("utf8"));
      } catch {
        return;
      }
      const parsed = VoiceRealtimeClientMessageSchema.safeParse(message);
      if (!parsed.success) return;
      const input = parsed.data;
      if (input.type === "start") return connect(input);
      if (!active) return;
      switch (input.type) {
        case "stop":
          disconnect();
          break;
        case "session_context":
          active.turns.setContext(input);
          active.syncIdle();
          break;
        case "pause": {
          if (active.paused) return;
          active.paused = true;
          active.pending = [];
          active.pendingBytes = 0;
          active.turns.setPaused(true);
          const asr = active.asr;
          active.asr = undefined;
          active.ready = false;
          asr?.close();
          active.tts.cancel();
          active.syncIdle(true);
          break;
        }
        case "resume":
          if (!active.paused) return;
          active.paused = false;
          active.startAsr();
          active.turns.setPaused(false);
          active.syncIdle(true);
          break;
        case "flush_pending":
          void active.turns.flushPending(true);
          active.syncIdle(true);
          break;
        case "discard_pending":
          active.turns.discardPending();
          active.syncIdle(true);
          break;
        case "agent_event":
        case "speak_text": {
          if (active.paused) break;
          const { speechStyle, speakerGender } = store.readSecret();
          let tone: VoiceTtsTone = speechStyle;
          if (input.type === "agent_event" && input.kind === "result" && active.turnTone) {
            tone = active.turnTone;
            active.turnTone = undefined;
          }
          active.tts.speak(input.content, tone, speakerGender);
          active.syncIdle();
          break;
        }
      }
    } catch (error) {
      fail(error);
    }
  });
  ws.on("close", disconnect);
  ws.on("error", disconnect);
  return disconnect;
}
