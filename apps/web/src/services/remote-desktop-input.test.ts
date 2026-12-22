import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RemoteDesktopInputAckSchema,
  type RemoteDesktopDirectInput,
  type RemoteDesktopErrorCode,
  type RemoteDesktopInput,
  type RemoteDesktopInputAck,
} from "@dev-anywhere/shared";
import { OrderedInputRoute } from "./device-preview-input-route";
import { DesktopInputQueue, DesktopWheelAccumulator } from "./remote-desktop-input";

const pointer = (x: number, buttons = 0, wheel?: number, wheelX?: number) =>
  ({
    kind: "pointer",
    x,
    y: 0,
    buttons,
    ...(wheel !== undefined ? { wheel } : {}),
    ...(wheelX !== undefined ? { wheelX } : {}),
  }) as const;
const key = (down: boolean) => ({ kind: "key", keysym: 65, down }) as const;
const release = { kind: "release" } as const;

function fixture(multiWheel = false) {
  vi.useFakeTimers();
  const pending: ((code?: RemoteDesktopErrorCode) => void)[] = [];
  const failed = vi.fn();
  const send = vi.fn(
    (_input: RemoteDesktopInput, _reliable: boolean) =>
      new Promise<RemoteDesktopErrorCode | undefined>((resolve) => pending.push(resolve)),
  );
  const queue = new DesktopInputQueue(send, failed, multiWheel);
  return { pending, send, queue, failed };
}

