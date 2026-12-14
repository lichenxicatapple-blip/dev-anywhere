import type { StoredVoiceConfig } from "./config-store.js";
import { VoiceError } from "./voice-error.js";
import { VolcengineTtsClient, OUTPUT_SAMPLE_RATE } from "./volcengine-tts.js";
import type { VoiceSocketFactory } from "./volcengine-socket.js";

const SAMPLE_TEXT = "你好，豆包实时语音已就绪。";

export interface VoiceConfigTestResult {
  audio: Buffer;
  sampleRate: number;
  transcript: string;
}

export interface VoiceConfigTester {
  test: (config: StoredVoiceConfig, signal?: AbortSignal) => Promise<VoiceConfigTestResult>;
}

export function createDoubaoVoiceConfigTester(
  options: {
    socketFactory?: VoiceSocketFactory;
    timeoutMs?: number;
  } = {},
): VoiceConfigTester {
  return {
    async test(config, signal) {
      if (!config.appId || !config.accessToken) throw new VoiceError("not_configured");
      signal?.throwIfAborted();
      return new Promise<VoiceConfigTestResult>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        let settled = false;
        const timer = setTimeout(
          () => finish(new VoiceError("upstream_error", "豆包语音测试超时")),
          options.timeoutMs ?? 25000,
        );
        const cancel = () => finish(new VoiceError("connection_lost"));
        signal?.addEventListener("abort", cancel, { once: true });

        function finish(error?: unknown): void {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          client.close();
          if (error) reject(error);
          else if (bytes < 2 || bytes % 2 !== 0)
            reject(new VoiceError("upstream_error", "未收到完整的测试音频"));
          else
            resolve({
              audio: Buffer.concat(chunks),
              sampleRate: OUTPUT_SAMPLE_RATE,
              transcript: SAMPLE_TEXT,
            });
        }

        const client = new VolcengineTtsClient(
          config,
          {
            started() {},
            audio(chunk) {
              bytes += chunk.length;
              if (bytes > OUTPUT_SAMPLE_RATE * 2 * 30)
                return finish(new VoiceError("upstream_error", "测试音频过长"));
              chunks.push(chunk);
            },
            finished: () => finish(),
            error: finish,
          },
          options.socketFactory,
        );
        try {
          client.speak(SAMPLE_TEXT);
        } catch (error) {
          finish(error);
        }
      });
    },
  };
}
