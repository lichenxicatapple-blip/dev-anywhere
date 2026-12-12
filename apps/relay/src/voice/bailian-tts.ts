import { EventEmitter } from "node:events";
import { isQwenPlusVoice, QWEN_TTS_PLUS } from "@dev-anywhere/shared";
import { bailianTtsBaseUrl, type BailianRegion } from "./bailian-endpoints.js";

export interface BailianTtsConfig {
  apiKey: string;
  region: BailianRegion;
  model: string;
  voice: string;
  sampleRate: number;
}

export interface BailianTtsClient {
  on(event: "started" | "finished", handler: () => void): this;
  on(event: "audio", handler: (chunk: Buffer) => void): this;
  on(event: "error", handler: (error: Error) => void): this;
  on(event: "closed", handler: (code?: number, reason?: string) => void): this;
  speak(text: string): void;
  close(): void;
}

interface BailianTtsClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

const MAX_WAV_BYTES = 32 * 1024 * 1024;
export const TTS_TIMEOUT_MS = 60_000;

interface SynthesisResponse {
  code?: string;
  request_id?: string;
  output?: { audio?: { url?: string } };
}

// RIFF may contain metadata and padding before or after the audio.
function readPcm(wav: Buffer, sampleRate: number): Buffer {
  if (wav.toString("latin1", 0, 4) !== "RIFF" || wav.toString("latin1", 8, 12) !== "WAVE") {
    throw new Error("下载内容不是 WAV 音频");
  }
  // Qwen Plus can leave both streaming length placeholders in its 44-byte
  // header. Use the completed download's length only for this exact pair.
  const riffSize = wav.readUInt32LE(4);
  const streamingHeader =
    riffSize === 0x7fffffbf &&
    wav.length >= 44 &&
    wav.toString("latin1", 36, 40) === "data" &&
    wav.readUInt32LE(40) === 0x7fffff9b;
  const end = streamingHeader ? wav.length : riffSize + 8;
  if (end > wav.length) throw new Error("WAV 音频不完整");

  let formatFound = false;
  for (let offset = 12; offset + 8 <= end; ) {
    const tag = wav.toString("latin1", offset, offset + 4);
    const start = offset + 8;
    const size = streamingHeader && offset === 36 ? end - start : wav.readUInt32LE(offset + 4);
    if (start + size > end) throw new Error("WAV 音频不完整");
    if (tag === "fmt ") {
      if (
        size < 16 ||
        wav.readUInt16LE(start) !== 1 ||
        wav.readUInt16LE(start + 2) !== 1 ||
        wav.readUInt32LE(start + 4) !== sampleRate ||
        wav.readUInt16LE(start + 14) !== 16
      ) {
        throw new Error(`需要 ${sampleRate} Hz 单声道 16 位 PCM WAV 音频`);
      }
      formatFound = true;
    } else if (tag === "data" && formatFound && size > 0 && size % 2 === 0) {
      return wav.subarray(start, start + size);
    }
    offset = start + size + (size % 2);
  }
  throw new Error("WAV 缺少有效的 PCM 音频");
}

async function downloadWav(response: Response): Promise<Buffer> {
  if (!response.ok || !response.body) throw new Error(`音频下载失败 HTTP ${response.status}`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_WAV_BYTES) {
      await reader.cancel();
      throw new Error("WAV 音频过大");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}

class QwenTtsClient extends EventEmitter implements BailianTtsClient {
  private current?: AbortController;
  private closed = false;

  constructor(
    private readonly config: BailianTtsConfig,
    private readonly baseUrl?: string,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {
    super();
  }

  speak(text: string): void {
    if (this.closed) throw new Error("语音合成已关闭");
    if (this.current) throw new Error("正在合成语音");
    if (!text.trim()) throw new Error("待合成文本不能为空");
    if (this.config.model !== QWEN_TTS_PLUS || !isQwenPlusVoice(this.config.voice)) {
      throw new Error("Qwen Audio 3.1 TTS Plus 不支持这个音色，请重新选择音色");
    }

    this.current = new AbortController();
    const signal = AbortSignal.any([this.current.signal, AbortSignal.timeout(TTS_TIMEOUT_MS)]);
    this.emit("started");
    void this.synthesize(text, signal).then(
      (audio) => {
        if (this.closed) return;
        this.emit("audio", audio);
        this.current = undefined;
        if (!this.closed) this.emit("finished");
      },
      (error: unknown) => {
        this.current = undefined;
        if (this.closed) return;
        this.emit("error", signal.aborted ? new Error("Qwen 语音合成超时") : error);
      },
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.current?.abort();
    this.emit("closed");
  }

  private async synthesize(text: string, signal: AbortSignal): Promise<Buffer> {
    const { model, voice, sampleRate, region, apiKey } = this.config;
    const base = bailianTtsBaseUrl(region, this.baseUrl);
    const response = await this.fetchImpl(`${base}/services/audio/tts/SpeechSynthesizer`, {
      method: "POST",
      redirect: "error",
      signal,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        input: { text, voice, format: "wav", sample_rate: sampleRate },
      }),
    }).catch(() => {
      throw new Error("无法连接百炼语音合成服务");
    });
    const result = (await response.json().catch(() => null)) as SynthesisResponse | null;
    const requestId = result?.request_id ? ` (request_id=${result.request_id})` : "";
    const code = result?.code ? ` ${result.code}` : "";
    if (!response.ok) {
      throw new Error(`Qwen 语音合成失败 HTTP ${response.status}${code}${requestId}`);
    }

    const url = result?.output?.audio?.url;
    const audioUrl = typeof url === "string" ? URL.parse(url) : null;
    // Beijing may sign the OSS path using an HTTP URL. Keep the path and
    // signature intact and always download over TLS.
    if (audioUrl?.origin === "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com") {
      audioUrl.protocol = "https:";
    }
    if (!audioUrl || audioUrl.protocol !== "https:" || audioUrl.username || audioUrl.password) {
      throw new Error(`合成响应缺少 HTTPS 音频地址${code}${requestId}`);
    }
    // The signed URL is a separate request. Never send the DashScope key to storage.
    const audio = await this.fetchImpl(audioUrl.href, { signal, redirect: "error" }).catch(() => {
      throw new Error("音频下载失败" + requestId);
    });
    try {
      return readPcm(await downloadWav(audio), sampleRate);
    } catch (error) {
      if (error instanceof Error) error.message += requestId;
      throw error;
    }
  }
}

export function createBailianTtsClient(
  config: BailianTtsConfig,
  options: BailianTtsClientOptions = {},
): BailianTtsClient {
  return new QwenTtsClient(config, options.baseUrl, options.fetchImpl);
}
