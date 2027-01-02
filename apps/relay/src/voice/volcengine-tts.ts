import { randomUUID } from "node:crypto";
import {
  isDoubaoOfficialVoice,
  resolveDoubaoSpeakerGender,
  type VoiceTtsTone,
  type VoiceSpeakerGender,
} from "@dev-anywhere/shared";
import type { StoredVoiceConfig } from "./config-store.js";
import { VoiceError } from "./voice-error.js";
import {
  VolcengineEvent as Event,
  packConnectionFrame,
  packSessionFrame,
} from "./volcengine-protocol.js";
import { VolcengineSocket, type VoiceSocketFactory } from "./volcengine-socket.js";

const URL = "wss://openspeech.bytedance.com/api/v3/tts/bidirection";
export const OUTPUT_SAMPLE_RATE = 24000;
const directions = {
  gentle: {
    female: "请用温柔甜美、轻柔体贴、耐心安抚的语气娓娓道来。",
    male: "请用温和磁性、儒雅体贴、从容耐心的语气娓娓道来。",
    rate: -8,
  },
  playful: {
    female: "请用甜美粘人、俏皮撒娇、带着一点娇嗔哄人、尾音轻轻拉长的语气说话。",
    male: "请用阳光幽默、轻松逗趣、带着一点讨好撒娇和少年感活力的语气说话。",
    rate: -6,
  },
  serious: {
    female: "请用冷静知性、严肃沉稳、正式严谨且不容置疑的语气说话。",
    male: "请用非常严肃冷峻、沉稳威严、干脆利落且不容置疑的语气说话。",
    rate: 6,
  },
};

interface TtsEvents {
  started(id: string): void;
  audio(pcm: Buffer): void;
  finished(id: string): void;
  error(error: VoiceError, id: string): void;
}
interface Task {
  id: string;
  streamId?: string;
  replacedPlayingId?: string;
  text: string;
  queue?: string[];
  ended?: boolean;
  tone: VoiceTtsTone;
  speakerGender: VoiceSpeakerGender;
  state: "waiting" | "starting" | "synthesizing";
  playing: boolean;
  retried: boolean;
  odd?: number;
}

function request(id: string, event: number, req_params: object) {
  return packSessionFrame(event, id, {
    user: { uid: id },
    event,
    namespace: "BidirectionalTTS",
    req_params,
  });
}

function* sentences(text: string) {
  for (const line of text.trim().split(/(?<=[。！？；!?;])\s*|(?<=\.)\s+|\n+/u)) {
    const chars = Array.from(line.trim());
    for (let i = 0; i < chars.length; i += 180) yield chars.slice(i, i + 180).join("");
  }
}

