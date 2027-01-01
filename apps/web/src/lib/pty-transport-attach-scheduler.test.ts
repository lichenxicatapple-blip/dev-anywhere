import { describe, expect, it, vi } from "vitest";
import { createPtyTransportAttachScheduler } from "./pty-transport-attach-scheduler";

function createHarness(options: { activeFallbackMs?: number; backgroundFallbackMs?: number } = {}) {
  let nextHandle = 0;
  let nextTimer = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, { callback: () => void; ms: number }>();
  const scheduler = createPtyTransportAttachScheduler({
    schedule: (callback) => {
      const handle = ++nextHandle;
      callbacks.set(handle, callback);
      return handle;
    },
    cancel: (handle) => callbacks.delete(handle),
    setTimer: (callback, ms) => {
      const handle = ++nextTimer;
      timers.set(handle, { callback, ms });
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => timers.delete(handle as unknown as number),
    activeFallbackMs: options.activeFallbackMs,
    backgroundFallbackMs: options.backgroundFallbackMs,
  });
  const flushFrame = (): void => {
    const next = callbacks.entries().next().value as [number, FrameRequestCallback] | undefined;
    if (!next) return;
    callbacks.delete(next[0]);
    next[1](performance.now());
  };
  const flushTimer = (): void => {
    const next = timers.entries().next().value as
      | [number, { callback: () => void; ms: number }]
      | undefined;
    if (!next) return;
    timers.delete(next[0]);
    next[1].callback();
  };
  return { callbacks, timers, flushFrame, flushTimer, scheduler };
}

describe("createPtyTransportAttachScheduler", () => {
  it("keeps background PTYs waiting until active sync completes, then admits one at a time", () => {
    const h = createHarness();
    const calls: string[] = [];

    h.scheduler.enqueue("hidden-1", "background", () => calls.push("hidden-1"));
    h.scheduler.enqueue("hidden-2", "background", () => calls.push("hidden-2"));
    h.scheduler.enqueue("active", "active", () => calls.push("active"));

    expect(calls).toEqual(["active"]);
    expect(h.callbacks.size).toBe(0);

    h.scheduler.markReady("active");
    expect(h.callbacks.size).toBe(1);
    h.flushFrame();
    expect(calls).toEqual(["active", "hidden-1"]);
    // hidden-2 waits until hidden-1 finishes instead of flooding the pipe 16ms later.
    expect(h.callbacks.size).toBe(0);

    h.scheduler.markReady("hidden-1");
    expect(h.callbacks.size).toBe(1);
    h.flushFrame();
    expect(calls).toEqual(["active", "hidden-1", "hidden-2"]);
  });

  it("releases stalled active or background PTYs via fallback timers", () => {
    const h = createHarness({ activeFallbackMs: 500, backgroundFallbackMs: 200 });
    const calls: string[] = [];

    h.scheduler.enqueue("active", "active", () => calls.push("active"));
    h.scheduler.enqueue("hidden-1", "background", () => calls.push("hidden-1"));
    h.scheduler.enqueue("hidden-2", "background", () => calls.push("hidden-2"));
    expect(calls).toEqual(["active"]);
    expect(h.callbacks.size).toBe(0);

    h.flushTimer();
    h.flushFrame();
    expect(calls).toEqual(["active", "hidden-1"]);
    expect(h.callbacks.size).toBe(0);

    h.flushTimer();
    h.flushFrame();
    expect(calls).toEqual(["active", "hidden-1", "hidden-2"]);
  });

  it("promotes a queued PTY without running its stale background task", () => {
    const h = createHarness();
    const background = vi.fn();
    const active = vi.fn();

    h.scheduler.enqueue("session", "background", background);
    h.scheduler.enqueue("session", "active", active);
    expect(h.callbacks.size).toBe(0);
    h.flushFrame();

    expect(active).toHaveBeenCalledTimes(1);
    expect(background).not.toHaveBeenCalled();
  });

  it("releases the last pending frame on unmount so another binding can schedule a fresh one", () => {
    const h = createHarness();
    const detach = h.scheduler.enqueue("old", "background", vi.fn());
    detach();
    expect(h.callbacks.size).toBe(0);
    const attach = vi.fn();
    h.scheduler.enqueue("new", "background", attach);
    h.flushFrame();
    expect(attach).toHaveBeenCalledOnce();
  });

  it("cancels an individual queued attach and clears the queue on dispose", () => {
    const h = createHarness();
    const first = vi.fn();
    const second = vi.fn();

    const cancelFirst = h.scheduler.enqueue("first", "background", first);
    h.scheduler.enqueue("second", "background", second);
    cancelFirst();
    h.scheduler.dispose();
    h.flushFrame();

    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(h.callbacks.size).toBe(0);
  });
});
