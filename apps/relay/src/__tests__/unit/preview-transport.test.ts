import { EventEmitter, once } from "node:events";
import { randomBytes } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { WebSocket } from "ws";
import { describe, expect, it, vi } from "vitest";
import { PreviewChannel } from "#src/preview-transport.js";
import { forwardPreview, parsePreviewOrigin } from "#src/web-preview-http.js";

class Wire extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bytes = 0;
  peer!: Wire;
  send(data: string | Buffer) {
    if (Buffer.isBuffer(data)) {
      expect(data.length).toBeLessThanOrEqual(4 + 32 * 1024);
      this.bytes += data.length - 4;
    }
    queueMicrotask(() => this.peer.emit("message", Buffer.from(data), Buffer.isBuffer(data)));
  }
  terminate() {
    this.readyState = 3;
    this.emit("close");
  }
}

function pair() {
  const left = new Wire();
  const right = new Wire();
  left.peer = right;
  right.peer = left;
  const sender = new PreviewChannel(left as unknown as WebSocket, vi.fn());
  const receiver = new PreviewChannel(right as unknown as WebSocket, vi.fn());
  return { left, right, sender, receiver };
}

describe("web preview flow control", () => {
  it("keeps an upload alive across the header timeout while data is flowing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const req = new IncomingMessage(new Socket());
    req.url = "/upload";
    req.method = "POST";
    const response = new ServerResponse(req);
    try {
      const { sender } = pair();
      const stream = forwardPreview(
        sender,
        1,
        "lease",
        parsePreviewOrigin("http://127.0.0.1:3101"),
        req,
        { response },
      )!;
      for (let step = 0; step < 7; step++) {
        vi.advanceTimersByTime(50_000);
        expect(stream.destroyed).toBe(false);
        req.push(Buffer.from("still sending"));
        await yieldTurn();
      }
      vi.advanceTimersByTime(60_001);
      expect(stream.destroyed).toBe(true);
    } finally {
      req.destroy();
      response.destroy();
      vi.useRealTimers();
    }
  });

  it("bounds a paused stream, allows a second stream through and resumes without losing bytes", async () => {
    const { left, sender, receiver } = pair();
    const source = sender.open(1)!;
    const sink = receiver.open(1)!;
    const bytes = randomBytes(2 * 1024 * 1024 + 17);
    const sent = vi.fn();
    source.end(bytes, sent);
    await yieldTurn();
    expect(left.bytes).toBe(512 * 1024);
    expect(sink.readableLength).toBe(left.bytes);
    expect(sent).not.toHaveBeenCalled();
    const second = receiver.open(2)!;
    const delivered = once(second, "data");
    sender.open(2)!.end(Buffer.from("independent"));
    expect((await delivered)[0].toString()).toBe("independent");
    second.end();
    expect(sent).not.toHaveBeenCalled();
    const result: Buffer[] = [];
    for await (const data of sink) result.push(data);
    expect(Buffer.concat(result).equals(bytes)).toBe(true);
    expect(sent).toHaveBeenCalledOnce();
    sink.end();
  });

  it("cancels blocked writes and tears down all streams when the data channel closes", async () => {
    const { sender, receiver, right } = pair();
    const source = sender.open(1)!;
    const sink = receiver.open(1)!;
    const closed = once(source, "close");
    source.write(Buffer.alloc(1024 * 1024));
    await yieldTurn();
    sink.destroy();
    await closed;
    expect(source.destroyed).toBe(true);
    const active = receiver.open(2)!;
    right.terminate();
    expect(active.destroyed).toBe(true);
  });

  it("rejects oversized binary frames and malformed control frames", () => {
    const binary = pair();
    binary.left.emit("message", Buffer.alloc(4 + 32769), true);
    expect(binary.left.readyState).toBe(3);
    const text = pair();
    text.right.emit("message", Buffer.from('{"type":"window","bytes":-1,"streamId":1}'), false);
    expect(text.right.readyState).toBe(3);
  });
});