export class VolcengineTtsClient {
  private socket?: VolcengineSocket;
  private connected = false;
  private task?: Task;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly config: StoredVoiceConfig,
    private readonly events: TtsEvents,
    private readonly socketFactory?: VoiceSocketFactory,
  ) {}

  isSpeaking(): boolean {
    return Boolean(this.task);
  }

  currentPlaybackId(): string | undefined {
    return this.task?.id;
  }

  currentStreamId(): string | undefined {
    return this.task?.streamId;
  }

  prewarm() {
    if (this.socket) return;
    this.socket = new VolcengineSocket({
      url: URL,
      config: this.config,
      includeAppId: true,
      socketFactory: this.socketFactory,
      resource: isDoubaoOfficialVoice(this.config.speaker) ? "seed-tts-2.0" : "seed-icl-2.0",
      firstPacket: packConnectionFrame(Event.StartConnection),
      onError: (error) => this.fail(error),
      onFrame: (frame) => {
        if (frame.event === Event.ConnectionStarted) {
          this.connected = true;
          this.startTask();
          return;
        }
        if (frame.event === Event.ConnectionFailed || frame.event === Event.ConnectionFinished)
          return this.fail(new VoiceError("connection_lost"));
        const task = this.task;
        if (!task || frame.id !== task.id) return;
        if (frame.kind === "audio") {
          if (task.state !== "synthesizing" || !frame.payload.length) return;
          this.watchTask();
          let pcm = frame.payload;
          if (task.odd !== undefined) {
            pcm = Buffer.concat([Buffer.from([task.odd]), pcm]);
            task.odd = undefined;
          }
          if (pcm.length % 2) {
            task.odd = pcm[pcm.length - 1];
            pcm = pcm.subarray(0, -1);
          }
          if (!pcm.length) return;
          if (!task.playing) {
            task.playing = true;
            task.replacedPlayingId = undefined;
            this.events.started(task.id);
          }
          this.events.audio(pcm);
        } else if (frame.event === Event.SessionStarted && task.state === "starting") {
          task.state = "synthesizing";
          const socket = this.socket;
          const items = task.streamId ? (task.queue ?? []) : Array.from(sentences(task.text));
          task.queue = undefined;
          for (const text of items) socket?.send(request(task.id, Event.TaskRequest, { text }));
          if (!task.streamId || task.ended) {
            socket?.send(packSessionFrame(Event.FinishSession, task.id));
          }
        } else if (frame.event === Event.SessionFinished) {
          clearTimeout(this.timer);
          this.task = undefined;
          this.events.finished(task.id);
        } else if (frame.event === Event.SessionFailed) this.fail(new VoiceError("upstream_error"));
      },
    });
  }

  speak(text: string, tone?: VoiceTtsTone, speakerGender = this.config.speakerGender) {
    if (!text.trim()) return;
    const prev = this.task;
    const replacedPlayingId = this.cancel() ? prev?.id : prev?.replacedPlayingId;
    this.task = {
      id: randomUUID(),
      replacedPlayingId,
      text,
      speakerGender,
      tone: tone ?? this.config.speechStyle,
      state: "waiting",
      playing: false,
      retried: false,
    };
    this.prewarm();
    this.startTask();
  }

  pushStream(
    streamId: string,
    chunk: string,
    final: boolean,
    tone?: VoiceTtsTone,
    speakerGender = this.config.speakerGender,
  ) {
    const pieces = chunk.trim() ? Array.from(sentences(chunk)) : [];
    const active = this.task;
    if (active && active.streamId === streamId) {
      if (active.ended) return;
      if (pieces.length) {
        if (!active.playing) active.text += chunk;
        if (active.state === "synthesizing") {
          this.watchTask();
          for (const text of pieces)
            this.socket?.send(request(active.id, Event.TaskRequest, { text }));
        } else {
          active.queue = [...(active.queue ?? []), ...pieces];
        }
      }
      if (final) {
        active.ended = true;
        if (active.state === "synthesizing") {
          this.socket?.send(packSessionFrame(Event.FinishSession, active.id));
        }
      }
      return;
    }
    if (!pieces.length) return;
    const prev = this.task;
    const replacedPlayingId = this.cancel() ? prev?.id : prev?.replacedPlayingId;
    this.task = {
      id: randomUUID(),
      streamId,
      replacedPlayingId,
      text: chunk,
      queue: pieces,
      ended: final,
      speakerGender,
      tone: tone ?? this.config.speechStyle,
      state: "waiting",
      playing: false,
      retried: false,
    };
    this.prewarm();
    this.startTask();
  }

  private startTask() {
    const task = this.task;
    if (!task || !this.connected || task.state !== "waiting") return;
    task.state = "starting";
    this.watchTask();
    const gender = resolveDoubaoSpeakerGender(this.config.speaker, task.speakerGender);
    const direction = task.tone === "natural" ? undefined : directions[task.tone];
    this.socket?.send(
      request(task.id, Event.StartSession, {
        speaker: this.config.speaker,
        audio_params: {
          format: "pcm",
          sample_rate: OUTPUT_SAMPLE_RATE,
          ...(direction && !isDoubaoOfficialVoice(this.config.speaker)
            ? { speech_rate: direction.rate }
            : {}),
        },
        ...(direction ? { additions: JSON.stringify({ context_texts: [direction[gender]] }) } : {}),
      }),
    );
  }

  private watchTask() {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.fail(new VoiceError("connection_lost", undefined, "tts_timeout")),
      20000,
    );
    this.timer.unref();
  }

  private fail(error: VoiceError) {
    const task = this.task;
    clearTimeout(this.timer);
    this.socket?.close();
    this.socket = undefined;
    this.connected = false;
    if (!task) return;
    // Replaying is safe only until the first complete PCM sample reaches the browser.
    if (!task.playing && !task.retried && error.code !== "auth_failed") {
      task.retried = true;
      task.state = "waiting";
      if (task.streamId && task.text.trim()) task.queue = Array.from(sentences(task.text));
      task.odd = undefined;
      this.prewarm();
      return;
    }
    this.task = undefined;
    if (task.replacedPlayingId) {
      this.events.finished(task.replacedPlayingId);
    }
    this.events.error(error, task.id);
  }

  cancel(playbackId?: string): boolean {
    const task = this.task;
    if (!task) return false;
    if (playbackId && task.id !== playbackId) return false;
    this.task = undefined;
    clearTimeout(this.timer);
    if (task.state !== "waiting") this.socket?.send(packSessionFrame(Event.CancelSession, task.id));
    return !!task.playing;
  }

  close() {
    this.cancel();
    this.socket?.close(this.connected ? packConnectionFrame(Event.FinishConnection) : undefined);
    this.socket = undefined;
    this.connected = false;
  }
}
