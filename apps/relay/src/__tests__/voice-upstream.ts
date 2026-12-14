import { once } from "node:events";
import type { IncomingHttpHeaders } from "node:http";
import { gunzipSync, gzipSync } from "node:zlib";
import { WebSocket, WebSocketServer, type ClientOptions } from "ws";
import type { VoiceSocketFactory } from "#src/voice/volcengine-socket.js";

function field(value: number): Buffer {
  const data = Buffer.alloc(4);
  data.writeUInt32BE(value);
  return data;
}

function block(data: Buffer): Buffer {
  return Buffer.concat([field(data.length), data]);
}

// Independent decoders make a wrong event, offset or gzip flag visible at the test gateway.
class MockAsr {
  private readonly committedUtterances: { text: string; definite: boolean }[] = [];
  readonly frames: { header: number[]; body: Buffer | object }[] = [];
  constructor(
    readonly ws: WebSocket,
    readonly headers: IncomingHttpHeaders,
  ) {
    ws.on("message", (frame: Buffer) => {
      if (frame.readUInt32BE(4) !== frame.length - 8) throw new Error("Invalid SAUC length");
      const body = gunzipSync(frame.subarray(8));
      const start = frame[1] === 0x10;
      this.frames.push({
        header: [...frame.subarray(0, 4)],
        body: start ? JSON.parse(body.toString()) : body,
      });
      if (start) this.respond({});
    });
  }
  respond(json: object, sequence?: number) {
    this.ws.send(
      Buffer.concat([
        Buffer.from([0x11, sequence === undefined ? 0x90 : 0x91, 0x11, 0]),
        sequence === undefined ? Buffer.alloc(0) : field(sequence),
        block(gzipSync(JSON.stringify(json))),
      ]),
    );
  }
  result(text: string, definite: boolean) {
    const current = { text, definite };
    const utterances = [...this.committedUtterances, current];
    this.respond({ result: { text: utterances.map((part) => part.text).join(""), utterances } }, 1);
    if (definite) this.committedUtterances.push(current);
  }
  error(code: number, message: string) {
    this.ws.send(
      Buffer.concat([Buffer.from([0x11, 0xf0, 1, 0]), field(code), block(gzipSync(message))]),
    );
  }
}

class MockTts {
  readonly frames: { event: number; id: string; body: object }[] = [];
  id = "connection";
  constructor(
    readonly ws: WebSocket,
    readonly headers: IncomingHttpHeaders,
  ) {
    ws.on("message", (frame: Buffer) => {
      const event = frame.readUInt32BE(4);
      const id = event < 100 ? "" : frame.toString("utf8", 12, 12 + frame.readUInt32BE(8));
      const offset = event < 100 ? 8 : 12 + Buffer.byteLength(id);
      if (frame.readUInt32BE(offset) !== frame.length - offset - 4)
        throw new Error("Invalid TTS length");
      const body = JSON.parse(gunzipSync(frame.subarray(offset + 4)).toString());
      this.frames.push({ event, id, body });
      if (event === 1) this.event(50);
      if (event === 100) {
        this.id = id;
        this.event(150);
      }
    });
  }

  event(event: number, payload: object = {}, id = this.id) {
    const audio = Buffer.isBuffer(payload);
    this.ws.send(
      Buffer.concat([
        Buffer.from(audio ? [0x11, 0xb4, 0x01, 0] : [0x11, 0x94, 0x11, 0]),
        field(event),
        block(Buffer.from(id)),
        block(gzipSync(audio ? payload : JSON.stringify(payload))),
      ]),
    );
  }
}

export async function startVoiceUpstream() {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local port");
  const recognizers: MockAsr[] = [];
  const synthesizers: MockTts[] = [];
  const connections: { url: string; options: ClientOptions; socket: WebSocket }[] = [];
  server.on("connection", (ws, req) => {
    if (req.url === "/asr") recognizers.push(new MockAsr(ws, req.headers));
    else synthesizers.push(new MockTts(ws, req.headers));
  });
  const factory: VoiceSocketFactory = (url, options) => {
    const path = url.includes("/sauc/") ? "/asr" : "/tts";
    const socket = new WebSocket("ws://127.0.0.1:" + address.port + path, options);
    connections.push({ url, options, socket });
    return socket;
  };
  return {
    factory,
    recognizers,
    synthesizers,
    connections,
    async close() {
      for (const ws of server.clients) ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Pong acts as a processing barrier for earlier frames without guessing a sleep duration.
export async function syncSocket(ws: WebSocket) {
  const pong = once(ws, "pong");
  ws.ping();
  await pong;
}
