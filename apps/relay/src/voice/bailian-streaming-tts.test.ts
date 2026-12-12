import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createStreamingTtsClient } from "./bailian-streaming-tts.js";
import type { BailianTtsConfig } from "./bailian-tts.js";
import type WebSocket from "ws";

const config: BailianTtsConfig = {
  region: "cn",
  apiKey: "test",
  model: "qwen-audio-3.1-tts-plus",
  voice: "qwen-audio-3.1-tts-plus-demo-123456",
  sampleRate: 24000,
};
function setup(params: Partial<BailianTtsConfig> = {}) {
  const socket = Object.assign(new EventEmitter(), {
    send: vi.fn(),
    terminate: vi.fn(),
    readyState: 1,
  });
  const factory = vi.fn((_url: string) => socket as unknown as WebSocket);
  const fallback = Object.assign(new EventEmitter(), { speak: vi.fn(), close: vi.fn() });
  const client = createStreamingTtsClient(
    { ...config, ...params },
    {
      socketFactory: factory,
      baseUrl: "https://space.cn-beijing.maas.aliyuncs.com/api/v1",
      httpFallback: () => fallback,
    },
  );
  const audio = vi.fn(),
    finished = vi.fn(),
    error = vi.fn();
  client.on("audio", audio);
  client.on("finished", finished);
  client.on("error", error);
  client.speak("第一句话。第二句话。");
  socket.emit("open");
  const sent = () => socket.send.mock.calls.map(([raw]) => JSON.parse(raw));
  const event = (event: string, task_id = sent()[0].header.task_id) =>
    socket.emit("message", Buffer.from(JSON.stringify({ header: { event, task_id } })), false);
  return { client, factory, socket, audio, finished, error, sent, event, fallback };
}
describe("real-time Qwen TTS", () => {
  it("streams PCM before task-finished, uses the workspace and keeps a cloned voice", () => {
    const { socket, audio, finished, factory, sent, event } = setup();
    expect(factory.mock.calls[0][0]).toBe(
      "wss://space.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference",
    );
    expect(sent()).toHaveLength(1);
    expect(sent()[0].payload).toMatchObject({
      model: config.model,
      task: "tts",
      function: "SpeechSynthesizer",
      parameters: { format: "pcm", sample_rate: 24000, voice: config.voice },
    });
    event("task-started", "stale");
    expect(sent()).toHaveLength(1);
    event("task-started");
    expect(sent().map((e) => e.header.action)).toEqual([
      "run-task",
      "continue-task",
      "finish-task",
    ]);
    expect(sent()[1].payload.input.text).toBe("第一句话。第二句话。");
    expect(new Set(sent().map((e) => e.header.task_id)).size).toBe(1);
    socket.emit("message", Buffer.from([1, 2, 3]), true);
    expect(audio).toHaveBeenCalledWith(Buffer.from([1, 2]));
    expect(finished).not.toHaveBeenCalled();
    socket.emit("message", Buffer.from([4]), true);
    expect(audio).toHaveBeenLastCalledWith(Buffer.from([3, 4]));
    event("task-finished");
    expect(finished).toHaveBeenCalledOnce();
  });
  it("uses the international endpoint with a system voice and ignores cancelled events", () => {
    const { client, factory, socket, finished, error, audio } = setup({
      region: "intl",
      voice: "longanlingxin_v3.1",
    });
    expect(factory.mock.calls[0][0]).toBe("wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference");
    client.close();
    socket.emit("message", Buffer.alloc(2), true);
    socket.emit("close");
    expect(audio).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
  it("falls back once before audio, never replays after audible output", () => {
    const a = setup();
    a.socket.emit("close");
    expect(a.fallback.speak).toHaveBeenCalledOnce();
    a.fallback.emit("audio", Buffer.alloc(2));
    a.fallback.emit("finished");
    expect(a.finished).toHaveBeenCalledOnce();
    a.client.close();
    const b = setup();
    b.event("task-started");
    b.socket.emit("message", Buffer.alloc(4), true);
    b.socket.emit("close");
    expect(b.fallback.speak).not.toHaveBeenCalled();
    expect(b.error).toHaveBeenCalledOnce();
  });
});
