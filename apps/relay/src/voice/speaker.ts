import { randomBytes, randomUUID } from "node:crypto";
import type { Express } from "express";
import { WebSocket } from "ws";
import { bailianRealtimeUrl } from "./bailian-endpoints.js";
import type { VoiceConfigStore } from "./config-store.js";
import type { VoiceAsrProviderClient, VoiceProviderRegistry } from "./provider.js";

const RATE = 16000;
const TIMEOUT = 25000;
// A 250 ms block of mono PCM16 at 16 kHz. Append only after a real segment.
const SILENCE = Buffer.alloc(RATE / 2).toString("base64");
const END_PADDING_MS = 3500;
function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF");
  h.writeUInt32LE(pcm.length + 36, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// Bailian fetches a WAV by HTTPS. Use a short-lived random capability, never
// the client token. No filesystem writes, proxy redirects or access logs here.
export function speakerSamples(app: Express) {
  const samples = new Map<string, Buffer>();
  app.get("/voice/reference/:key", (req, res) => {
    res.set({
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    const body = samples.get(req.params.key);
    if (!body) {
      res.status(404).end();
      return;
    }
    res.set({ "Content-Type": "audio/wav", "Content-Length": String(body.length) });
    res.end(body);
  });
  return (origin: string, pcm: Buffer) => {
    const key = randomBytes(32).toString("hex") + ".wav";
    samples.set(key, wav(pcm));
    const timer = setTimeout(() => samples.delete(key), TIMEOUT);
    timer.unref();
    return {
      url: origin + "/voice/reference/" + key,
      revoke() {
        clearTimeout(timer);
        samples.delete(key);
      },
    };
  };
}

function matchesPhrase(text: string) {
  const s = text.replace(/[^\p{L}]/gu, "");
  return /接下来.*我的声音.*今天的工作/u.test(s);
}

export class SpeakerEvents {
  private readonly committed = new Set<string>();
  private readonly done = new Set<string>();
  private readonly pending = new Map<string, string>();
  private readonly blocked = new Set<string>();
  private remember(set: Set<string>, id: string) {
    set.add(id);
    if (set.size > 256) set.delete(set.values().next().value!);
  }
  accept(data: Record<string, unknown>) {
    const id = data.item_id;
    if (typeof id !== "string" || !id || this.done.has(id) || this.blocked.has(id)) return;
    if (
      (data.type === "input_audio_buffer.speech_stopped" && data.reason === "turn_invalid") ||
      data.type === "conversation.item.ambient_audio_transcription.completed"
    ) {
      this.remember(this.blocked, id);
      this.pending.delete(id);
      this.committed.delete(id);
      return { type: "ignored" };
    }
    if (data.type === "input_audio_buffer.committed") this.remember(this.committed, id);
    else if (data.type === "conversation.item.input_audio_transcription.completed") {
      if (typeof data.transcript !== "string") return;
      if (this.pending.size >= 128) this.pending.delete(this.pending.keys().next().value!);
      this.pending.set(id, data.transcript.trim());
    } else return;
    const text = this.pending.get(id);
    if (!this.committed.has(id) || text === undefined) return;
    this.pending.delete(id);
    this.committed.delete(id);
    this.remember(this.done, id);
    return text ? { type: "final", text } : { type: "ignored" };
  }
}

type Lease = ReturnType<ReturnType<typeof speakerSamples>>;

export function handleSpeaker(
  client: WebSocket,
  origin: string,
  store: VoiceConfigStore,
  providers: VoiceProviderRegistry,
  publish: ReturnType<typeof speakerSamples>,
  open = (url: string, key: string) =>
    new WebSocket(url, { headers: { Authorization: "Bearer " + key }, handshakeTimeout: 10000 }),
) {
  const config = store.readSecret();
  let check: VoiceAsrProviderClient | undefined;
  let sample: Lease | undefined;
  let cloud: WebSocket | undefined;
  let receivedPcm = false,
    ready = false,
    updated = false,
    registered = false,
    closed = false,
    checking = false;
  let registrationId: string | undefined;
  const events = new SpeakerEvents();
  const timer = setTimeout(() => fail("timeout"), TIMEOUT);
  function send(data: object) {
    if (!closed && client.readyState === WebSocket.OPEN) client.send(JSON.stringify(data));
  }
  function release() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    sample?.revoke();
    check?.close();
    cloud?.close();
  }
  function fail(code: string) {
    if (closed) return;
    send({ type: "error", code });
    release();
    client.close();
  }
  client.once("close", release);
  client.once("error", release);
  if (!config.apiKey || !origin) {
    fail(!origin ? "origin" : "config");
    return;
  }
  function register(pcm: Buffer) {
    if (closed) return;
    sample = publish(origin, pcm);
    const ws = open(
      bailianRealtimeUrl(config.region, "qwen-audio-3.1-realtime-flash"),
      config.apiKey!,
    );
    cloud = ws;
    ws.on("error", () => fail("connection"));
    ws.on("close", () => fail("connection"));
    ws.on("open", () => {
      if (closed) return;
      ws.send(
        JSON.stringify({
          type: "session.update",
          event_id: randomUUID(),
          session: {
            modalities: ["text"],
            input_audio_format: "pcm",
            input_audio_transcription: { language: "zh" },
            turn_detection: { type: "smart_turn_v2", voiceprint_audio_urls: [sample!.url] },
          },
        }),
      );
    });
    ws.on("message", (raw) => {
      if (closed) return;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!data || typeof data.type !== "string") return;
      switch (data.type) {
        case "error":
        case "conversation.item.input_audio_transcription.failed":
          fail("provider");
          return;
        case "voiceprint_audio_list.failed":
          fail("registration");
          return;
        case "voiceprint_audio_list.in_progress":
          if (typeof data.item_id === "string") registrationId = data.item_id;
          break;
        case "voiceprint_audio_list.completed":
          if (registrationId && data.item_id !== registrationId) return;
          sample?.revoke();
          sample = undefined;
          registered = true;
          break;
        case "session.updated":
          updated = true;
          break;
        default: {
          if (!ready) return;
          const result = events.accept(data);
          if (result) send(result);
          return;
        }
      }
      if (!ready && registered && updated) {
        ready = true;
        clearTimeout(timer);
        send({ type: "ready" });
      }
    });
  }
  client.on("message", (raw, binary) => {
    if (closed) return;
    // smart_turn ignores a manual commit. Flush the detector with silence so
    // background audio cannot be joined to the next utterance during a pause.
    if (!binary && ready && raw.toString() === "end" && cloud?.readyState === WebSocket.OPEN) {
      if (!receivedPcm) return;
      receivedPcm = false;
      if (cloud.bufferedAmount > 256000) return fail("connection");
      for (let i = 0; i < END_PADDING_MS / 250; i++)
        cloud.send(
          JSON.stringify({
            type: "input_audio_buffer.append",
            event_id: randomUUID(),
            audio: SILENCE,
          }),
        );
      return;
    }
    if (!binary || !Buffer.isBuffer(raw) || !raw.length || raw.length % 2) return fail("format");
    if (ready) {
      if (
        !cloud ||
        cloud.readyState !== WebSocket.OPEN ||
        cloud.bufferedAmount > 256000 ||
        raw.length > 64000
      )
        return fail("connection");
      receivedPcm = true;
      cloud.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          event_id: randomUUID(),
          audio: raw.toString("base64"),
        }),
      );
      return;
    }
    if (checking || raw.length < 3 * RATE * 2 || raw.length > 10 * RATE * 2) return fail("format");
    checking = true;
    // Keep enrollment out of the chat / command stream. Reject music, navigation
    // and fragments before making any reference available to the provider.
    let transcript = "";
    try {
      const verifier = providers
        .current(config)
        .createAsrClient(config, { sampleRate: RATE, language: "zh" });
      check = verifier;
      verifier.on("error", () => fail("provider"));
      verifier.on("final", (text) => {
        transcript += text;
      });
      verifier.on("closed", (code) => {
        if (closed || check !== verifier) return;
        check = undefined;
        if (code && code !== 1000) return fail("provider");
        if (!matchesPhrase(transcript)) return fail("phrase");
        register(raw);
      });
      verifier.on("ready", () => {
        if (closed) return;
        for (let off = 0; off < raw.length; off += 3200)
          verifier.sendPcm(raw.subarray(off, off + 3200));
        verifier.stop();
      });
    } catch {
      fail("config");
    }
  });
}
