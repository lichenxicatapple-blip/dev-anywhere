import { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import { z } from "zod";

// Both ends use the same wire format. Only control and HTTP headers are JSON.
// Data is a uint32 stream ID followed by raw HTTP body or upgraded socket bytes.
const CHUNK_BYTES = 32 * 1024;
const WINDOW_BYTES = 512 * 1024;
const MAX_STREAMS = 128;
export const PREVIEW_SOCKET_OPTIONS = {
  perMessageDeflate: false,
  maxPayload: 128 * 1024,
} as const;
export const PREVIEW_POOL_FULL = "Relay 原生预览名额已满，请先关闭闲置预览或改用外部隧道";

const id = z.string().min(1).max(256);
const streamId = z.number().int().min(1).max(0xffffffff);
const headers = z.record(z.string(), z.union([z.string(), z.array(z.string())]));
const control = z.discriminatedUnion("type", [
  z.object({ type: z.literal("register"), proxyId: id, connectionId: id }),
  z.object({
    type: z.literal("capability"),
    enabled: z.boolean(),
    mode: z.enum(["port", "subdomain"]).optional(),
    probeUrl: z.string().optional(),
  }),
  z.object({
    type: z.literal("acquire"),
    requestId: id,
    previewId: id,
    entryPath: z.string().max(65536),
  }),
  z.object({ type: z.literal("withdraw"), requestId: id }),
  z.object({ type: z.literal("leased"), requestId: id, leaseId: id, entryUrl: z.string() }),
  z.object({ type: z.literal("refused"), requestId: id, error: z.string().max(1024) }),
  z.object({ type: z.literal("release"), leaseId: id }),
  z.object({
    type: z.literal("request"),
    streamId,
    leaseId: id,
    method: z.string().min(1).max(64),
    path: z.string().min(1),
    headers,
    upgrade: z.boolean(),
  }),
  z.object({
    type: z.literal("response"),
    streamId,
    status: z.number().int().min(100).max(599),
    headers,
  }),
  z.object({
    type: z.literal("window"),
    streamId,
    bytes: z.number().int().positive().max(WINDOW_BYTES),
  }),
  z.object({ type: z.literal("end"), streamId }),
  z.object({ type: z.literal("cancel"), streamId }),
]);

type Frame = z.infer<typeof control>;
export type PreviewMessage = Exclude<Frame, { type: "window" | "end" | "cancel" }>;
export type PreviewRequest = Extract<PreviewMessage, { type: "request" }>;
export type PreviewResponse = Extract<PreviewMessage, { type: "response" }>;

export class PreviewChannel {
  private readonly streams = new Map<number, PreviewStream>();

  constructor(
    readonly ws: WebSocket,
    onMessage: (message: PreviewMessage) => void,
  ) {
    ws.on("message", (data: Buffer, binary: boolean) => {
      if (ws.readyState !== ws.OPEN) return;
      try {
        if (binary) {
          if (data.length <= 4 || data.length > CHUNK_BYTES + 4) return ws.terminate();
          this.streams.get(data.readUInt32BE(0))?.receive(data.subarray(4));
          return;
        }
        const frame = control.parse(JSON.parse(data.toString()));
        switch (frame.type) {
          case "response":
            this.streams.get(frame.streamId)?.emit("response", frame);
            break;
          case "window":
            this.streams.get(frame.streamId)?.grant(frame.bytes);
            break;
          case "end":
            this.streams.get(frame.streamId)?.receive(null);
            break;
          case "cancel":
            this.streams.get(frame.streamId)?.cancel();
            break;
          default:
            onMessage(frame);
        }
      } catch {
        ws.terminate();
      }
    });
    ws.once("close", () => {
      for (const stream of this.streams.values()) stream.cancel();
      this.streams.clear();
    });
  }

  open(streamId: number): Duplex | undefined {
    if (this.streams.size >= MAX_STREAMS || this.streams.has(streamId)) return;
    const stream = new PreviewStream(this, streamId);
    this.streams.set(streamId, stream);
    stream.once("close", () => this.streams.delete(streamId));
    return stream;
  }

  send(frame: Frame | Buffer): void {
    if (this.ws.readyState !== this.ws.OPEN) return;
    this.ws.send(Buffer.isBuffer(frame) ? frame : JSON.stringify(frame), { compress: false });
  }
}

// Each direction has independent credit. Withholding the write callback pauses only
// this source. Credit returns in batches while the *receiving* pipe has room.
class PreviewStream extends Duplex {
  private credit = WINDOW_BYTES;
  private received = 0;
  private remoteEnd = false;
  private cancelled = false;
  private resumeWrite?: () => void;

  constructor(
    private readonly channel: PreviewChannel,
    private readonly streamId: number,
  ) {
    super({ highWaterMark: CHUNK_BYTES, allowHalfOpen: true });
  }

  override _read(): void {
    this.returnCredit();
  }

  private returnCredit(): void {
    if (this.received < WINDOW_BYTES / 4 || this.remoteEnd) return;
    this.channel.send({ type: "window", streamId: this.streamId, bytes: this.received });
    this.received = 0;
  }

  receive(chunk: Buffer | null): void {
    if (this.destroyed) return;
    if (this.remoteEnd) return void this.destroy();
    if (!chunk) {
      this.remoteEnd = true;
      this.push(null);
      return;
    }
    this.received += chunk.length;
    if (this.received > WINDOW_BYTES) return void this.destroy();
    this.emit("activity");
    if (this.push(chunk)) this.returnCredit();
  }

  grant(bytes: number): void {
    if (this.destroyed) return;
    this.credit += bytes;
    if (this.credit > WINDOW_BYTES) return void this.destroy();
    this.resumeWrite?.();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.emit("activity");
    let offset = 0;
    const pump = () => {
      this.resumeWrite = undefined;
      while (offset < chunk.length && !this.destroyed) {
        if (this.credit === 0) {
          this.resumeWrite = pump;
          return;
        }
        const size = Math.min(CHUNK_BYTES, this.credit, chunk.length - offset);
        const frame = Buffer.allocUnsafe(4 + size);
        frame.writeUInt32BE(this.streamId);
        chunk.copy(frame, 4, offset, offset + size);
        this.credit -= size;
        offset += size;
        this.channel.send(frame);
      }
      done();
    };
    pump();
  }

  override _final(done: () => void): void {
    this.channel.send({ type: "end", streamId: this.streamId });
    done();
  }

  cancel(): void {
    this.cancelled = true;
    this.destroy();
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    if (!this.cancelled && (!this.readableEnded || !this.writableFinished)) {
      this.channel.send({ type: "cancel", streamId: this.streamId });
    }
    this.resumeWrite?.();
    done(error);
  }
}
