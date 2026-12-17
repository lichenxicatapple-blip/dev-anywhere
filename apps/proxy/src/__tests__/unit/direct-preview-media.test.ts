import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import type { DataChannel } from "node-datachannel";
import { afterEach, expect, it, vi } from "vitest";
import { forwardDirectPreview } from "#src/serve/device-preview/direct-preview-media.js";

function route(maxMessageSize = 64 * 1024) {
  const events = new EventEmitter();
  const data = {
    isOpen: () => true,
    maxMessageSize: () => maxMessageSize,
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
    writableNeedDrain: false,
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

it("pauses mid-read at high water, then sends exactly the remaining chunks on drain", () => {
  vi.useFakeTimers();
  const { data, source, events, life, onClose } = route(8 * 1024);
  const bytes = Buffer.from(Array.from({ length: 320_000 }, (_, index) => index % 251));
  let queued = 0;
  data.bufferedAmount.mockImplementation(() => queued);
  data.sendMessageBinary.mockImplementation((chunk) => {
    queued += chunk.length;
    return true;
  });
  source.emit("data", bytes);
  expect(source.pause).toHaveBeenCalledOnce();
  expect(data.sendMessageBinary).toHaveBeenCalledTimes(16);
  for (let i = 0; i < 6; i++) {
    queued -= 1024;
    vi.advanceTimersByTime(1000);
  }
  expect(onClose).not.toHaveBeenCalled();
  expect(source.resume).not.toHaveBeenCalled();
  queued = 0;
  events.emit("low");
  expect(source.pause).toHaveBeenCalledTimes(2);
  expect(source.resume).not.toHaveBeenCalled();
  queued = 0;
  events.emit("message", "rx:131072");
  events.emit("low");
  expect(source.resume).toHaveBeenCalledOnce();
  expect(Buffer.concat(data.sendMessageBinary.mock.calls.map(([chunk]) => chunk))).toEqual(bytes);
  vi.advanceTimersByTime(5_000);
  expect(onClose).not.toHaveBeenCalled();
  life.abort();
  expect(vi.getTimerCount()).toBe(0);
});

it("observes remote progress but not pings, duplicate bytes or spurious drain signals during a stall", () => {
  vi.useFakeTimers();
  const { data, source, events, onClose } = route();
  source.emit("data", Buffer.alloc(64 * 1024));
  data.bufferedAmount.mockReturnValue(300_000);
  source.emit("data", Buffer.alloc(100));
  expect(source.pause).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(2400);
  events.emit("message", "rx:32768");
  vi.advanceTimersByTime(2400);
  events.emit("message", "ping");
  expect(data.sendMessage).toHaveBeenCalledWith("pong");
  events.emit("message", "rx:32768");
  events.emit("low");
  expect(onClose).not.toHaveBeenCalled();
  vi.advanceTimersByTime(600);
  expect(onClose).toHaveBeenCalledOnce();
  expect(source.destroy).toHaveBeenCalledOnce();
  expect(data.close).toHaveBeenCalledOnce();
});

it("stops an oversized first frame at the unconfirmed byte limit even before the first report", () => {
  const { source, data, events, life } = route();
  source.emit("data", Buffer.alloc(2 * 1024 * 1024 + 8));
  expect(data.sendMessageBinary).toHaveBeenCalledTimes(16);
  for (let i = 1; i <= 8; i++) events.emit("message", `rx:${i * 256 * 1024}`);
  expect(data.sendMessageBinary).toHaveBeenCalledTimes(129);
  expect(source.resume).toHaveBeenCalledOnce();
  expect(data.close).not.toHaveBeenCalled();
  life.abort();
});

it("bounds SCTP bytes not yet received even when native bufferedAmount stays at zero", () => {
  const { data, source, events } = route();
  source.emit("data", Buffer.alloc(32 * 1024));
  events.emit("message", "rx:32768");
  source.emit("data", Buffer.alloc(300 * 1024));
  expect(source.pause).toHaveBeenCalledOnce();
  expect(data.sendMessageBinary).toHaveBeenCalledTimes(18);
  events.emit("message", "rx:294912");
  expect(source.resume).toHaveBeenCalledOnce();
  expect(data.sendMessageBinary).toHaveBeenCalledTimes(21);
  events.emit("message", "rx:999999");
  expect(data.close).toHaveBeenCalledOnce();
});

it("coalesces feedback under IPC backpressure, keeping resync and paint separate", () => {
  const { events, source, life } = route();
  source.writableNeedDrain = true;
  events.emit("message", "ack:8");
  events.emit("message", "ack:9");
  events.emit("message", "resync:10");
  expect(source.write).not.toHaveBeenCalled();
  source.writableNeedDrain = false;
  source.emit("drain");
  expect(source.write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { type: "serve_preview_media_ack", sequence: 9 },
    { type: "serve_preview_media_resync", sequence: 10 },
  ]);
  life.abort();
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
