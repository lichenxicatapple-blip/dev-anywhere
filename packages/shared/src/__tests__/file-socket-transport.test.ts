import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileSocketTransport } from "../file-socket-transport.js";

function setup(side: "relay" | "proxy" = "relay") {
  const socket = Object.assign(new EventEmitter(), {
    bufferedAmount: 0,
    readyState: 1,
    ping: vi.fn<(data: string, mask: boolean, cb: (err?: Error) => void) => void>(),
    send: vi.fn(),
  });
  const failed = vi.fn();
  const answered = vi.fn();
  const dropped = vi.fn();
  const wire = new FileSocketTransport(socket, { side, failed, answered, dropped });
  return { socket, wire, failed, answered, dropped };
}

describe("file WebSocket transport", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["relay", "proxy"] as const)(
    "coalesces %s probes and ignores empty and stale pongs",
    (side) => {
      const { socket, wire, failed, answered } = setup(side);
      wire.probe();
      wire.probe();
      expect(socket.ping).toHaveBeenCalledOnce();
      const [first, mask, written] = socket.ping.mock.calls[0];
      expect(mask).toBe(side === "proxy");
      socket.emit("pong", Buffer.from(first)); // pong may precede the local callback
      wire.probe();
      const [second, , sent] = socket.ping.mock.calls[1];
      expect(second).not.toBe(first);
      sent();
      written(new Error("late"));
      socket.emit("pong", Buffer.alloc(0));
      socket.emit("pong", Buffer.from(first));
      vi.advanceTimersByTime(side === "relay" ? 2_999 : 4_999);
      expect(failed).not.toHaveBeenCalled();
      socket.emit("pong", Buffer.from(second));
      vi.advanceTimersByTime(45_000);
      expect(answered).toHaveBeenCalledTimes(2);
      expect(failed).not.toHaveBeenCalled();
    },
  );

  it("accounts for a slow send queue, then starts the full RTT budget on write", () => {
    const { socket, wire, failed } = setup();
    socket.bufferedAmount = 4 * 1024 * 1024;
    wire.probe();
    for (let i = 0; i < 12; i++) {
      socket.bufferedAmount -= 256 * 1024;
      vi.advanceTimersByTime(1_000);
    }
    socket.ping.mock.calls[0][2]();
    vi.advanceTimersByTime(2_999);
    expect(failed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(failed).toHaveBeenCalledWith("pong-timeout");
  });

  it("bounds an unwritten ping even if no callback ever arrives", () => {
    const { wire, failed } = setup();
    wire.probe();
    vi.advanceTimersByTime(10_000);
    expect(failed).toHaveBeenCalledWith("write-stalled");
  });

  it("allows credit progress to defer a verdict without accepting it as a pong", () => {
    const { wire, socket, answered, failed } = setup();
    wire.probe();
    socket.ping.mock.calls[0][2]();
    for (let i = 0; i < 15; i++) {
      expect(failed).not.toHaveBeenCalled();
      wire.progress();
      vi.advanceTimersByTime(2_000);
    }
    expect(failed).toHaveBeenCalledWith("pong-timeout");
    expect(answered).not.toHaveBeenCalled();
  });

  it("replaces the pre-sleep challenge instead of timing out a resumed socket", () => {
    const { wire, socket, failed, answered } = setup("proxy");
    wire.probe();
    const [old, , written] = socket.ping.mock.calls[0];
    written();
    vi.setSystemTime(Date.now() + 60_000);
    vi.advanceTimersByTime(1_000);
    expect(socket.ping).toHaveBeenCalledTimes(2);
    socket.emit("pong", Buffer.from(old));
    expect(answered).not.toHaveBeenCalled();
    socket.emit("pong", Buffer.from(socket.ping.mock.calls[1][0]));
    vi.advanceTimersByTime(10_000);
    expect(answered).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
  });

  it("rate limits malformed frame reports and removes its own listeners on disposal", () => {
    const { wire, socket, dropped, failed } = setup();
    const normal = vi.fn();
    socket.on("pong", normal);
    for (let i = 0; i < 100; i++) wire.drop("binary");
    expect(dropped).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
    wire.drop("control");
    expect(dropped).toHaveBeenLastCalledWith("control", 101);
    wire.probe();
    wire.dispose();
    socket.ping.mock.calls[0][2](new Error("late error"));
    socket.emit("pong", Buffer.alloc(0));
    vi.advanceTimersByTime(60_000);
    expect(normal).toHaveBeenCalledOnce();
    expect(socket.listenerCount("pong")).toBe(1);
    expect(failed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
