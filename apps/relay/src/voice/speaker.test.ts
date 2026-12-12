import { EventEmitter, once } from "node:events";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { handleSpeaker, speakerSamples, SpeakerEvents } from "./speaker.js";
import type { VoiceConfigStore } from "./config-store.js";
import type { VoiceProviderRegistry } from "./provider.js";

const committed = { type: "input_audio_buffer.committed", item_id: "a" };
const transcript = {
  type: "conversation.item.input_audio_transcription.completed",
  item_id: "a",
  transcript: "完整指令",
};
class Socket extends EventEmitter {
  readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  send = vi.fn<(s: string) => void>();
  close = vi.fn();
  packet(data: object) {
    this.emit("message", Buffer.from(JSON.stringify(data)));
  }
}
function setup() {
  const client = new Socket(),
    cloud = new Socket();
  const verifier = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    stop: vi.fn(),
    sendPcm: vi.fn(),
  });
  const revoke = vi.fn();
  const publish = vi.fn(() => ({ url: "https://test.example/voice/reference/test.wav", revoke }));
  handleSpeaker(
    client as unknown as WebSocket,
    "https://test.example",
    { readSecret: () => ({ apiKey: "fixture", region: "cn" }) } as unknown as VoiceConfigStore,
    { current: () => ({ createAsrClient: () => verifier }) } as unknown as VoiceProviderRegistry,
    publish,
    () => cloud as unknown as WebSocket,
  );
  client.emit("message", Buffer.alloc(96000), true);
  verifier.emit("ready");
  function enroll(text = "你好，接下来请听我的声音，和我一起完成今天的工作。") {
    verifier.emit("final", text);
    verifier.emit("closed", 1000);
    cloud.emit("open");
  }
  const events = () => client.send.mock.calls.map(([s]) => JSON.parse(s));
  return { client, cloud, enroll, publish, revoke, events };
}

describe("realtime speaker enhancement", () => {
  it("offers only leased, uncached PCM WAV and removes it on revoke", async () => {
    const app = express();
    const publish = speakerSamples(app);
    const srv = app.listen(0, "127.0.0.1");
    try {
      await once(srv, "listening");
      const addr = srv.address();
      if (!addr || typeof addr === "string") throw Error("missing port");
      const lease = publish("http://127.0.0.1:" + addr.port, Buffer.alloc(96000));
      expect(lease.url).toMatch(/\/voice\/reference\/[a-f0-9]{64}\.wav$/);
      const response = await fetch(lease.url);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const wav = Buffer.from(await response.arrayBuffer());
      expect(wav.toString("ascii", 0, 4)).toEqual("RIFF");
      expect(wav.readUInt32LE(24)).toBe(16000);
      expect(wav.length).toBe(96044);
      lease.revoke();
      expect((await fetch(lease.url)).status).toBe(404);
    } finally {
      srv.close();
    }
  });
  it("rejects a different enrollment phrase before publishing", () => {
    const { publish, enroll, events } = setup();
    enroll("前方三百米请靠右行驶");
    expect(publish).not.toHaveBeenCalled();
    expect(events()).toEqual([{ type: "error", code: "phrase" }]);
  });
  it("requires registration and session update, and sends only committed user speech", () => {
    const { client, cloud, enroll, events, revoke } = setup();
    enroll();
    expect(JSON.parse(cloud.send.mock.calls[0][0]).session.turn_detection).toMatchObject({
      type: "smart_turn_v2",
      voiceprint_audio_urls: ["https://test.example/voice/reference/test.wav"],
    });
    cloud.packet({ type: "session.updated" });
    cloud.packet(committed);
    cloud.packet({ type: "voiceprint_audio_list.in_progress", item_id: "s" });
    cloud.packet({ type: "voiceprint_audio_list.completed", item_id: "stale" });
    expect(events()).toEqual([]);
    cloud.packet({ type: "voiceprint_audio_list.completed", item_id: "s" });
    expect(revoke).toHaveBeenCalledOnce();
    cloud.packet({ type: "response.text.done", text: "不要发给 Agent" });
    cloud.packet(transcript);
    expect(events()).toEqual([{ type: "ready" }]);
    cloud.packet(committed);
    cloud.packet(transcript);
    expect(events()).toEqual([{ type: "ready" }, { type: "final", text: "完整指令" }]);
    client.emit("message", Buffer.alloc(3200), true);
    client.emit("message", Buffer.from("end"), false);
    const count = cloud.send.mock.calls.length;
    expect(count).toBeGreaterThan(2);
    client.emit("message", Buffer.from("end"), false);
    expect(cloud.send.mock.calls).toHaveLength(count);
    client.emit("close");
    expect(cloud.close).toHaveBeenCalledOnce();
  });
  it("revokes on interruption and never forwards a late event", () => {
    const { client, cloud, enroll, events, revoke } = setup();
    enroll();
    client.emit("close");
    cloud.packet({ type: "voiceprint_audio_list.completed" });
    cloud.packet({ type: "session.updated" });
    expect(revoke).toHaveBeenCalledOnce();
    expect(events()).toEqual([]);
  });
  it.each([
    { type: "input_audio_buffer.speech_stopped", reason: "turn_invalid" },
    { type: "conversation.item.ambient_audio_transcription.completed" },
  ])("blocks late transcription after $type", (data) => {
    const events = new SpeakerEvents();
    expect(events.accept({ ...data, item_id: "a" })).toEqual({ type: "ignored" });
    expect(events.accept(committed)).toBeUndefined();
    expect(events.accept(transcript)).toBeUndefined();
    events.accept({ ...committed, item_id: "b" });
    expect(events.accept({ ...transcript, item_id: "b" })).toEqual({
      type: "final",
      text: "完整指令",
    });
  });
});
