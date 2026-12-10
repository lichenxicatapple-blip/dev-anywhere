import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import type { DataChannel } from "node-datachannel";
import { afterEach, expect, it, vi } from "vitest";
import { forwardDirectPreview } from "#src/serve/device-preview/direct-preview-media.js";

function route() {
  const events = new EventEmitter();
  const data = {
    isOpen: () => true,
    close: vi.fn(),
    bufferedAmount: vi.fn(() => 0),
    setBufferedAmountLowThreshold: vi.fn(),
    sendMessageBinary: vi.fn((_chunk: Buffer) => true),
    sendMessage: vi.fn(),
    onMessage: (fn: () => void) => events.on("message", fn),
    onBufferedAmountLow: (fn: () => void) => events.on("low", fn),
    onClosed: (fn: () => void) => events.on("close", fn),
    onError: (fn: () => void) => events.on("error", fn),
  };
  const source = Object.assign(new EventEmitter(), {
    write: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    destroy: vi.fn(),
  });
  const life = new AbortController();
  const onClose = vi.fn();
  forwardDirectPreview(
    data as unknown as DataChannel,
    () => source as unknown as Socket,
    life.signal,
    onClose,
  );
  return { events, data, source, life, onClose };
}

afterEach(() => vi.useRealTimers());

it("chunks framed bytes without changing their order and answers liveness probes on idle screens", () => {
  const { data, source, events, life, onClose } = route();
  const bytes = Buffer.alloc(44_000, 0xab);
  source.emit("data", bytes);
  const chunks = data.sendMessageBinary.mock.calls.map(([chunk]) => chunk as Buffer);
  expect(chunks.map((chunk) => chunk.length)).toEqual([16_384, 16_384, 11_232]);
  expect(Buffer.concat(chunks)).toEqual(bytes);
  events.emit("message", "ping");
  expect(data.sendMessage).toHaveBeenCalledWith("pong");
  life.abort();
  events.emit("close");
  expect(onClose).toHaveBeenCalledOnce();
  expect(source.destroy).toHaveBeenCalledOnce();
});

it("pauses IPC when SCTP falls behind, resumes on drain and closes a persistently stalled route", () => {
  vi.useFakeTimers();
  const { data, source, events, onClose } = route();
  data.bufferedAmount.mockReturnValue(100_000);
  source.emit("data", Buffer.alloc(100));
  expect(source.pause).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(500);
  events.emit("low");
  vi.advanceTimersByTime(500);
  expect(source.resume).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
  source.emit("data", Buffer.alloc(100));
  vi.advanceTimersByTime(1_000);
  expect(onClose).toHaveBeenCalledOnce();
  expect(source.destroy).toHaveBeenCalledOnce();
  expect(data.close).toHaveBeenCalledOnce();
});

it("accepts queued sends exactly once and falls back for a disconnected SCTP send", () => {
  const { source, data, onClose } = route();
  data.sendMessageBinary.mockReturnValue(false);
  data.bufferedAmount.mockReturnValue(1024);
  source.emit("data", Buffer.alloc(100));
  expect(data.sendMessageBinary).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
  data.bufferedAmount.mockReturnValue(0);
  source.emit("data", Buffer.alloc(100));
  expect(onClose).toHaveBeenCalledOnce();
  expect(data.sendMessageBinary).toHaveBeenCalledTimes(2);
});

it("forwards one validated paint acknowledgement only to its own IPC media pipe", () => {
  const { events, source, data } = route();
  events.emit("message", "ack:4294967295");
  expect(source.write).toHaveBeenCalledWith(
    JSON.stringify({ type: "serve_preview_media_ack", sequence: 0xffffffff }) + "\n",
  );
  events.emit("message", "ack:4294967296");
  expect(source.write).toHaveBeenCalledOnce();
  expect(data.close).toHaveBeenCalledOnce();
});

it("rejects unexpected inbound channel messages", () => {
  const { events, data } = route();
  events.emit("message", Buffer.alloc(30));
  expect(data.close).toHaveBeenCalledOnce();
  expect(data.sendMessage).not.toHaveBeenCalled();
});
