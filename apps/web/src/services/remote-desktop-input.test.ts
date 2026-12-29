import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesktopCipher,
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
const pixels = (dy: number, dx = 0) =>
  ({ kind: "wheel", x: 0.5, y: 0, buttons: 0, dy, dx }) as const;
const scroll = (dy: number, dx = 0) =>
  ({ kind: "scroll", x: 0.5, y: 0, buttons: 0, dx, dy }) as const;

function fixture(mode: "batch" | "pixel" = "batch") {
  vi.useFakeTimers();
  const pending: ((code?: RemoteDesktopErrorCode) => void)[] = [];
  const failed = vi.fn();
  const send = vi.fn(
    (_input: RemoteDesktopInput, _reliable: boolean, _canRelay?: () => boolean) =>
      new Promise<RemoteDesktopErrorCode | undefined>((resolve) => pending.push(resolve)),
  );
  const queue = new DesktopInputQueue(send, failed, mode);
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
  it("sends the first wheel step immediately and batches the remainder after 16ms", async () => {
    const { queue, send } = fixture();
    const step = pointer(0.5, 0, 1);
    for (let i = 0; i < 4; i++) void queue.send(step);
    await vi.advanceTimersByTimeAsync(15);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls.map(([event]) => event)).toEqual([step, pointer(0.5, 0, 3)]);
  });
  it("bounds scrolling and clears the tail on reversal, a drag and paste", async () => {
    const { queue, send, pending } = fixture();
    for (let i = 0; i < 50; i++) {
      void queue.send(pointer(0.1, 0, 1));
      await vi.advanceTimersByTimeAsync(16);
    }
    expect(send).toHaveBeenCalledTimes(8);
    void queue.send(pointer(0.4, 0, -1));
    pending[0]();
    await vi.advanceTimersByTimeAsync(30);
    expect(send).toHaveBeenLastCalledWith(pointer(0.4, 0, -1), false, expect.any(Function));
    void queue.send(pointer(0.4, 1));
    void queue.send(pointer(0.5, 1));
    void queue.send(pointer(0.6, 1));
    void queue.send(pointer(0.7, 0));
    const paste = { kind: "text", text: "test", clipboard: true, syncId: 1 } as const;
    void queue.send(paste);
    pending.forEach((p) => p());
    await vi.advanceTimersByTimeAsync(900);
    expect(send.mock.calls.slice(9).map(([v]) => v)).toEqual([
      pointer(0.4, 1),
      pointer(0.5, 1),
      pointer(0.7, 1),
      pointer(0.7),
      paste,
    ]);
  });
  it("flushes the exact drag endpoint before mouse-up without waiting for an 800ms ACK", async () => {
    const { queue, send, pending } = fixture();
    void queue.send(pointer(0.1, 1));
    void queue.send(pointer(0.2, 1));
    await vi.advanceTimersByTimeAsync(150);
    void queue.send(pointer(0.5, 1));
    void queue.send(pointer(0.8, 1));
    const end = { ...pointer(0.8), y: 0.25 };
    void queue.send(end);
    expect(send.mock.calls.map(([input]) => input)).toEqual([
      pointer(0.1, 1),
      pointer(0.2, 1),
      { ...end, buttons: 1 },
      end,
    ]);
    await vi.advanceTimersByTimeAsync(650);
    pending.forEach((ack) => ack());
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledTimes(4);
  });
  it("does not invent motion for clicks or an endpoint already sent", () => {
    const { queue, send } = fixture();
    const events = [pointer(0.1, 1), pointer(0.1), pointer(0.4, 1), pointer(0.7, 1), pointer(0.7)];
    events.forEach((event) => void queue.send(event));
    expect(send.mock.calls.map(([input]) => input)).toEqual(events);
  });
  it("uses the previous mask even for a partial up without a preceding move", () => {
    const { queue, send } = fixture();
    void queue.send(pointer(0.1, 3));
    void queue.send(pointer(0.2, 1));
    void queue.send(pointer(0.4));
    expect(send.mock.calls.map(([input]) => input)).toEqual([
      pointer(0.1, 3),
      pointer(0.2, 3),
      pointer(0.2, 1),
      pointer(0.4, 1),
      pointer(0.4),
    ]);
  });
  it.each(["in-flight", "rate"])(
    "keeps the reserved release slot at the %s limit",
    async (limit) => {
      const { queue, send, pending, failed } = fixture();
      void queue.send(pointer(0.1, 1));
      const count = limit === "rate" ? 104 : 24;
      for (let i = 1; i < count; i++) {
        if (limit === "rate") {
          pending[i - 1]();
          await vi.advanceTimersByTimeAsync(0);
        }
        void queue.send(key(true));
      }
      void queue.send(pointer(0.7, 1));
      void queue.send(pointer(0.7));
      expect(send).toHaveBeenCalledTimes(count + 1);
      expect(send).toHaveBeenLastCalledWith(pointer(0.7), false);
      expect(failed).not.toHaveBeenCalled();
    },
  );
  it("drains older deliveries before a single reliable release for a partial button-up", async () => {
    const { queue, send, pending } = fixture();
    void queue.send(pointer(0.1, 3));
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
    const secret = await crypto.subtle.importKey(
      "raw",
      crypto.getRandomValues(new Uint8Array(32)),
      "HKDF",
      false,
      ["deriveKey"],
    );
    const proxy = new DesktopCipher(secret, scope.bindingId, ack.leaseId, "p2c");
    const route = new OrderedInputRoute<RemoteDesktopDirectInput, RemoteDesktopInputAck>(
      scope,
      ack.leaseId,
      RemoteDesktopInputAckSchema,
      new DesktopCipher(secret, scope.bindingId, ack.leaseId, "c2p"),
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
      data: await proxy.sealInput({ ...ack, inputSeq: 2, success: false, code: "input_failed" }),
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
  it("uses symmetric rounding and signed remainders for pixels without changing line/page gain", () => {
    const acc = new DesktopWheelAccumulator();
    expect(acc.consume(0, 240, 0, 10)).toEqual({ wheel: 17 });
    expect(acc.consume(-7, -7, 0, 20)).toEqual({ wheel: -1, wheelX: -1 });
    expect(acc.consume(-7, -7, 0, 30)).toEqual({});
    expect(acc.consume(7, 7, 0, 40)).toEqual({ wheel: 1, wheelX: 1 });
    expect(acc.consume(0, 3, 1, 50)).toEqual({ wheel: 4 });
    expect(acc.consume(0, 1, 2, 60)).toEqual({ wheel: 16 });
    expect(acc.consume(0, 1, 2, 70)).toEqual({ wheel: 17 });
    expect(acc.consume(0, 1, 2, 80)).toEqual({ wheel: 17 });
    expect(acc.consume(NaN, Infinity, 0, 90)).toEqual({});
    expect(acc.consume(0, 6, 0, 100)).toEqual({});
    expect(acc.consume(0, 6, 0, 300)).toEqual({});
    expect(acc.consume(0, 6, 0, 310)).toEqual({ wheel: 1 });
  });
  it.each([10, 11, 12, -10, -12])("keeps each slow %ipx notch and integrates fast glides", (dy) => {
    const acc = new DesktopWheelAccumulator();
    for (let i = 0; i < 10; ++i) {
      expect(acc.consume(0, dy, 0, i * 80)).toEqual({ wheel: Math.sign(dy) });
    }
    acc.reset();
    let sum = 0;
    for (let i = 0; i < 140; ++i) {
      sum += acc.consume(0, dy, 0, i * 8).wheel ?? 0;
      expect(Math.abs(sum * 14 - (i + 1) * dy)).toBeLessThanOrEqual(7);
    }
  });
  it("preserves fractional travel on both axes without a zero packet or legacy notch gain", async () => {
    const { queue, send } = fixture("pixel");
    void queue.send(pixels(-0.75, 0.5));
    expect(send).not.toHaveBeenCalled();
    void queue.send(pixels(-0.75, 0.5));
    expect(send.mock.calls[0]![0]).toEqual(scroll(-1, 1));
    void queue.send(pixels(-0.5, 0.25));
    void queue.send(pixels(0, 0.75));
    await vi.advanceTimersByTimeAsync(15);
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    void queue.send(pixels(10));
    await vi.advanceTimersByTimeAsync(80);
    void queue.send(pixels(10));
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      scroll(-1, 1),
      scroll(-1, 1),
      scroll(10),
      scroll(10),
    ]);
  });
  it("splits both axes at 480px, preserves displacement and bounds long tails to three packets", async () => {
    const { queue, send } = fixture("pixel");
    void queue.send(pixels(1287, -901));
    expect(send.mock.calls[0]![0]).toEqual(scroll(480, -480));
    await vi.advanceTimersByTimeAsync(32);
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      scroll(480, -480),
      scroll(480, -421),
      scroll(327),
    ]);
    void queue.send(pixels(10_000, -10_000));
    await vi.advanceTimersByTimeAsync(100);
    expect(send.mock.calls.slice(3).map(([e]) => e)).toEqual(Array(3).fill(scroll(480, -480)));
  });
  it("drops only the reversed axis even below one pixel and resets stale fractions and modes", async () => {
    const { queue, send } = fixture("pixel");
    void queue.send(pixels(1));
    void queue.send(pixels(18.5, 6));
    void queue.send(pixels(-0.5));
    await vi.advanceTimersByTimeAsync(16);
    void queue.send(pixels(-0.5));
    await vi.advanceTimersByTimeAsync(16);
    void queue.send(pixels(-0.75));
    await vi.advanceTimersByTimeAsync(201);
    void queue.send(pixels(-0.5));
    void queue.send({ ...pixels(-3, 1), mode: 1 });
    await vi.advanceTimersByTimeAsync(16);
    void queue.send({ ...pixels(1), mode: 2 });
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      scroll(1),
      scroll(0, 6),
      scroll(-1),
      scroll(-96, 32),
      scroll(400),
    ]);
  });
  it("does not carry a pixel tail across modifiers, large target jumps, touches, or button edges", async () => {
    const { queue, send } = fixture("pixel");
    void queue.send(pixels(1));
    void queue.send(pixels(32));
    void queue.send({ ...pixels(2), modifiers: 1 });
    await vi.advanceTimersByTimeAsync(16);
    void queue.send(pixels(33));
    void queue.send({ ...pixels(3), x: 0.6 });
    await vi.advanceTimersByTimeAsync(16);
    void queue.send(pixels(34));
    void queue.send({ ...pixels(4), start: true });
    await vi.advanceTimersByTimeAsync(16);
    void queue.send(pixels(35));
    void queue.send({ ...pixels(5), buttons: 3 });
    await vi.advanceTimersByTimeAsync(16);
    void queue.send({ ...pixels(36), buttons: 3 });
    void queue.send(key(true));
    await vi.advanceTimersByTimeAsync(16);
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      scroll(1),
      scroll(2),
      { ...scroll(3), x: 0.6 },
      scroll(4),
      pointer(0.5, 3),
      { ...scroll(5), buttons: 3 },
      key(true),
    ]);
  });
  it("expires original sample segments behind eight outstanding pixel packets without delaying release", async () => {
    const { queue, send, pending } = fixture("pixel");
    for (let i = 0; i < 8; i++) {
      void queue.send(pixels(10));
      await vi.advanceTimersByTimeAsync(16);
    }
    void queue.send(pixels(700, 550));
    await vi.advanceTimersByTimeAsync(100);
    void queue.send(pixels(15, 30));
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledTimes(8);
    pending[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls[8]![0]).toEqual(scroll(15, 30));
    void queue.send(pixels(320));
    void queue.send(release);
    expect(send.mock.calls[9]![0]).toEqual(release);
    pending.forEach((ack) => ack());
    await vi.advanceTimersByTimeAsync(850);
    expect(send).toHaveBeenCalledTimes(10);
  });
  it("preserves a 960px flick and splits only at the batch packet boundary", async () => {
    const { queue, send } = fixture("batch");
    void queue.send(pixels(960, -700));
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(32);
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      pointer(0.5, 0, 24, -24),
      pointer(0.5, 0, 24, -24),
      pointer(0.5, 0, 21, -2),
    ]);
  });
  it.each([
    [150, "batch"],
    [300, "batch"],
    [150, "pixel"],
    [300, "pixel"],
  ] as const)(
    "preserves scroll distance through %ims ACKs and bounds the %s pipeline",
    async (rtt, mode) => {
      vi.useFakeTimers();
      let outstanding = 0;
      let peak = 0;
      const units: number[] = [];
      const queue = new DesktopInputQueue(
        async (input) => {
          if (input.kind === "pointer") units.push(input.wheel!);
          if (input.kind === "scroll") units.push(input.dy);
          peak = Math.max(peak, ++outstanding);
          await new Promise((resolve) => setTimeout(resolve, rtt));
          --outstanding;
          return undefined;
        },
        vi.fn(),
        mode,
      );
      for (let i = 0; i < 10; i++) {
        void queue.send(pixels(240));
        await vi.advanceTimersByTimeAsync(16);
      }
      await vi.advanceTimersByTimeAsync(1000);
      expect(peak).toBe(8);
      expect(outstanding).toBe(0);
      expect(units.every((v) => v > 0 && v <= (mode === "pixel" ? 480 : 24))).toBe(true);
      expect(units.reduce((sum, n) => sum + n, 0)).toBe(
        mode === "pixel" ? 2400 : Math.round(2400 / 14),
      );
    },
  );
  it("does not let fresh samples renew older queued ticks or delay releases", async () => {
    const { queue, send, pending } = fixture("batch");
    for (let i = 0; i < 8; ++i) {
      void queue.send(pixels(14));
      await vi.advanceTimersByTimeAsync(16);
    }
    void queue.send(pixels(98, 70));
    await vi.advanceTimersByTimeAsync(100);
    void queue.send(pixels(42));
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledTimes(8);
    pending[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls[8]![0]).toEqual(pointer(0.5, 0, 3));
    void queue.send(pixels(70));
    void queue.send(release);
    expect(send.mock.calls[9]![0]).toEqual(release);
    pending.forEach((p) => p());
    await vi.advanceTimersByTimeAsync(210);
    expect(send).toHaveBeenCalledTimes(10);
  });
  it("limits the unsent tail to three packets even during a long flick", async () => {
    const { queue, send } = fixture("batch");
    void queue.send(pixels(14));
    for (let i = 0; i < 30; i++) void queue.send(pixels(336));
    await vi.advanceTimersByTimeAsync(100);
    expect(send.mock.calls.map(([e]) => e.kind === "pointer" && e.wheel)).toEqual([1, 24, 24, 24]);
  });
  it("uses the normal rate budget for wheels and keeps release capacity free", async () => {
    vi.useFakeTimers();
    const sent: RemoteDesktopInput[] = [];
    const queue = new DesktopInputQueue(
      async (input) => {
        sent.push(input);
        return undefined;
      },
      vi.fn(),
      "batch",
    );
    for (let i = 0; i < 104; ++i) await queue.send(key(true));
    void queue.send(pixels(28));
    expect(sent).toHaveLength(104);
    expect(await queue.send(key(false))).toBe(true);
    expect(sent.at(-1)).toEqual(key(false));
    await vi.advanceTimersByTimeAsync(900);
    void queue.send(pixels(42));
    await vi.advanceTimersByTimeAsync(99);
    expect(sent).toHaveLength(105);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.at(-1)).toEqual(pointer(0.5, 0, 3));
  });
  it("coalesces nearby samples and clears only the reversing axis, even before a full step", async () => {
    const { queue, send } = fixture("batch");
    void queue.send(pointer(0.5, 0, 4));
    void queue.send(pointer(0.5, 0, 6, -2));
    void queue.send(pointer(0.51, 0, 8, -3));
    await vi.advanceTimersByTimeAsync(16);
    expect(send.mock.calls[1]![0]).toEqual(pointer(0.51, 0, 14, -5));
    void queue.send(pixels(56, -42));
    void queue.send(pixels(-1));
    await vi.advanceTimersByTimeAsync(16);
    expect(send.mock.calls[2]![0]).toEqual(pointer(0.5, 0, undefined, -3));
    void queue.send(pixels(-6));
    await vi.advanceTimersByTimeAsync(16);
    expect(send.mock.calls[3]![0]).toEqual(pointer(0.5, 0, -1));
  });
  it("keeps wheel bursts on the same target, gesture, button mask and modifier state", async () => {
    const { queue, send } = fixture("batch");
    void queue.send(pixels(14));
    void queue.send(pixels(28));
    void queue.send({ ...pixels(42), modifiers: 1 });
    await vi.advanceTimersByTimeAsync(16);
    void queue.send(pixels(56));
    void queue.send({ ...pixels(70), x: 0.9 });
    await vi.advanceTimersByTimeAsync(16);
    void queue.send({ ...pixels(84), x: 0.9 });
    void queue.send({ ...pixels(14), x: 0.9, start: true });
    await vi.advanceTimersByTimeAsync(16);
    void queue.send({ ...pixels(28), x: 0.9 });
    void queue.send({ ...pixels(14), x: 0.9, buttons: 1 });
    await vi.advanceTimersByTimeAsync(16);
    void queue.send({ ...pixels(42), x: 0.9, buttons: 1 });
    void queue.send(key(true));
    await vi.advanceTimersByTimeAsync(16);
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      pointer(0.5, 0, 1),
      pointer(0.5, 0, 3),
      pointer(0.9, 0, 5),
      pointer(0.9, 0, 1),
      pointer(0.9, 1),
      pointer(0.9, 1, 1),
      key(true),
    ]);
  });
  it("keeps a button mask edge separate from batched scrolling", async () => {
    const { queue, send } = fixture();
    void queue.send(pointer(0.3, 0, undefined, 4));
    void queue.send(pointer(0.3, 1, 5, 2));
    await vi.advanceTimersByTimeAsync(16);
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      pointer(0.3, 0, undefined, 4),
      pointer(0.3, 1),
      pointer(0.3, 1, 5, 2),
    ]);
  });
});
