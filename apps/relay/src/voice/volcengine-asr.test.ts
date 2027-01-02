import { EventEmitter } from "node:events";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type ClientOptions } from "ws";
import { createVoiceConfigStore } from "./config-store.js";
import { VolcengineAsrClient } from "./volcengine-asr.js";
import type { VoiceSocketFactory } from "./volcengine-socket.js";

class TestSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  send = vi.fn<(packet: Buffer, callback?: (error?: Error) => void) => void>();
  close() {
    this.readyState = WebSocket.CLOSED;
  }
  terminate() {
    this.close();
  }
  deny(code = 403) {
    this.emit("unexpected-response", { destroy: vi.fn() }, { statusCode: code, resume: vi.fn() });
  }
  ready() {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
    this.emit("message", Buffer.from([0x11, 0x90, 0x10, 0, 0, 0, 0, 2, 123, 125]));
  }
  result(
    utterances?: { text?: string; definite: boolean; additions?: Record<string, string> }[],
    text = "",
  ) {
    const body = Buffer.from(JSON.stringify({ result: { text, utterances } }));
    const header = Buffer.from([0x11, 0x90, 0x10, 0, 0, 0, 0, 0]);
    header.writeUInt32BE(body.length, 4);
    this.emit("message", Buffer.concat([header, body]));
  }
}

function fixture(appId: string, enableDdc?: boolean) {
  const sockets: TestSocket[] = [];
  const resources: string[] = [];
  const attempts: ClientOptions[] = [];
  const factory: VoiceSocketFactory = (_, options) => {
    attempts.push(options);
    resources.push(options.headers!["X-Api-Resource-Id"]);
    const socket = new TestSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  };
  const config = createVoiceConfigStore().readSecret({ appId, accessToken: "fixture" });
  const events = {
    onReady: vi.fn(),
    onResult: vi.fn(),
    onError: vi.fn(),
    onRawFrame: vi.fn(),
    onDefinite: vi.fn(),
  };
  const client = new VolcengineAsrClient(config, "s", events, {
    socketFactory: factory,
    enableDdc,
  });
  client.start();
  return { client, resources, sockets, events, attempts };
}

