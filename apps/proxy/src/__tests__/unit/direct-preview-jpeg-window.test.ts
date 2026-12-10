import { afterEach, expect, it, vi } from "vitest";
import { DirectPreviewJpegWindow } from "#src/serve/device-preview/direct-preview-jpeg-window.js";

const jpeg = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
afterEach(() => vi.useRealTimers());

it("lets six images through and releases the producer only for an outstanding cumulative ACK", async () => {
  const write = vi.fn(async () => undefined);
  const window = new DirectPreviewJpegWindow(write, vi.fn());
  for (let i = 42; i < 47; i++) await window.send(i, jpeg);
  let advanced = false;
  const sixth = window.send(47, jpeg).then(() => {
    advanced = true;
  });
  await Promise.resolve();
  expect(write).toHaveBeenCalledTimes(6);
  window.acknowledge(40);
  window.acknowledge(48);
  await Promise.resolve();
  expect(advanced).toBe(false);
  window.acknowledge(47); // preceding frames were superseded by the painter
  await sixth;
  await window.send(48, jpeg);
  window.close();
});

function jpegOfSize(bytes: number): Buffer {
  const picture = Buffer.alloc(bytes);
  picture.writeUInt16BE(0xffd8, 0);
  picture.writeUInt16BE(0xffd9, bytes - 2);
  return picture;
}

it("paces a lease after long or repeated credit waits and probes again after two seconds", async () => {
  vi.useFakeTimers();
  const window = new DirectPreviewJpegWindow(async () => {}, vi.fn());
  const other = new DirectPreviewJpegWindow(async () => {}, vi.fn());
  const large = jpegOfSize(64 * 1024);
  const waitForPaint = async (seq: number, ms: number) => {
    const sending = window.send(seq, large);
    await Promise.resolve();
    vi.advanceTimersByTime(ms);
    window.acknowledge(seq);
    await sending;
  };

  await waitForPaint(1, 16);
  vi.advanceTimersByTime(500);
  await waitForPaint(2, 16);
  expect(window.shouldPaceJpegs()).toBe(false);
  await waitForPaint(3, 16);
  expect(window.shouldPaceJpegs()).toBe(true);
  expect(other.shouldPaceJpegs()).toBe(false);
  vi.advanceTimersByTime(1_999);
  expect(window.shouldPaceJpegs()).toBe(true);
  vi.advanceTimersByTime(1);
  expect(window.shouldPaceJpegs()).toBe(false);
  await waitForPaint(4, 32);
  expect(window.shouldPaceJpegs()).toBe(true);
  window.close();
  other.close();
});

it("waits for enough byte credit for the full next image, including its frame header", async () => {
  const write = vi.fn(async () => undefined);
  const window = new DirectPreviewJpegWindow(write, vi.fn());
  await window.send(1, jpegOfSize(20 * 1024));
  await window.send(2, jpegOfSize(40 * 1024));
  const waiting = window.send(3, jpegOfSize(24 * 1024));
  expect(write).toHaveBeenCalledTimes(2);
  window.acknowledge(1);
  await Promise.resolve();
  // 40 + 24 KiB of JPEG data would fit exactly, but the headers do not.
  expect(write).toHaveBeenCalledTimes(2);
  window.acknowledge(2);
  await waiting;
  expect(write).toHaveBeenCalledTimes(3);
  window.close();
});

it("lets one large image exceed the byte window only while it owns the entire flight", async () => {
  const write = vi.fn(async () => undefined);
  const window = new DirectPreviewJpegWindow(write, vi.fn());
  await window.send(1, jpeg);
  let complete = false;
  const large = window.send(2, jpegOfSize(96 * 1024)).then(() => {
    complete = true;
  });
  expect(write).toHaveBeenCalledOnce();
  window.acknowledge(1);
  await Promise.resolve();
  await Promise.resolve();
  expect(write).toHaveBeenCalledTimes(2);
  expect(complete).toBe(false);
  window.acknowledge(2);
  await large;
  await window.send(3, jpeg);
  expect(write).toHaveBeenCalledTimes(3);
  window.close();
});

it("accepts an ACK racing its IPC write callback", async () => {
  let complete!: () => void;
  const flushed = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const window = new DirectPreviewJpegWindow(() => flushed, vi.fn());
  const send = window.send(8, jpeg);
  window.acknowledge(8);
  complete();
  await send;
  await window.send(9, jpeg);
  window.close();
});

it("recovers a stalled producer without requiring continued motion", async () => {
  vi.useFakeTimers();
  const disconnect = vi.fn();
  const window = new DirectPreviewJpegWindow(async () => {}, disconnect);
  for (let i = 1; i < 6; i++) await window.send(i, jpeg);
  const held = window.send(6, jpeg);
  await vi.advanceTimersByTimeAsync(2_999);
  expect(disconnect).not.toHaveBeenCalled();
  window.acknowledge(8);
  await vi.advanceTimersByTimeAsync(1);
  expect(disconnect).toHaveBeenCalledOnce();
  await held;
  expect(window.shouldPaceJpegs()).toBe(false);
  await expect(window.send(3, jpeg)).rejects.toThrow();
});

it("restores Relay for oversized photos before queuing bytes in IPC", async () => {
  const write = vi.fn(async () => undefined);
  const window = new DirectPreviewJpegWindow(write, vi.fn());
  await expect(window.send(7, Buffer.alloc(256 * 1024 + 1))).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  window.close();
});
