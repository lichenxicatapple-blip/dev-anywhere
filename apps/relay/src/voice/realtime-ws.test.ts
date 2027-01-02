import { EventEmitter } from "node:events";
import { gunzipSync } from "node:zlib";
import type {
  VoiceIdleTimeoutMinutes,
  VoiceRealtimeClientMessage,
  VoiceRealtimeServerMessage,
} from "@dev-anywhere/shared";
import { createLogger } from "@dev-anywhere/shared/logger";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { ArkCleaner } from "./ark-cleaner.js";
import { createVoiceConfigStore } from "./config-store.js";
import { createDoubaoVoiceProvider } from "./provider.js";
import { handleVoiceRealtimeConnection } from "./realtime-ws.js";
import { packAsrFrame, packSessionFrame, VolcengineEvent } from "./volcengine-protocol.js";

const minute = 60_000;
const logger = createLogger({ name: "test", silent: true });
const start = { type: "start", sessionId: "fixture" } as const;
const idle = { type: "session_context", agentBusy: false, pendingApproval: null } as const;

// Keep the real SAUC and TTS clients (including their own timers), replacing only the wire.
class Socket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  send = vi.fn<(packet: Buffer | string) => void>();
  close = vi.fn((_code?: number, _reason?: string) => {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  });
  terminate = this.close;

  asr(text?: string, definite = false) {
    const frame = packAsrFrame(
      text === undefined ? {} : { result: { utterances: [{ text, definite }] } },
    );
    frame[1] = 0x90;
    this.emit("message", frame);
  }

  tts(event: number, id = "connection") {
    const frame = packSessionFrame(event, id);
    frame[1] = 0x94;
    this.emit("message", frame);
  }
}