describe("SAUC transport", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());
  it("requests two-pass PCM and records the full raw payload even for repeated snapshots", () => {
    const {
      client,
      sockets: [ws],
      events,
    } = fixture("record");
    ws.ready();
    expect(JSON.parse(gunzipSync(ws.send.mock.calls[0][0].subarray(8)).toString())).toMatchObject({
      audio: { codec: "raw" },
      request: { enable_nonstream: true, enable_speaker_info: true },
    });
    const utterances = [{ text: "定稿。", definite: true, additions: { source: "two_pass" } }];
    ws.result(utterances, "定稿。");
    ws.result(utterances, "定稿。");
    expect(events.onRawFrame.mock.calls).toEqual(
      Array(2).fill([{ result: { text: "定稿。", utterances } }]),
    );
    expect(events.onDefinite).toHaveBeenCalledOnce();
    client.close();
  });

  it("retries once with a new connection ID at 4500ms and ignores the expired socket", () => {
    const { client, sockets, attempts, events } = fixture("timeout");
    sockets[0].readyState = WebSocket.OPEN;
    sockets[0].emit("open");
    vi.advanceTimersByTime(4499);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets[0].readyState).toBe(WebSocket.CLOSED);
    expect(attempts.map((o) => o.handshakeTimeout)).toEqual([3500, 3500]);
    expect(attempts[0].headers!["X-Api-Connect-Id"]).not.toBe(
      attempts[1].headers!["X-Api-Connect-Id"],
    );
    sockets[0].emit("error", new Error("late"));
    sockets[0].send.mock.calls[0][1]?.(new Error("late send failure"));
    sockets[0].result([{ text: "late", definite: true }]);
    sockets[0].emit("close", 1006);
    expect(events.onReady).not.toHaveBeenCalled();
    sockets[1].ready();
    expect(sockets[1].send.mock.calls[0][0]).toEqual(sockets[0].send.mock.calls[0][0]);
    vi.advanceTimersByTime(4500);
    expect(events.onReady).toHaveBeenCalledOnce();
    expect(events.onError).not.toHaveBeenCalled();
    client.close();
  });

  it.each(["error", "close", "timeout"])(
    "limits %s before acknowledgment to one retry",
    (failure) => {
      const { sockets, events } = fixture("retry-" + failure);
      for (let i = 0; i < 2; i++) {
        expect(events.onError).not.toHaveBeenCalled();
        if (failure === "timeout") vi.advanceTimersByTime(4500);
        else if (failure === "close") sockets[i].emit("close", 1006);
        else sockets[i].emit("error", new Error("transport"));
      }
      vi.advanceTimersByTime(10000);
      expect(sockets).toHaveLength(2);
      expect(events.onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: "connection_lost" }),
      );
    },
  );

  it.each(["auth", "provider", "closed", "confirmed"])("does not retry a %s socket", (reason) => {
    const { sockets, events, client } = fixture("terminal-" + reason);
    const [ws] = sockets;
    if (reason === "auth") ws.emit("close", 4403);
    if (reason === "provider")
      ws.emit("message", Buffer.from([0x11, 0xf0, 0, 0, 0, 0, 1, 244, 0, 0, 0, 1, 65]));
    if (reason === "closed") client.close();
    if (reason === "confirmed") ws.ready();
    ws.emit("close", 1006);
    vi.advanceTimersByTime(10000);
    expect(sockets).toHaveLength(1);
    expect(events.onError).toHaveBeenCalledTimes(reason === "closed" ? 0 : 1);
    if (reason === "auth") expect(events.onError.mock.calls[0][0].code).toBe("auth_failed");
    if (reason === "provider") expect(events.onError.mock.calls[0][0].reason).toBe("provider_500");
  });
  it("keeps the full tail when punctuation splits an interim sentence", () => {
    const {
      client,
      sockets: [ws],
      events,
    } = fixture("split");
    ws.ready();
    const full = "可以啊，把另外一个亮点也展开讲讲";
    const first = { text: "可以啊，把另外一个。", definite: true };
    const last = { text: "亮点也展开讲讲。", definite: false };
    ws.result([{ text: full, definite: false }]);
    ws.result([first, last]);
    ws.result([first, { ...last, definite: true }]);
    expect(events.onResult.mock.calls).toEqual([
      [full, false],
      [first.text, true],
      [last.text, false],
      [last.text, true],
    ]);
    client.close();
  });

  it("commits a burst once, suppresses replay and resets a shortened history", () => {
    const {
      client,
      sockets: [ws],
      events,
    } = fixture("burst");
    ws.ready();
    const pair = ["第一句。", "第二句。"].map((text) => ({ text, definite: true }));
    ws.result(pair);
    ws.result(pair);
    ws.result(undefined, "第一句。第二句。");
    ws.result([{ text: "新句。", definite: true }]);
    expect(events.onResult.mock.calls).toEqual([
      ["第一句。", true],
      ["第二句。", true],
      ["新句。", true],
    ]);
    client.close();
  });

  it("delivers newly finalized utterances atomically with speakerId and duration when onFinalBatch is set", () => {
    const sockets: TestSocket[] = [];
    const factory: VoiceSocketFactory = () => {
      const socket = new TestSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    };
    const config = createVoiceConfigStore().readSecret({ appId: "batch", accessToken: "fixture" });
    const onFinalBatch = vi.fn();
    const onResult = vi.fn();
    const client = new VolcengineAsrClient(
      config,
      "s",
      { onReady: vi.fn(), onResult, onFinalBatch, onError: vi.fn() },
      { socketFactory: factory },
    );
    client.start();
    sockets[0].ready();
    const body = Buffer.from(
      JSON.stringify({
        result: {
          utterances: [
            {
              text: "停。",
              definite: true,
              start_time: 100,
              end_time: 900,
              additions: { speaker_id: "2" },
            },
            {
              text: "那边走。",
              definite: true,
              start_time: 950,
              end_time: 2400,
              additions: { speaker_id: "1" },
            },
          ],
        },
      }),
    );
    const header = Buffer.from([0x11, 0x90, 0x10, 0, 0, 0, 0, 0]);
    header.writeUInt32BE(body.length, 4);
    sockets[0].emit("message", Buffer.concat([header, body]));
    expect(onFinalBatch).toHaveBeenCalledExactlyOnceWith([
      { text: "停。", speakerId: "2", startTime: 100, endTime: 900, durationMs: 800 },
      { text: "那边走。", speakerId: "1", startTime: 950, endTime: 2400, durationMs: 1450 },
    ]);
    expect(onResult).not.toHaveBeenCalled();
    client.close();
  });

  it("shows out-of-order final pieces in the interim tail until the gap closes", () => {
    const {
      client,
      sockets: [ws],
      events,
    } = fixture("gap");
    ws.ready();
    const last = { text: "后半句。", definite: true };
    ws.result([{ text: "前半句，", definite: false }, last]);
    ws.result([{ text: "前半句，", definite: true }, last]);
    expect(events.onResult.mock.calls).toEqual([
      ["前半句，后半句。", false],
      ["前半句，", true],
      ["后半句。", true],
    ]);
    client.close();
  });

  it("sends silence every 200ms until the tail finalizes, then returns to 5s", () => {
    const {
      client,
      sockets: [ws],
    } = fixture("stalled");
    ws.ready();
    ws.result(undefined, " 等一下 ");
    vi.advanceTimersByTime(199);
    expect(ws.send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(201);
    expect(ws.send).toHaveBeenCalledTimes(3);
    for (const [packet] of ws.send.mock.calls.slice(1))
      expect(gunzipSync(packet.subarray(8))).toEqual(Buffer.alloc(3200));
    ws.result([{ text: "等一下。", definite: true }]);
    vi.advanceTimersByTime(4999);
    expect(ws.send).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    expect(ws.send).toHaveBeenCalledTimes(4);
    client.close();
  });

  it.each([false, true])(
    "honors two_pass_empty and genuine final speech with enableDdc=%s",
    (enableDdc) => {
      const { client, sockets, events } = fixture("two-pass-" + enableDdc, enableDdc);
      const [ws] = sockets;
      ws.ready();
      const prior = { text: "前一句。", definite: true };
      ws.result([prior]);
      events.onResult.mockClear();
      for (const text of ["呃", " 嗯 ", ""]) {
        ws.result([prior, { text, definite: false, additions: { source: "stream" } }]);
      }
      const final = { definite: true, additions: { source: "two_pass", two_pass_empty: "true" } };
      ws.result([prior, final]);
      ws.result([prior, final]);
      ws.result([prior, final, { text: "嗯", definite: true, additions: { source: "two_pass" } }]);
      expect(events.onResult.mock.calls).toEqual([
        ["呃", false],
        ["嗯", false],
        ["", true],
        ["嗯", true],
      ]);
      client.close();
    },
  );

  it("forwards an empty definite DDC frame after an interim filler", () => {
    const { client, sockets, events } = fixture("ddc");
    sockets[0].ready();
    for (const [text, definite] of [
      ["嗯", false],
      ["", false],
      ["", true],
    ] as const) {
      sockets[0].result([{ text, definite }], text);
    }
    expect(events.onResult.mock.calls).toEqual([
      ["嗯", false],
      ["", true],
    ]);
    expect(events.onDefinite).toHaveBeenCalledOnce();
    client.close();
  });
  it("falls back on HTTP 403 in order and caches only the resource that acknowledges startup", () => {
    const { client, resources, sockets, events } = fixture("fallback");
    for (let i = 0; i < 3; i++) sockets[i].deny();
    expect(resources).toEqual([
      "volc.seedasr.sauc.duration",
      "volc.seedasr.sauc.concurrent",
      "volc.bigasr.sauc.duration",
      "volc.bigasr.sauc.concurrent",
    ]);
    sockets[3].ready();
    expect(events.onError).not.toHaveBeenCalled();
    expect(events.onReady).toHaveBeenCalledOnce();
    client.close();
    const next = fixture("fallback");
    expect(next.resources).toEqual(["volc.bigasr.sauc.concurrent"]);
    next.client.close();
  });
  it.each([400, 401, 403])(
    "reports HTTP %d without retrying other failure types or leaking credentials",
    (code) => {
      const { events, sockets } = fixture("denied-" + code);
      for (const socket of sockets) socket.deny(code);
      expect(sockets).toHaveLength(code === 403 ? 4 : 1);
      expect(events.onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: code === 400 ? "upstream_error" : "auth_failed" }),
      );
    },
  );
  it("batches 20ms samples, flushes a short tail, keeps idle connections alive and ends with 0x22", () => {
    const { client, sockets } = fixture("timing");
    const ws = sockets[0];
    ws.ready();
    const audio = (i: number) => gunzipSync(ws.send.mock.calls[i][0].subarray(8));
    for (let i = 0; i < 4; i++) client.sendPcm(Buffer.alloc(640, i));
    expect(ws.send).toHaveBeenCalledTimes(1);
    client.sendPcm(Buffer.alloc(640, 4));
    expect(audio(1)).toEqual(Buffer.concat([0, 1, 2, 3, 4].map((i) => Buffer.alloc(640, i))));
    client.sendPcm(Buffer.alloc(3240, 8));
    expect(audio(2)).toEqual(Buffer.alloc(3200, 8));
    vi.advanceTimersByTime(99);
    expect(ws.send).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    expect(audio(3)).toEqual(Buffer.alloc(40, 8));
    vi.advanceTimersByTime(5000);
    expect(audio(4)).toEqual(Buffer.alloc(3200));
    client.sendPcm(Buffer.from([1, 2]));
    client.close();
    client.sendPcm(Buffer.alloc(3200, 3));
    expect(audio(5)).toEqual(Buffer.from([1, 2]));
    expect(ws.send.mock.calls[5][0].subarray(0, 4)).toEqual(Buffer.from([0x11, 0x22, 1, 0]));
    vi.advanceTimersByTime(15000);
    expect(ws.send).toHaveBeenCalledTimes(6);
  });
});
