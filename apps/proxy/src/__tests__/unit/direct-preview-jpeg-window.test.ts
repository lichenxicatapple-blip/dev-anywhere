import { afterEach, expect, it, vi } from "vitest";
import { DirectPreviewJpegWindow } from "#src/serve/device-preview/direct-preview-jpeg-window.js";

const jpeg = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
afterEach(() => vi.useRealTimers());

function jpegOfSize(bytes: number): Buffer {
  const picture = Buffer.alloc(bytes);
  picture.writeUInt16BE(0xffd8, 0);
  picture.writeUInt16BE(0xffd9, bytes - 2);
  return picture;
}

it("holds four unpainted frames and wakes once for a real cumulative paint", async () => {
  const write = vi.fn(async () => undefined);
  const window = new DirectPreviewJpegWindow(write, vi.fn());
  for (let i = 42; i < 46; i++) await window.send(i, jpeg);
  const wake = vi.fn();
  expect(window.canSend(jpeg.length, wake)).toBe(false);
  window.acknowledge(40);
  window.acknowledge(46);
  window.noteProgress(20);
  expect(wake).not.toHaveBeenCalled();
  window.acknowledge(44);
  window.acknowledge(44);
  expect(wake).toHaveBeenCalledOnce();
  expect(window.canSend(jpeg.length)).toBe(true);
  await window.send(46, jpeg);
  expect(write).toHaveBeenCalledTimes(5);
  window.close();
});

it("adapts credit to measured flight time without applying Relay pacing at WAN RTT", async () => {
  vi.useFakeTimers();
  const window = new DirectPreviewJpegWindow(async () => {}, vi.fn());
  const image = jpegOfSize(80 * 1024);
  for (let seq = 1; seq <= 4; seq++) await window.send(seq, image);
  vi.advanceTimersByTime(80);
  window.acknowledge(1);
  vi.advanceTimersByTime(16);
  window.acknowledge(2);
  await window.send(5, image);
  await window.send(6, image);
  expect(window.canSend(image.length)).toBe(false);
  window.acknowledge(6);
  await window.send(7, image);
  expect(window.canSend(image.length)).toBe(true);
  window.close();
});

it("does not get stuck at one frame after a small scene shrinks the estimate", async () => {
  vi.useFakeTimers();
  const window = new DirectPreviewJpegWindow(async () => {}, vi.fn());
  await window.send(1, jpeg);
  await window.send(2, jpeg);
  vi.advanceTimersByTime(60);
  window.acknowledge(1);
  vi.advanceTimersByTime(60);
  window.acknowledge(2);
  const large = jpegOfSize(120 * 1024);
  await window.send(3, large);
  expect(window.canSend(large.length)).toBe(true);
  await window.send(4, large);
  expect(window.canSend(large.length)).toBe(false);
  window.close();
});

it("counts headers in the byte budget, lets a 2 MiB frame own the window and ignores closed generations", async () => {
  const write = vi.fn(async () => undefined);
  const window = new DirectPreviewJpegWindow(write, vi.fn());
  const large = jpegOfSize(2 * 1024 * 1024);
  await window.send(1, jpegOfSize(256 * 1024));
  expect(window.canSend(256 * 1024)).toBe(false);
  expect(window.canSend(large.length)).toBe(false);
  window.acknowledge(1);
  expect(window.canSend(large.length)).toBe(true);
  await window.send(2, large);
  const wake = vi.fn();
  expect(window.canSend(1, wake)).toBe(false);
  window.close();
  window.acknowledge(2);
  expect(wake).not.toHaveBeenCalled();
  expect(window.canSend(1)).toBe(false);
  expect(write).toHaveBeenCalledTimes(2);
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

it("extends the stall deadline only for real progress and never grants paint credit early", async () => {
  vi.useFakeTimers();
  const disconnect = vi.fn();
  const window = new DirectPreviewJpegWindow(async () => {}, disconnect);
  await window.send(1, jpegOfSize(1024 * 1024));
  for (let i = 1; i <= 3; i++) {
    vi.advanceTimersByTime(2500);
    window.noteProgress(i * 1024);
    expect(window.canSend(1)).toBe(false);
    expect(disconnect).not.toHaveBeenCalled();
  }
  vi.advanceTimersByTime(2999);
  window.noteProgress(3 * 1024);
  window.noteProgress(2 * 1024 * 1024);
  window.acknowledge(2);
  vi.advanceTimersByTime(1);
  expect(disconnect).toHaveBeenCalledOnce();
  await expect(window.send(3, jpeg)).rejects.toThrow();
});

it("restores Relay for oversized photos before queuing bytes in IPC", async () => {
  const write = vi.fn(async () => undefined);
  const window = new DirectPreviewJpegWindow(write, vi.fn());
  await expect(window.send(7, jpegOfSize(2 * 1024 * 1024 + 1))).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  window.close();
});