function fixture(minutes: VoiceIdleTimeoutMinutes = 5, ready = true, ark = false) {
  const client = new Socket();
  const asrs: Socket[] = [];
  const synths: Socket[] = [];
  const store = createVoiceConfigStore({
    environmentAppId: "fixture",
    environmentAccessToken: "fixture",
    ...(ark
      ? { environmentOpenApiAccessKeyId: "fixture", environmentOpenApiSecretKey: "fixture" }
      : {}),
    defaults: { idleTimeoutMinutes: minutes },
  });
  const provider = createDoubaoVoiceProvider({
    socketFactory(url) {
      const socket = new Socket();
      (url.includes("/sauc/") ? asrs : synths).push(socket);
      return socket as unknown as WebSocket;
    },
  });
  handleVoiceRealtimeConnection(client as unknown as WebSocket, store, logger, provider);
  const send = (msg: VoiceRealtimeClientMessage | Buffer) =>
    client.emit(
      "message",
      Buffer.isBuffer(msg) ? msg : Buffer.from(JSON.stringify(msg)),
      Buffer.isBuffer(msg),
    );
  const messages = (): VoiceRealtimeServerMessage[] =>
    client.send.mock.calls.map(([raw]) => JSON.parse(raw.toString()));
  send(start);
  const asr = asrs[0];
  const tts = synths[0];
  tts.emit("open");
  tts.tts(VolcengineEvent.ConnectionStarted);
  asr.emit("open");
  if (ready) asr.asr();

  function expectEndIn(ms: number) {
    vi.advanceTimersByTime(ms - 1);
    expect(client.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(messages().at(-1)).toEqual({
      type: "session_ended",
      reason: "idle_timeout",
      idleMinutes: minutes,
    });
    expect(client.close).toHaveBeenCalledExactlyOnceWith(1000, "idle_timeout");
    for (const upstream of [...asrs, ...synths]) expect(upstream.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  }
  return { client, send, messages, asr, asrs, tts, store, expectEndIn };
}

describe("Voice Pilot idle expiry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("ignores PCM, empty ASR frames, repeated context and unanswered approvals", () => {
    const { send, asr, expectEndIn } = fixture();
    for (let i = 0; i < 299; i++) {
      vi.advanceTimersByTime(1000);
      send(Buffer.alloc(3200));
      asr.asr("   ", true);
      send({ ...idle, pendingApproval: "请确认" });
    }
    expectEndIn(1000);
  });

  it("starts a full window at ready, keeping the timeout selected at start", () => {
    const { store, asr, expectEndIn } = fixture(10, false);
    vi.advanceTimersByTime(3000);
    asr.asr();
    store.update({ idleTimeoutMinutes: 0 });
    expectEndIn(10 * minute);
  });

  it.each(["flush_pending", "discard_pending"] as const)("resets the deadline for %s", (type) => {
    const { send, expectEndIn } = fixture();
    vi.advanceTimersByTime(5 * minute - 1);
    send({ type });
    expectEndIn(5 * minute);
  });

  it("times from non-empty recognition without extending for repeated final snapshots or local settling", async () => {
    const { asr, expectEndIn } = fixture();
    vi.advanceTimersByTime(4 * minute);
    asr.asr("你好", true);
    await vi.advanceTimersByTimeAsync(1200);
    asr.asr("你好", true);
    expectEndIn(5 * minute - 1200);
  });

  it("holds for speech, then counts from completion of transcript cleanup", async () => {
    vi.spyOn(ArkCleaner.prototype, "prewarm").mockImplementation(() => {});
    let release!: () => void;
    const clean = vi.spyOn(ArkCleaner.prototype, "cleanDetailed").mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ action: { kind: "chat" }, status: "ok" });
        }),
    );
    const { asr, client, expectEndIn } = fixture(5, true, true);
    vi.advanceTimersByTime(5 * minute - 1);
    asr.asr("有语音");
    vi.advanceTimersByTime(6 * minute);
    expect(client.close).not.toHaveBeenCalled();
    asr.asr("有语音", true);
    vi.advanceTimersByTime(6 * minute);
    expect(clean).toHaveBeenCalledOnce();
    expect(client.close).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expectEndIn(5 * minute);
  });

  it("waits until both the agent and browser playback are idle", () => {
    const { send, expectEndIn } = fixture();
    vi.advanceTimersByTime(4 * minute);
    send({ ...idle, agentBusy: true });
    vi.advanceTimersByTime(10 * minute);
    send({ ...idle, agentBusy: true, ttsPlaying: true });
    send({ ...idle, ttsPlaying: true });
    vi.advanceTimersByTime(6 * minute);
    send(idle);
    expectEndIn(5 * minute);
  });

  it("counts from synthesis completion even when the speaker hasn't yet played a sample", () => {
    const { send, tts, expectEndIn } = fixture();
    vi.advanceTimersByTime(5 * minute - 1);
    send({ type: "speak_text", content: "新的回复" });
    const request = tts.send.mock.calls.at(-1)![0] as Buffer;
    const id = request.toString("utf8", 12, 12 + request.readUInt32BE(8));
    vi.advanceTimersByTime(3000);
    tts.tts(VolcengineEvent.SessionFinished, id);
    expectEndIn(5 * minute);
  });

  it("closes ASR immediately and times out even with stale busy flags on pause", () => {
    const { send, asr, expectEndIn } = fixture();
    vi.advanceTimersByTime(3 * minute);
    send({ ...idle, agentBusy: true, ttsPlaying: true });
    send({ type: "pause" });
    expect(asr.close).toHaveBeenCalledOnce();
    const writes = asr.send.mock.calls.length;
    vi.advanceTimersByTime(minute);
    send(Buffer.alloc(3200));
    send(idle);
    expect(asr.send).toHaveBeenCalledTimes(writes);
    expectEndIn(4 * minute);
  });

  it("drops buffered PCM and ignores retired ready/result/error events during resume", () => {
    const { send, asr, asrs, messages, expectEndIn } = fixture(5, false);
    send(Buffer.alloc(3200, 1));
    send({ type: "pause" });
    vi.advanceTimersByTime(4 * minute);
    send({ type: "resume" });
    send({ type: "resume" });
    expect(asrs).toHaveLength(2);
    const next = asrs[1];
    next.emit("open");
    send(Buffer.alloc(3200, 2));
    asr.asr("旧语音", true);
    asr.emit("error", new Error("late"));
    expect(messages().filter((m) => m.type !== "speaker_state")).toEqual([]);
    expect(next.send).toHaveBeenCalledOnce();
    next.asr();
    expect(messages().filter((m) => m.type !== "speaker_state")).toMatchObject([
      { type: "ready", asrEpoch: 2 },
    ]);
    expect(next.send).toHaveBeenCalledTimes(2);
    expect(gunzipSync((next.send.mock.calls[1][0] as Buffer).subarray(8))).toEqual(
      Buffer.alloc(3200, 2),
    );
    expectEndIn(5 * minute);
  });

  it("disables expiry for zero but still closes ASR when paused", () => {
    const { client, send, asr } = fixture(0);
    vi.advanceTimersByTime(60 * minute);
    send({ type: "pause" });
    expect(asr.close).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60 * minute);
    expect(client.close).not.toHaveBeenCalled();
    send({ type: "stop" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels old deadlines on a new dialogue and on disconnect", () => {
    const { client, send } = fixture();
    vi.advanceTimersByTime(5 * minute - 1);
    send(start);
    vi.advanceTimersByTime(1);
    expect(client.close).not.toHaveBeenCalled();
    client.emit("close");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("streams incremental speak_stream chunks in one TTS session and ignores late canceled chunks", () => {
    const { send, tts } = fixture();
    const sentEvents = () =>
      tts.send.mock.calls.map(([buf]) => {
        const b = buf as Buffer;
        return b.readInt32BE(4);
      });
    send({ type: "speak_stream", streamId: "st-1", chunk: "第一句。", final: false });
    const startReq = tts.send.mock.calls.at(-1)![0] as Buffer;
    const sessionId = startReq.toString("utf8", 12, 12 + startReq.readUInt32BE(8));
    tts.tts(VolcengineEvent.SessionStarted, sessionId);
    expect(sentEvents()).toContain(VolcengineEvent.TaskRequest);
    expect(sentEvents()).not.toContain(VolcengineEvent.FinishSession);

    const beforeSecond = tts.send.mock.calls.length;
    send({ type: "speak_stream", streamId: "st-1", chunk: "第二句。", final: false });
    expect(tts.send.mock.calls.length).toBe(beforeSecond + 1);
    expect((tts.send.mock.calls.at(-1)![0] as Buffer).readInt32BE(4)).toBe(
      VolcengineEvent.TaskRequest,
    );

    send({ type: "speak_stream", streamId: "st-1", chunk: "收尾。", final: true });
    expect(sentEvents()).toContain(VolcengineEvent.FinishSession);

    send({ type: "speak_stream", streamId: "st-2", chunk: "会被打断。", final: false });
    send({ type: "stop_playback" });
    const afterStop = tts.send.mock.calls.length;
    send({ type: "speak_stream", streamId: "st-2", chunk: "迟到的句子。", final: false });
    expect(tts.send.mock.calls.length).toBe(afterStop);
  });
});
