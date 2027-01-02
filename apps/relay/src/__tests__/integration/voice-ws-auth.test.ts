import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DOUBAO_DEFAULT_SPEAKER,
  RELAY_CONTROL_PROTOCOL_VERSION,
  VoiceRealtimeServerMessageSchema,
  type VoiceRealtimeServerMessage,
} from "@dev-anywhere/shared";
import { createLogger } from "@dev-anywhere/shared/logger";
import { createRelayServer, type RelayServer } from "#src/server.js";
import { getPort, waitForMessageType, waitForOpen } from "../helpers.js";
import { browser } from "../identity-helpers.js";
import { startVoiceUpstream, syncSocket } from "../voice-upstream.js";

const logger = createLogger({ name: "test", silent: true });
const origin = "https://app.example.test";
const start = { type: "start", sessionId: "test-session", sessionTitle: "开发任务" };

describe("voice websocket endpoints", () => {
  let relay: RelayServer;
  let upstream: Awaited<ReturnType<typeof startVoiceUpstream>>;
  let ws: WebSocket;
  let cookie: string;
  const received: (VoiceRealtimeServerMessage | Buffer)[] = [];

  async function listen(configured = true, voiceFetchImpl?: typeof fetch, dataDir?: string) {
    relay = createRelayServer({
      logger,
      dataDir,
      clientToken: "test-client",
      allowedOrigins: [origin],
      voiceAppId: configured ? "demo" : undefined,
      voiceAccessToken: configured ? "test-only-token" : undefined,
      voiceOpenApiAccessKeyId: voiceFetchImpl ? randomUUID() : undefined,
      voiceOpenApiSecretKey: voiceFetchImpl ? "test-only-signature" : undefined,
      voiceFetchImpl,
      voiceSocketFactory: upstream.factory,
    });
    await new Promise<void>((resolve) => relay.httpServer.listen(0, "127.0.0.1", resolve));
    cookie = (await browser("http://127.0.0.1:" + getPort(relay), "test-client", undefined, true))
      .cookie;
  }

  function open(path: string, session = cookie, requestOrigin = origin) {
    return new WebSocket("ws://127.0.0.1:" + getPort(relay) + path, {
      origin: requestOrigin,
      headers: { host: "app.example.test", "x-forwarded-proto": "https", cookie: session },
    });
  }

  async function connect(path = "/voice/realtime") {
    ws = open(path);
    await waitForOpen(ws);
    ws.on("message", (bytes: Buffer, binary) => {
      received.push(
        binary ? bytes : VoiceRealtimeServerMessageSchema.parse(JSON.parse(bytes.toString())),
      );
    });
  }

  function send(data: object): void {
    ws.send(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }

  async function ready(path?: string) {
    await connect(path);
    const pending = waitForMessageType(ws, "ready");
    send(start);
    await pending;
    return upstream.recognizers[0];
  }

  beforeEach(async () => {
    received.length = 0;
    upstream = await startVoiceUpstream();
    await listen();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await relay.close();
    await upstream.close();
  });

  it.each(["/voice/realtime", "/voice/asr"])(
    "requires a session and Origin for %s and disables deflate",
    async (path) => {
      await expect(waitForOpen(open(path, ""))).rejects.toThrow(/401/);
      await expect(waitForOpen(open(path, "wrong"))).rejects.toThrow(/401/);
      await expect(waitForOpen(open(path, cookie, "https://wrong.example"))).rejects.toThrow(/403/);
      await ready(path);
      expect(ws.extensions).toBe("");
      expect(received).toEqual([
        { type: "speaker_state", asrEpoch: 1, locked: false },
        {
          type: "ready",
          dialogId: expect.any(String),
          speaker: DOUBAO_DEFAULT_SPEAKER,
          asrEpoch: 1,
        },
      ]);
    },
  );

  it("does not serve speaker samples or upgrade removed endpoints", async () => {
    for (const path of ["/voice/tts", "/voice/speaker"]) {
      await expect(waitForOpen(open(path))).rejects.toThrow();
    }
    const res = await fetch("http://127.0.0.1:" + getPort(relay) + "/voice/reference/removed.wav");
    expect(res.status).toBe(404);
  });

  it("rejects incomplete credentials locally", async () => {
    await relay.close();
    await listen(false);
    await connect();
    send(start);
    await syncSocket(ws);
    expect(received).toMatchObject([
      { type: "error", errorCode: "not_configured", recoverable: false },
    ]);
    expect(upstream.connections).toHaveLength(0);
  });

  it("starts SAUC without waiting for synthesis, buffers input during handshake and flushes a held statement exactly once", async () => {
    await connect();
    ws.send("invalid JSON");
    send(start);
    for (let i = 0; i < 5; i++) send(Buffer.alloc(640, i));
    await vi.waitFor(() => expect(upstream.recognizers[0]?.frames).toHaveLength(2));
    const asr = upstream.recognizers[0];
    expect(upstream.connections[0]).toMatchObject({
      url: "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async",
      options: { perMessageDeflate: false, handshakeTimeout: 3500 },
    });
    expect(asr.headers).toMatchObject({
      "x-api-app-key": "demo",
      "x-api-access-key": "test-only-token",
      "x-api-resource-id": "volc.seedasr.sauc.duration",
      "x-api-connect-id": expect.stringMatching(/^[a-f0-9-]{36}$/),
    });
    expect(asr.frames[0]).toEqual({
      header: [0x11, 0x10, 0x11, 0],
      body: {
        user: { uid: start.sessionId },
        audio: { format: "pcm", codec: "raw", rate: 16000, bits: 16, channel: 1 },
        request: {
          model_name: "bigmodel",
          enable_nonstream: true,
          enable_itn: true,
          enable_punc: true,
          enable_ddc: true,
          result_type: "full",
          show_utterances: true,
          enable_speaker_info: true,
          end_window_size: 800,
        },
      },
    });
    expect(asr.frames[1]).toEqual({
      header: [0x11, 0x20, 0x01, 0],
      body: Buffer.concat([0, 1, 2, 3, 4].map((i) => Buffer.alloc(640, i))),
    });
    const rawTranscript = "我就感觉好像第一步就没有说的特别的清楚，就是我就不是特别懂。";
    asr.result("  ", false);
    asr.respond({ result: { text: "我就感觉" } });
    asr.result(rawTranscript, true);
    await vi.waitFor(() =>
      expect(
        received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state").length,
      ).toBeGreaterThanOrEqual(6),
    );
    const questionId = expect.any(String);
    expect(
      received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state").slice(1, 6),
    ).toEqual([
      { type: "user_speech_started", questionId, interrupted: false },
      { type: "user_transcript", questionId, text: "我就感觉", final: false },
      { type: "user_transcript", questionId, text: rawTranscript, final: true },
      { type: "user_speech_ended", questionId },
      { type: "copilot_action", questionId, action: { kind: "chat" } },
    ]);
    send({ type: "flush_pending" });
    send({ type: "flush_pending" });
    await syncSocket(ws);
    await vi.waitFor(() =>
      expect(
        received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state"),
      ).toHaveLength(7),
    );
    expect(received.at(-1)).toMatchObject({
      type: "copilot_action",
      questionId,
      replyId: expect.any(String),
      action: { kind: "dispatch", rawTranscript, text: rawTranscript },
    });
    expect(upstream.synthesizers[0].frames.map((f) => f.event)).toEqual([1]);
  });

  it("removes old diagnostics on startup and leaves unrelated files alone", async ({
    onTestFinished,
  }) => {
    vi.stubEnv("RELAY_VOICE_DIAGNOSTICS", undefined);
    await relay.close();
    const dir = mkdtempSync(join(tmpdir(), "relay-private-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "voice-captures"));
    for (const file of [
      "voice-captures/old.wav",
      "voice-captures/old.frames.ndjson",
      "voice-turns.ndjson",
      "voice-turns.ndjson.1",
      "unrelated",
    ]) {
      writeFileSync(join(dir, file), "private");
    }
    await listen(true, undefined, dir);
    const diagnostics = () => readdirSync(dir).filter((name) => name.startsWith("voice-"));
    expect(diagnostics()).toEqual([]);
    expect(readFileSync(join(dir, "unrelated"), "utf8")).toBe("private");
    await ready();
    send(Buffer.alloc(640, 3));
    await syncSocket(ws);
    ws.close();
    await once(ws, "close");
    expect(diagnostics()).toEqual([]);
  });

  it("archives only unpaused browser PCM, raw SAUC frames and every action under one dialog", async ({
    onTestFinished,
  }) => {
    await relay.close();
    const dir = mkdtempSync(join(tmpdir(), "relay-capture-"));
    vi.stubEnv("RELAY_VOICE_DIAGNOSTICS", "1");
    writeFileSync(join(dir, "voice-turns.ndjson.1"), "keep");
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    await listen(true, undefined, dir);
    expect(readFileSync(join(dir, "voice-turns.ndjson.1"), "utf8")).toBe("keep");
    await connect();
    const first = Buffer.alloc(640, 3);
    const last = Buffer.alloc(640, 5);
    const pending = waitForMessageType(ws, "ready");
    send(start);
    send(first);
    const { dialogId } = JSON.parse(await pending);
    send({ type: "pause" });
    send(Buffer.alloc(640, 7));
    const resumed = waitForMessageType(ws, "ready");
    send({ type: "resume" });
    expect(JSON.parse(await resumed).dialogId).toBe(dialogId);
    const asr = upstream.recognizers[1];
    const frame = (text: string, definite: boolean) => ({
      prefetch: !definite,
      result: {
        text,
        utterances: [{ text, definite, additions: { source: definite ? "two_pass" : "stream" } }],
      },
    });
    const interim = frame("看", false);
    const final = frame("看一下。", true);
    asr.respond(interim);
    asr.respond(final);
    await vi.waitFor(() => expect(received.at(-1)).toMatchObject({ action: { kind: "chat" } }));
    const readLog = (path: string) =>
      readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const captures = join(dir, "voice-captures");
    const files = readdirSync(captures);
    expect(files).toHaveLength(2);
    const timeline = join(captures, files.find((file) => file.endsWith(".frames.ndjson"))!);
    const wavFile = join("voice-captures", files.find((file) => file.endsWith(".wav"))!);
    const wav = join(dir, wavFile);
    expect(timeline).toBe(wav.slice(0, -4) + ".frames.ndjson");
    expect(readFileSync(wav).readUInt32LE(40)).toBe(first.length);
    send({ type: "flush_pending" });
    await vi.waitFor(() => expect(received.at(-1)).toMatchObject({ action: { kind: "dispatch" } }));
    send(last);
    send({ type: "stop" });
    await syncSocket(ws);
    const audio = readFileSync(wav);
    expect(audio.readUInt32LE(40)).toBe(first.length + last.length);
    expect(audio.subarray(44)).toEqual(Buffer.concat([first, last]));
    const records = readLog(timeline);
    expect(records).toMatchObject([
      {
        event: "start",
        sessionId: start.sessionId,
        sessionTitle: start.sessionTitle,
        dialogId,
        wavFile,
        startedAt: expect.any(String),
      },
      { event: "asr_frame", ...interim },
      { event: "asr_frame", ...final },
      { event: "copilot_action", action: { kind: "chat" } },
      {
        event: "copilot_action",
        replyId: expect.any(String),
        action: { kind: "dispatch", rawTranscript: "看一下。" },
      },
    ]);
    const offsets = records.slice(1).map((record) => record.offsetMs);
    expect(offsets.every((n) => Number.isFinite(n) && n >= 0)).toBe(true);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    expect(
      readLog(join(dir, "voice-turns.ndjson")).filter(
        (r) => r.event === "asr_final" || r.event === "copilot_action",
      ),
    ).toMatchObject([
      { event: "asr_final", dialogId, wavFile },
      { event: "copilot_action", dialogId, wavFile },
    ]);
  });

  it("dispatches both finalized clauses after the 1200ms local settle window", async () => {
    const asr = await ready();
    const first = "可以啊，把另外一个。";
    const second = "亮点也展开讲讲。";
    asr.result("可以啊，把另外一个亮点也展开讲讲", false);
    asr.result(first, true);
    asr.result(second, false);
    asr.result(second, true);
    await vi.waitFor(
      () =>
        expect(received.at(-1)).toMatchObject({
          type: "copilot_action",
          action: { kind: "dispatch", text: first + second, rawTranscript: first + second },
        }),
      { timeout: 2500 },
    );
  });

  it("prewarms Ark and forwards only the final combined cleaned draft without synthesis", async () => {
    await relay.close();
    const raw = "他们那个，不对，他们家那个，帮我看看";
    const text = "他们家那个，帮我看看";
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ Result: { ApiKey: "fixture-only" } }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: JSON.stringify({ action: "dispatch", text }) } }],
        }),
      );
    await listen(true, request);
    const asr = await ready();
    expect(request).toHaveBeenCalledTimes(1);
    expect(asr.frames[0].body).toMatchObject({ request: { enable_ddc: false } });
    send({
      type: "session_context",
      agentBusy: true,
      pendingApproval: null,
      lastAssistantText: "需要再看看吗？",
    });
    await syncSocket(ws);
    asr.result("他们那个，不对，他们家那个", true);
    asr.result("帮我看看", true);
    await vi.waitFor(() =>
      expect(
        received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state"),
      ).toHaveLength(9),
    );
    const provisional = received.at(-1) as { questionId: string };
    send({ type: "flush_pending" });
    await vi.waitFor(() =>
      expect(received.at(-1)).toMatchObject({
        type: "copilot_action",
        questionId: provisional.questionId,
        replyId: expect.any(String),
        action: { kind: "dispatch", rawTranscript: raw, text },
      }),
    );
    expect(request).toHaveBeenCalledTimes(2);
    const payload = JSON.parse(String(request.mock.calls[1][1]?.body));
    expect(payload.messages[1].content).toBe(
      '<context>{"agentBusy":true,"pendingApproval":null,"lastAssistantText":"需要再看看吗？","ttsPlaying":false,"forceDispatch":true,"speaker":"unknown","lastPrimaryCommand":null}</context>\n<transcript>' +
        raw +
        "</transcript>",
    );
    expect(upstream.synthesizers[0].frames.map((f) => f.event)).toEqual([1]);
  });

  it("propagates live context, including on-screen approval removal", async () => {
    await relay.close();
    const reply = (output: object) =>
      Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ Result: { ApiKey: "fixture-only" } }))
      .mockResolvedValueOnce(
        reply({ action: "resolve_approval", decision: "approve", optionIndex: 2, text: "" }),
      )
      .mockResolvedValueOnce(reply({ action: "dispatch", text: "嗯。" }))
      .mockResolvedValueOnce(reply({ action: "abort_agent", text: "" }));
    await listen(true, request);
    const asr = await ready();
    const context = {
      type: "session_context",
      agentBusy: true,
      pendingApproval: "第1项保存，第2项取消",
    };
    send(context);
    await syncSocket(ws);
    asr.result("选第二项", true);
    await vi.waitFor(() =>
      expect(received.at(-1)).toMatchObject({
        type: "copilot_action",
        action: { kind: "resolve_approval", decision: "approve", optionIndex: 2 },
      }),
    );
    send({ ...context, pendingApproval: null, lastAssistantText: "继续吗？" });
    await syncSocket(ws);
    asr.result("嗯。", true);
    await vi.waitFor(() =>
      expect(received.at(-1)).toMatchObject({ action: { kind: "dispatch", text: "嗯。" } }),
    );
    const prompt = JSON.parse(String(request.mock.calls[2][1]?.body)).messages[1].content;
    expect(prompt).toBe(
      '<context>{"agentBusy":true,"pendingApproval":null,"lastAssistantText":"继续吗？","ttsPlaying":false,"forceDispatch":false,"speaker":"unknown","lastPrimaryCommand":null}</context>\n<transcript>嗯。</transcript>',
    );
    asr.result("别跑了", true);
    await vi.waitFor(() =>
      expect(received.at(-1)).toMatchObject({ action: { kind: "abort_agent" } }),
    );
  });

  it("uses one bidirectional TTS session per readout, aligns odd PCM chunks and finishes once", async () => {
    await ready();
    send({ type: "agent_event", kind: "result", content: "第一句。第二句！" });
    await vi.waitFor(() => expect(upstream.synthesizers[0]?.frames.at(-1)?.event).toBe(102));
    const tts = upstream.synthesizers[0];
    const id = tts.id;
    expect(upstream.connections[1]).toMatchObject({
      url: "wss://openspeech.bytedance.com/api/v3/tts/bidirection",
      options: { perMessageDeflate: false },
    });
    expect(tts.headers).toMatchObject({
      "x-api-app-key": "demo",
      "x-api-app-id": "demo",
      "x-api-access-key": "test-only-token",
      "x-api-resource-id": "seed-tts-2.0",
      "x-api-connect-id": expect.any(String),
    });
    const base = { user: { uid: id }, namespace: "BidirectionalTTS" };
    expect(tts.frames).toEqual([
      { event: 1, id: "", body: {} },
      {
        event: 100,
        id,
        body: {
          ...base,
          event: 100,
          req_params: {
            speaker: DOUBAO_DEFAULT_SPEAKER,
            audio_params: { format: "pcm", sample_rate: 24000 },
          },
        },
      },
      { event: 200, id, body: { ...base, event: 200, req_params: { text: "第一句。" } } },
      { event: 200, id, body: { ...base, event: 200, req_params: { text: "第二句！" } } },
      { event: 102, id, body: {} },
    ]);
    tts.event(352, Buffer.from([1, 2, 3]));
    tts.event(352, Buffer.from([4, 5, 6]));
    tts.event(152);
    tts.event(152);
    await vi.waitFor(() =>
      expect(
        received.filter((m) => Buffer.isBuffer(m) || m.type !== "speaker_state").slice(1),
      ).toEqual([
        { type: "tts_started", replyId: id, playbackId: id },
        Buffer.from([1, 2]),
        Buffer.from([3, 4, 5, 6]),
        { type: "tts_finished", replyId: id, playbackId: id },
      ]),
    );
  });

  it.each(["barge-in", "pause", "replace"])(
    "discards canceled synthesis after %s and accepts only new sid audio",
    async (reason) => {
      const asr = await ready();
      send({ type: "agent_event", kind: "approval", content: "是否执行？" });
      await vi.waitFor(() => expect(upstream.synthesizers[0]?.frames.at(-1)?.event).toBe(102));
      const tts = upstream.synthesizers[0];
      const first = tts.id;
      tts.event(352, Buffer.from([1, 2, 3]));
      await vi.waitFor(() => expect(received.at(-1)).toEqual(Buffer.from([1, 2])));
      asr.result(" ", false);
      await syncSocket(asr.ws);
      expect(tts.frames.at(-1)?.event).toBe(102);
      if (reason === "barge-in") {
        // Definite speech (Ark disabled) barges in; interim alone never cancels playback.
        asr.result("等等", false);
        await syncSocket(asr.ws);
        expect(tts.frames.at(-1)?.event).toBe(102);
        asr.result("等等", true);
        await vi.waitFor(() =>
          expect(
            received.some(
              (m) => !Buffer.isBuffer(m) && m.type === "user_speech_started" && m.interrupted,
            ),
          ).toBe(true),
        );
      } else if (reason === "pause") {
        send({ type: "pause" });
        const resumed = waitForMessageType(ws, "ready");
        send({ type: "resume" });
        await resumed;
      }
      send({ type: "agent_event", kind: "progress", content: "新进度" });
      await vi.waitFor(() => expect(tts.frames.filter((f) => f.event === 102)).toHaveLength(2));
      expect(tts.frames).toContainEqual({ event: 101, id: first, body: {} });
      expect(tts.id).not.toBe(first);
      tts.event(352, Buffer.from([8, 8, 8]), first);
      tts.event(152, {}, first);
      tts.event(352, Buffer.from([4, 5]));
      tts.event(152);
      await vi.waitFor(() =>
        expect(received.at(-1)).toMatchObject({ type: "tts_finished", replyId: tts.id }),
      );
      expect(received.filter(Buffer.isBuffer)).toEqual([Buffer.from([1, 2]), Buffer.from([4, 5])]);
      expect(received).not.toContainEqual({
        type: "tts_finished",
        replyId: first,
        playbackId: first,
      });
    },
  );

  it("reconnects an idle TTS socket for speak_text without restarting recognition", async () => {
    await ready();
    await vi.waitFor(() => expect(upstream.synthesizers[0]?.frames).toHaveLength(1));
    const tts = upstream.synthesizers[0];
    const closed = once(upstream.connections[1].socket, "close");
    tts.ws.close();
    await closed;
    send({ type: "speak_text", content: "继续" });
    await vi.waitFor(() => expect(upstream.synthesizers[1]?.frames.at(-1)?.event).toBe(102));
    expect(upstream.synthesizers[1].frames[2].body).toMatchObject({ req_params: { text: "继续" } });
    expect(upstream.recognizers).toHaveLength(1);
    expect(received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state")).toHaveLength(
      1,
    );
  });

  it("reissues an expired prewarmed TTS task before its first sample without losing a sentence", async () => {
    await ready();
    await vi.waitFor(() => expect(upstream.synthesizers[0]?.frames).toHaveLength(1));
    send({ type: "agent_event", kind: "result", content: "第一句。第二句！" });
    await vi.waitFor(() => expect(upstream.synthesizers[0]?.frames.at(-1)?.event).toBe(102));
    const stale = upstream.synthesizers[0];
    stale.event(352, Buffer.from([99]));
    await syncSocket(stale.ws);
    stale.ws.terminate();
    await vi.waitFor(() => expect(upstream.synthesizers[1]?.frames.at(-1)?.event).toBe(102));
    const fresh = upstream.synthesizers[1];
    expect(fresh.frames).toEqual(stale.frames);
    expect(fresh.headers["x-api-connect-id"]).not.toBe(stale.headers["x-api-connect-id"]);
    expect(received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state")).toHaveLength(
      1,
    );
    fresh.event(352, Buffer.from([4, 5]));
    fresh.event(152);
    await vi.waitFor(() =>
      expect(
        received.filter((m) => Buffer.isBuffer(m) || m.type !== "speaker_state").slice(1),
      ).toEqual([
        { type: "tts_started", replyId: fresh.id, playbackId: fresh.id },
        Buffer.from([4, 5]),
        { type: "tts_finished", replyId: fresh.id, playbackId: fresh.id },
      ]),
    );
    expect(upstream.recognizers).toHaveLength(1);
  });

  it.each(["auth", "playing"])("does not replay TTS after %s", async (reason) => {
    await ready();
    send({ type: "speak_text", content: "只读一次" });
    await vi.waitFor(() => expect(upstream.synthesizers[0]?.frames.at(-1)?.event).toBe(102));
    const tts = upstream.synthesizers[0];
    if (reason === "auth") tts.ws.close(4403);
    else {
      tts.event(352, Buffer.from([1, 2]));
      await syncSocket(tts.ws);
      tts.ws.terminate();
    }
    await vi.waitFor(() =>
      expect(received.at(-1)).toEqual({
        type: "tts_finished",
        replyId: tts.id,
        playbackId: tts.id,
      }),
    );
    expect(received.filter(Buffer.isBuffer)).toHaveLength(reason === "auth" ? 0 : 1);
    expect(upstream.synthesizers).toHaveLength(1);
  });

  it("closes recognition on pause, drops paused PCM and resumes the same dialogue", async () => {
    const asr = await ready();
    const closed = once(asr.ws, "close");
    send({ type: "pause" });
    send(Buffer.alloc(3200, 1));
    send({ type: "speak_text", content: "ignored" });
    await syncSocket(ws);
    await closed;
    expect(asr.frames).toHaveLength(2);
    expect(asr.frames[1]).toEqual({ header: [0x11, 0x22, 1, 0], body: Buffer.alloc(0) });
    expect(upstream.synthesizers[0].ws.readyState).toBe(WebSocket.OPEN);
    expect(received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state")).toHaveLength(
      1,
    );
    send({ type: "resume" });
    await vi.waitFor(() =>
      expect(
        received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state"),
      ).toHaveLength(2),
    );
    expect(
      received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state")[1],
    ).toMatchObject({
      type: "ready",
      dialogId: (
        received.find((m) => !Buffer.isBuffer(m) && m.type === "ready") as { dialogId: string }
      ).dialogId,
      asrEpoch: 2,
    });
    expect(upstream.recognizers).toHaveLength(2);
    send({ type: "stop" });
    send({ type: "resume" });
    await vi.waitFor(() =>
      expect(upstream.connections.every((c) => c.socket.readyState === WebSocket.CLOSED)).toBe(
        true,
      ),
    );
    expect(upstream.recognizers[1].frames.at(-1)?.header).toEqual([0x11, 0x22, 1, 0]);
    expect(upstream.synthesizers[0].frames.at(-1)?.event).toBe(2);
    expect(upstream.connections).toHaveLength(3);
  });
  it.each(["auth_failed", "upstream_error", "connection_lost"])(
    "reports %s once without leaking provider diagnostics",
    async (code) => {
      const asr = await ready();
      const error = waitForMessageType(ws, "error");
      if (code === "auth_failed") asr.error(403, "forbidden test-only-token");
      if (code === "upstream_error") asr.ws.send(Buffer.from([0x11, 0x94, 0x11, 0]));
      if (code === "connection_lost") asr.ws.terminate();
      await error;
      await syncSocket(ws);
      expect(
        received.filter((m) => !Buffer.isBuffer(m) && m.type !== "speaker_state").slice(1),
      ).toMatchObject([{ type: "error", errorCode: code, recoverable: code !== "auth_failed" }]);
      expect(JSON.stringify(received)).not.toContain("test-only-token");
    },
  );

  async function controlClient() {
    const client = open("/client");
    await waitForOpen(client);
    const registration = waitForMessageType(client, "client_register_response");
    client.send(
      JSON.stringify({
        type: "client_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        clientId: "test-preview",
        browserName: "Chrome",
        osName: "macOS",
        deviceKind: "desktop",
      }),
    );
    await registration;
    return client;
  }

  it("uses a spoken tone once for the result and drops unconsumed overrides on a new dispatch", async () => {
    await relay.close();
    const reply = (output: object) =>
      Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ Result: { ApiKey: "fixture-only" } }))
      .mockResolvedValueOnce(reply({ action: "dispatch", text: "讲讲结果", tone: "playful" }))
      .mockResolvedValueOnce(reply({ action: "dispatch", text: "下一个问题" }))
      .mockResolvedValueOnce(reply({ action: "dispatch", text: "第一项", tone: "playful" }))
      .mockResolvedValueOnce(reply({ action: "dispatch", text: "先说第二项" }))
      .mockResolvedValueOnce(reply({ action: "ignore", tone: "natural" }));
    await listen(true, request);
    const asr = await ready();
    async function ask(text: string, tone?: string) {
      asr.result(text, true);
      await vi.waitFor(() => expect(received.at(-1)).toMatchObject({ action: { kind: "chat" } }));
      send({ type: "flush_pending" });
      await vi.waitFor(() =>
        expect(received.at(-1)).toMatchObject({
          type: "copilot_action",
          replyId: expect.any(String),
          action: tone ? { tone } : { kind: "dispatch", text },
        }),
      );
    }
    const serious = "请用冷静知性、严肃沉稳、正式严谨且不容置疑的语气说话。";
    const playful = "请用甜美粘人、俏皮撒娇、带着一点娇嗔哄人、尾音轻轻拉长的语气说话。";
    let count = 0;
    async function assertTone(input: object, prompt?: string) {
      send({ ...input, content: "同一段内容" });
      count++;
      await vi.waitFor(() =>
        expect(upstream.synthesizers[0]?.frames.filter((f) => f.event === 102)).toHaveLength(count),
      );
      const tts = upstream.synthesizers[0];
      const session = tts.frames.filter((f) => f.event === 100).at(-1)!;
      expect(session.body).toHaveProperty("req_params", {
        speaker: DOUBAO_DEFAULT_SPEAKER,
        audio_params: { format: "pcm", sample_rate: 24000 },
        ...(prompt ? { additions: JSON.stringify({ context_texts: [prompt] }) } : {}),
      });
      const finished = waitForMessageType(ws, "tts_finished");
      tts.event(152);
      await finished;
    }
    const resultEvent = { type: "agent_event", kind: "result" };
    await assertTone(resultEvent);
    const client = await controlClient();
    try {
      const result = waitForMessageType(client, "voice_config_update_response");
      client.send(
        JSON.stringify({
          type: "voice_config_update",
          requestId: "style",
          config: { speechStyle: "serious" },
        }),
      );
      expect(JSON.parse(await result)).toMatchObject({
        success: true,
        config: { speechStyle: "serious" },
      });
    } finally {
      client.close();
    }
    await ask("用撒娇的语气讲讲结果", "playful");
    await assertTone({ type: "agent_event", kind: "approval" }, serious);
    await assertTone({ type: "speak_text" }, serious);
    await assertTone({ type: "agent_event", kind: "progress" }, serious);
    await assertTone(resultEvent, playful);
    await assertTone(resultEvent, serious);
    await ask("下一个问题");
    await assertTone(resultEvent, serious);

    await ask("俏皮点介绍第一项", "playful");
    await ask("先说第二项");
    await assertTone(resultEvent, serious);

    await ask("这一轮用原声", "natural");
    await assertTone(resultEvent);
    await assertTone(resultEvent, serious);
    expect(upstream.synthesizers).toHaveLength(1);
    expect(upstream.recognizers).toHaveLength(1);
  });

  it("changes the clone direction on the next readout without reconnecting", async () => {
    const client = await controlClient();
    try {
      for (const [index, gender, prompt] of [
        [0, "female", "请用温柔甜美、轻柔体贴、耐心安抚的语气娓娓道来。"],
        [1, "male", "请用温和磁性、儒雅体贴、从容耐心的语气娓娓道来。"],
      ] as const) {
        const result = waitForMessageType(client, "voice_config_update_response");
        client.send(
          JSON.stringify({
            type: "voice_config_update",
            requestId: gender,
            config: { speaker: "S_demo", speakerGender: gender, speechStyle: "gentle" },
          }),
        );
        expect(JSON.parse(await result)).toMatchObject({
          success: true,
          config: { speakerGender: gender },
        });
        if (!index) await ready();
        send({ type: "agent_event", kind: "result", content: "测试完成" });
        await vi.waitFor(() =>
          expect(
            upstream.synthesizers[0]?.frames.filter((frame) => frame.event === 102),
          ).toHaveLength(index + 1),
        );
        const tts = upstream.synthesizers[0];
        expect(tts.frames.filter((frame) => frame.event === 100)[index].body).toMatchObject({
          req_params: {
            speaker: "S_demo",
            audio_params: { speech_rate: -8 },
            additions: JSON.stringify({ context_texts: [prompt] }),
          },
        });
        const done = waitForMessageType(ws, "tts_finished");
        tts.event(152);
        await done;
      }
      expect(upstream.synthesizers).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it("uses the same standalone TTS protocol for an unsaved config test", async () => {
    ws = await controlClient();
    const result = waitForMessageType(ws, "voice_config_test_response");
    send({
      type: "voice_config_test",
      requestId: "test",
      config: { speaker: "S_preview", accessToken: "preview-only", speechStyle: "playful" },
    });
    await vi.waitFor(() => expect(upstream.synthesizers[0]?.frames.at(-1)?.event).toBe(102));
    const tts = upstream.synthesizers[0];
    expect(tts.headers["x-api-access-key"]).toBe("preview-only");
    expect(tts.headers["x-api-resource-id"]).toBe("seed-icl-2.0");
    expect(tts.frames[1].body).toMatchObject({
      req_params: {
        speaker: "S_preview",
        audio_params: { speech_rate: -6 },
        additions: JSON.stringify({
          context_texts: ["请用甜美粘人、俏皮撒娇、带着一点娇嗔哄人、尾音轻轻拉长的语气说话。"],
        }),
      },
    });
    const transcript = "你好，豆包实时语音已就绪。";
    expect(tts.frames[2].body).toMatchObject({ req_params: { text: transcript } });
    const closed = once(tts.ws, "close");
    tts.event(352, Buffer.from([1]));
    tts.event(352, Buffer.from([2, 3, 4]));
    tts.event(152);
    expect(JSON.parse(await result)).toEqual({
      type: "voice_config_test_response",
      requestId: "test",
      success: true,
      audioBase64: "AQIDBA==",
      audioEncoding: "pcm_s16le",
      audioSampleRate: 24000,
      transcript,
    });
    await closed;
    expect(tts.frames.map(({ event }) => event)).toEqual([1, 100, 200, 102, 2]);
    expect(upstream.recognizers).toEqual([]);
  });
});
