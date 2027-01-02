import { DOUBAO_DEFAULT_RESOURCE_ID } from "@dev-anywhere/shared";
import type { StoredVoiceConfig } from "./config-store.js";
import { VoiceError } from "./voice-error.js";
import { packAsrFrame } from "./volcengine-protocol.js";
import { VolcengineSocket, type VoiceSocketFactory } from "./volcengine-socket.js";

const URL = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";
const RESOURCES = [
  DOUBAO_DEFAULT_RESOURCE_ID,
  "volc.seedasr.sauc.concurrent",
  "volc.bigasr.sauc.duration",
  "volc.bigasr.sauc.concurrent",
];
const granted = new Map<string, string>();
const SILENCE = Buffer.alloc(3200);

interface AsrUtterance {
  text?: string;
  definite?: boolean;
  start_time?: number;
  end_time?: number;
  additions?: { speaker_id?: unknown };
}

export interface AsrFinalUtterance {
  text: string;
  speakerId?: string;
  startTime?: number;
  endTime?: number;
  durationMs?: number;
}

function readSpeakerId(utterance: AsrUtterance): string | undefined {
  const raw = utterance.additions?.speaker_id;
  if (typeof raw === "string" || typeof raw === "number") {
    const trimmed = String(raw).trim();
    return trimmed || undefined;
  }
  return undefined;
}

function toFinalUtterance(part: AsrUtterance): AsrFinalUtterance {
  const speakerId = readSpeakerId(part);
  const startTime =
    typeof part.start_time === "number" && Number.isFinite(part.start_time)
      ? part.start_time
      : undefined;
  const endTime =
    typeof part.end_time === "number" && Number.isFinite(part.end_time) ? part.end_time : undefined;
  const durationMs =
    startTime !== undefined && endTime !== undefined && endTime >= startTime
      ? endTime - startTime
      : undefined;
  return {
    text: part.text?.trim() ?? "",
    ...(speakerId ? { speakerId } : {}),
    ...(startTime !== undefined ? { startTime } : {}),
    ...(endTime !== undefined ? { endTime } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

interface AsrEvents {
  onReady(): void;
  onResult(text: string, definite: boolean): void;
  onFinalBatch?(batch: AsrFinalUtterance[]): void;
  onRawFrame?(payload: Record<string, unknown>): void;
  onDefinite?(): void;
  onError(error: VoiceError): void;
}

export class VolcengineAsrClient {
  private socket?: VolcengineSocket;
  private readonly socketFactory?: VoiceSocketFactory;
  private readonly resources: string[];
  private readonly packet: Buffer;
  private ready = false;
  private committed = 0;
  private hasInterim = false;
  private pcm = Buffer.alloc(SILENCE.length);
  private used = 0;
  private flushTimer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private readonly cacheKey: string;

  constructor(
    private readonly config: StoredVoiceConfig,
    sessionId: string,
    private readonly events: AsrEvents,
    {
      socketFactory,
      enableDdc = true,
    }: { socketFactory?: VoiceSocketFactory; enableDdc?: boolean } = {},
  ) {
    this.socketFactory = socketFactory;
    this.cacheKey = config.appId + ":" + config.resourceId;
    this.resources = [
      ...new Set([
        granted.get(this.cacheKey) ?? config.resourceId,
        config.resourceId,
        ...RESOURCES,
      ]),
    ];
    this.packet = packAsrFrame({
      user: { uid: sessionId },
      audio: { format: "pcm", codec: "raw", rate: 16000, bits: 16, channel: 1 },
      request: {
        model_name: "bigmodel",
        enable_nonstream: true,
        enable_itn: true,
        enable_punc: true,
        enable_ddc: enableDdc,
        result_type: "full",
        show_utterances: true,
        enable_speaker_info: true,
        end_window_size: 800,
      },
    });
  }

  start() {
    const resource = this.resources.shift()!;
    this.socket = new VolcengineSocket({
      config: this.config,
      url: URL,
      resource,
      firstPacket: this.packet,
      socketFactory: this.socketFactory,
      onError: (error) => {
        this.socket = undefined;
        if (!this.ready && error.reason === "http_403" && this.resources.length) {
          this.start();
          return;
        }
        this.close();
        this.events.onError(error);
      },
      onFrame: (frame) => {
        if (frame.kind !== "event" || frame.event !== 0) throw new VoiceError("upstream_error");
        if (!this.ready) {
          this.ready = true;
          granted.set(this.cacheKey, resource);
          this.armKeepalive();
          this.events.onReady();
        }
        const result = frame.payload.result as
          | { text?: string; utterances?: AsrUtterance[] }
          | undefined;
        if (result) this.events.onRawFrame?.(frame.payload);
        const utterances = result?.utterances;
        const hadInterim = this.hasInterim;
        let interim = "";
        if (Array.isArray(utterances) && utterances.length < this.committed) {
          this.committed = 0;
        }
        if (Array.isArray(utterances) && utterances.length) {
          // Full snapshots repeat the finalized prefix. Never skip a gap in that prefix.
          const finalized: AsrFinalUtterance[] = [];
          while (this.committed < utterances.length && utterances[this.committed]?.definite) {
            const part = utterances[this.committed];
            this.committed++;
            finalized.push(toFinalUtterance(part));
          }
          if (finalized.length) {
            if (this.events.onFinalBatch) {
              this.events.onDefinite?.();
              this.hasInterim = false;
              this.events.onFinalBatch(finalized);
            } else {
              for (const item of finalized) {
                this.events.onDefinite?.();
                if (item.text || this.hasInterim) {
                  this.hasInterim = false;
                  this.events.onResult(item.text, true);
                }
              }
            }
          }
          for (let i = this.committed; i < utterances.length; i++) {
            const text = utterances[i]?.text?.trim();
            if (text) interim += text;
          }
        } else if (!this.committed && typeof result?.text === "string") {
          interim = result.text.trim();
        }
        if (interim) {
          this.hasInterim = true;
          this.events.onResult(interim, false);
        }
        if (this.hasInterim !== hadInterim) this.armKeepalive();
      },
    });
  }

  sendPcm(data: Buffer) {
    if (!this.ready || !data.length) return;
    let offset = 0;
    while (offset < data.length) {
      const n = data.copy(this.pcm, this.used, offset);
      this.used += n;
      offset += n;
      if (this.used === this.pcm.length) this.flush();
    }
    if (this.used && !this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 100);
  }

  private armKeepalive() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => {
        if (!this.ready) return;
        if (this.used) this.flush();
        else {
          this.socket?.send(packAsrFrame(SILENCE));
          this.armKeepalive();
        }
      },
      this.hasInterim ? 200 : 5000,
    );
    this.idleTimer.unref();
  }

  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const packet = packAsrFrame(this.pcm.subarray(0, this.used));
    this.used = 0;
    this.socket?.send(packet);
    if (this.ready) this.armKeepalive();
  }

  close() {
    clearTimeout(this.flushTimer);
    clearTimeout(this.idleTimer);
    this.socket?.close(
      this.ready ? packAsrFrame(this.pcm.subarray(0, this.used), true) : undefined,
    );
    this.socket = undefined;
    this.ready = false;
    this.used = 0;
  }
}