describe("desktop input admission", () => {
  afterEach(() => vi.useRealTimers());
  it("keeps just one hover outstanding at 800ms RTT and never releases for a dropped move", async () => {
    const { queue, send, failed, pending } = fixture();
    for (let i = 0; i < 50; i++) {
      void queue.send(pointer(i / 50));
      await vi.advanceTimersByTimeAsync(16);
    }
    expect(send).toHaveBeenCalledTimes(1);
    pending[0]("forbidden");
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenLastCalledWith(pointer(49 / 50), false);
    expect(failed).not.toHaveBeenCalled();
    pending[1]("input_failed");
    await vi.advanceTimersByTimeAsync(600);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("pipelines three steps of a wheel burst at 26ms intervals without waiting for a relay ACK", async () => {
    const { queue, send, pending } = fixture();
    const step = pointer(0.5, 0, 1);
    for (let i = 0; i < 4; i++) void queue.send(step);
    expect(send).toHaveBeenCalledTimes(1);
    for (const inFlight of [1, 2]) {
      await vi.advanceTimersByTimeAsync(25);
      expect(send).toHaveBeenCalledTimes(inFlight);
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(inFlight + 1);
    }
    await vi.advanceTimersByTimeAsync(800 - 2 * 26);
    expect(send.mock.calls.map(([event]) => event)).toEqual([step, step, step]);
    pending.forEach((ack) => ack());
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledTimes(3);
  });
  it("bounds scrolling and clears the tail on reversal, a drag and paste", async () => {
    const { queue, send, pending } = fixture();
    for (let i = 0; i < 50; i++) {
      void queue.send(pointer(0.1, 0, 1));
      await vi.advanceTimersByTimeAsync(16);
    }
    expect(send).toHaveBeenCalledTimes(3);
    void queue.send(pointer(0.4, 0, -1));
    pending[0]();
    await vi.advanceTimersByTimeAsync(30);
    expect(send).toHaveBeenLastCalledWith(pointer(0.4, 0, -1), false);
    void queue.send(pointer(0.4, 1));
    void queue.send(pointer(0.5, 1));
    void queue.send(pointer(0.6, 1));
    void queue.send(pointer(0.7, 0));
    const paste = { kind: "text", text: "test", clipboard: true, syncId: 1 } as const;
    void queue.send(paste);
    pending.forEach((p) => p());
    await vi.advanceTimersByTimeAsync(900);
    expect(send.mock.calls.slice(4).map(([v]) => v)).toEqual([
      pointer(0.4, 1),
      pointer(0.5, 1),
      pointer(0.7),
      paste,
    ]);
  });
  it("drains older deliveries before a single reliable release for a partial button-up", async () => {
    const { queue, send, pending } = fixture();
    void queue.send(pointer(0, 3));
    void queue.send(pointer(0.1, 1));
    void queue.send(key(false));
    pending[1]("forbidden");
    pending[2]("rate_limited");
    await vi.advanceTimersByTimeAsync(600);
    expect(await queue.send(key(true))).toBe(false);
    expect(send).toHaveBeenCalledTimes(3);
    pending[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenLastCalledWith(release, true);
    pending[3]();
    await vi.advanceTimersByTimeAsync(0);
    void queue.send(key(true));
    expect(send).toHaveBeenCalledTimes(5);
  });
  it("freezes a failed blur until the last direct input finishes its ordered WS fallback", async () => {
    vi.useFakeTimers();
    const scope = { bindingId: "binding", proxyId: "proxy" };
    const ack = { scope, grantEpoch: 2, leaseId: "lease" };
    const route = new OrderedInputRoute<RemoteDesktopDirectInput, RemoteDesktopInputAck>(
      scope,
      ack.leaseId,
      RemoteDesktopInputAckSchema,
    );
    const channel = Object.assign(new EventTarget(), {
      readyState: "open",
      send: vi.fn(),
      close: vi.fn(),
    });
    const signal = new AbortController().signal;
    route.authorize(ack.grantEpoch);
    route.attach(channel as unknown as RTCDataChannel);
    const failed = vi.fn();
    let seq = 0;
    const relay = vi.fn(async (inputSeq: number, _input: RemoteDesktopInput) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      return { ...ack, inputSeq, success: true };
    });
    const queue = new DesktopInputQueue(async (input, reliable) => {
      const inputSeq = ++seq;
      const result = await route.send(
        { grantEpoch: ack.grantEpoch, displayGeneration: 1, inputSeq, input },
        signal,
        () => relay(inputSeq, input),
        reliable,
      );
      return result.code;
    }, failed);
    void queue.send(key(true));
    const blur = queue.send(release);
    const late = new MessageEvent("message", {
      data: JSON.stringify({ ...ack, inputSeq: 2, success: false, code: "input_failed" }),
    });
    channel.dispatchEvent(late);
    expect(await blur).toBe(false);
    expect(await queue.send(key(true))).toBe(false);
    await vi.advanceTimersByTimeAsync(850);
    expect(relay.mock.calls).toEqual([[1, key(true)]]);
    channel.dispatchEvent(late);
    await vi.advanceTimersByTimeAsync(599);
    expect(seq).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(relay.mock.calls).toEqual([
      [1, key(true)],
      [3, release],
    ]);
    expect(await queue.send(key(true))).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(failed).not.toHaveBeenCalled();
    expect(seq).toBe(3);
    queue.close();
    route.close();
  });
  it("reserves release slots, suppresses blur and fences old replies after a revoke", async () => {
    const { queue, send, pending, failed } = fixture();
    for (let i = 0; i < 24; i++) void queue.send(key(true));
    expect(await queue.send(key(true))).toBe(false);
    expect(failed).toHaveBeenCalledWith("rate_limited");
    failed.mockClear();
    void queue.send(key(false));
    void queue.send(release);
    expect(send).toHaveBeenCalledTimes(26);
    pending[25]("transport");
    queue.close();
    pending.forEach((p) => p("forbidden"));
    await vi.advanceTimersByTimeAsync(900);
    expect(send).toHaveBeenCalledTimes(26);
    expect(failed).not.toHaveBeenCalled();
  });
  it("converts mouse notches, line/page units, slow trackpad glides and direction flips accurately", () => {
    const acc = new DesktopWheelAccumulator();
    expect(acc.consume(0, 100, 0, 1000)).toEqual({ wheel: 4 });
    expect(acc.consume(0, -10, 0, 1020)).toEqual({ wheel: -1 });
    expect(acc.consume(0, 3, 1, 1300)).toEqual({ wheel: 4 });
    expect(acc.consume(0, 1, 2, 1600)).toEqual({ wheel: 16 });
    expect(acc.consume(2, 6, 0, 2000)).toEqual({ wheel: 1 });
    expect(acc.consume(0, 6, 0, 2016)).toEqual({});
    expect(acc.consume(0, 6, 0, 2032)).toEqual({});
    expect(acc.consume(0, 6, 0, 2048)).toEqual({});
    expect(acc.consume(0, 6, 0, 2064)).toEqual({ wheel: 1 });
    expect(acc.consume(-48, 0, 0, 2500)).toEqual({ wheelX: -2 });
  });
  it("coalesces multi-step vertical and horizontal scrolls on v4 and keeps legacy v1-v3 on ±1", async () => {
    const { queue, send, pending } = fixture(true);
    void queue.send(pointer(0.5, 0, 4));
    void queue.send(pointer(0.5, 0, 6, -2));
    void queue.send(pointer(0.6, 0, 8, -3));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(pointer(0.5, 0, 4), false);
    await vi.advanceTimersByTimeAsync(16);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(pointer(0.6, 0, 14, -5), false);
    // Direction reversal clears opposite-direction queued delta immediately.
    for (let i = 0; i < 6; i++) void queue.send(pointer(0.6, 0, 10));
    void queue.send(pointer(0.7, 0, -5));
    await vi.advanceTimersByTimeAsync(16);
    expect(send).toHaveBeenLastCalledWith(pointer(0.7, 0, -5), false);
    pending.forEach((ack) => ack());

    const legacy = fixture(false);
    void legacy.queue.send(pointer(0.3, 0, undefined, 4));
    expect(legacy.send).not.toHaveBeenCalled();
    void legacy.queue.send(pointer(0.3, 0, 5, 2));
    expect(legacy.send).toHaveBeenCalledWith(pointer(0.3, 0, 1), false);
  });
});
