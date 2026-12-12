import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { QWEN_TTS_PLUS, isQwenPlusVoice } from "@dev-anywhere/shared";
import { bailianTtsBaseUrl } from "./bailian-endpoints.js";
import {
  createBailianTtsClient,
  type BailianTtsClient,
  type BailianTtsConfig,
} from "./bailian-tts.js";

interface Options {
  baseUrl?: string;
  socketFactory?: (url: string, options: { headers: Record<string, string> }) => WebSocket;
  httpFallback?: () => BailianTtsClient;
}

// DashScope's inference WebSocket delivers raw PCM between task-started and
// task-finished. Only retry via the compatibility endpoint before the first sample.
export function createStreamingTtsClient(
  config: BailianTtsConfig,
  options: Options = {},
): BailianTtsClient {
  const base = new URL(bailianTtsBaseUrl(config.region, options.baseUrl));
  base.protocol = "wss:";
  base.pathname = base.pathname.replace(/\/api\/v1$/, "") + "/api-ws/v1/inference";
  const factory = options.socketFactory ?? ((url, init) => new WebSocket(url, init));
  const events = new EventEmitter();
  let closed = false;
  let cancel: (() => void) | undefined;
  return Object.assign(events, {
    close() {
      if (closed) return;
      closed = true;
      cancel?.();
      events.emit("closed");
    },
    speak(text: string) {
      if (closed) throw new Error("语音合成已关闭");
      if (cancel) throw new Error("正在合成语音");
      if (!text.trim()) throw new Error("待合成文本不能为空");
      if (config.model !== QWEN_TTS_PLUS || !isQwenPlusVoice(config.voice))
        throw new Error("请重新选择合成音色");
      const task_id = randomUUID();
      const ws = factory(base.href, { headers: { Authorization: "Bearer " + config.apiKey } });
      let started = false,
        delivered = false,
        ended = false;
      let tail: Buffer | undefined;
      let timeout: ReturnType<typeof setTimeout>;
      function stop() {
        ended = true;
        clearTimeout(timeout);
        cancel = undefined;
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
      }
      function fail(reason: string, allowFallback = true) {
        if (ended) return;
        stop();
        if (delivered || !allowFallback) {
          events.emit("error", new Error(reason));
          return;
        }
        const client =
          options.httpFallback?.() ?? createBailianTtsClient(config, { baseUrl: options.baseUrl });
        const dispose = () => {
          cancel = undefined;
          client.close();
        };
        cancel = dispose;
        client.on("audio", (chunk) => {
          if (cancel === dispose) events.emit("audio", chunk);
        });
        client.on("finished", () => {
          if (cancel === dispose) {
            dispose();
            events.emit("finished");
          }
        });
        client.on("error", (error) => {
          if (cancel === dispose) {
            dispose();
            events.emit("error", error);
          }
        });
        try {
          client.speak(text);
        } catch (err) {
          dispose();
          events.emit("error", err);
        }
      }
      function armTimeout() {
        clearTimeout(timeout);
        timeout = setTimeout(() => fail("实时语音合成超时"), delivered ? 15000 : 8000);
      }
      function send(action: string, payload: object) {
        ws.send(JSON.stringify({ header: { action, task_id, streaming: "duplex" }, payload }));
      }
      cancel = stop;
      armTimeout();
      ws.on("error", () => fail("实时语音连接失败"));
      ws.on("close", () => fail("实时语音连接中断"));
      ws.on("open", () => {
        if (ended) return;
        send("run-task", {
          task_group: "audio",
          task: "tts",
          function: "SpeechSynthesizer",
          model: config.model,
          parameters: {
            text_type: "PlainText",
            voice: config.voice,
            format: "pcm",
            sample_rate: config.sampleRate,
          },
          input: {},
        });
      });
      ws.on("message", (raw, binary) => {
        if (ended) return;
        if (binary) {
          if (!started) return;
          const data = Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.isBuffer(raw)
              ? raw
              : Buffer.from(raw);
          const pcm = tail ? Buffer.concat([tail, data]) : data;
          const aligned = pcm.length - (pcm.length % 2);
          tail = aligned === pcm.length ? undefined : pcm.subarray(aligned);
          if (aligned) {
            delivered = true;
            armTimeout();
            events.emit("audio", pcm.subarray(0, aligned));
          }
          return;
        }
        let header: { task_id?: string; event?: string; error_code?: string };
        try {
          header = JSON.parse(raw.toString())?.header;
        } catch {
          return fail("语音合成返回了无效响应");
        }
        if (header?.task_id !== task_id) return;
        if (header.event === "task-started" && !started) {
          started = true;
          // Limit individual continue-task frames without splitting a surrogate pair.
          const chars = Array.from(text);
          for (let i = 0; i < chars.length; i += 500)
            send("continue-task", { input: { text: chars.slice(i, i + 500).join("") } });
          send("finish-task", { input: {} });
        } else if (header.event === "task-finished") {
          if (!delivered || tail) return fail("语音合成未返回完整音频");
          stop();
          events.emit("finished");
        } else if (header.event === "task-failed") {
          const code = header.error_code;
          const invalid = code === "InvalidParameter" || code === "InvalidApiKey";
          fail(invalid ? "实时语音合成失败 " + code : "实时语音合成失败", !invalid);
        }
      });
      events.emit("started");
    },
  });
}
