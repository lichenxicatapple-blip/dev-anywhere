import { afterEach, describe, expect, it, vi } from "vitest";
import { SpeakerLock } from "./speaker-lock";

class Socket {
  static OPEN = 1;
  static sockets: Socket[] = [];
  readyState = 1;
  bufferedAmount = 0;
  send = vi.fn();
  close = vi.fn();
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor() {
    Socket.sockets.push(this);
  }
  message(data: object) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}
const profile = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));
vi.mock("./speaker-profile", () => ({ profileForSession: () => profile }));
function speak(lock: SpeakerLock, frames = 19) {
  lock.start();
  for (let i = 0; i < frames; i++)
    lock.frame({ pcm: new Uint8Array(640), speechProbability: 1, activityLevel: 1 });
  lock.end();
}
async function setup(saved = true) {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  Socket.sockets = [];
  profile.load.mockResolvedValue(saved ? new Uint8Array(96000) : undefined);
  const options = {
    url: "wss://relay.example/voice/speaker",
    state: vi.fn(),
    cue: vi.fn(async () => {}),
    checking: vi.fn(),
    final: vi.fn(),
    failed: vi.fn(),
    interrupted: vi.fn(),
  };
  const lock = new SpeakerLock(options);
  await lock.load();
  lock.resume();
  const ready = async () => {
    const ws = Socket.sockets.at(-1)!;
    ws.onopen?.();
    ws.message({ type: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    return ws;
  };
  return { lock, ready, ...options };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
describe("speaker lock", () => {
  it("stores only a verified phrase and never posts enrollment to chat", async () => {
    const { lock, ready, state, final } = await setup(false);
    speak(lock);
    expect(state).toHaveBeenLastCalledWith("too-short");
    await vi.advanceTimersByTimeAsync(0);
    speak(lock, 165);
    Socket.sockets[0].message({ type: "error", code: "phrase" });
    expect(profile.save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    speak(lock, 165);
    const ws = await ready();
    expect(ws.send.mock.calls[0][0].byteLength).toBe(165 * 640);
    expect(profile.save).toHaveBeenCalledOnce();
    expect(final).not.toHaveBeenCalled();
    lock.dispose();
  });
  it("waits for the last utterance and accepts multiple smart turns including a delayed tail", async () => {
    const { lock, ready, checking, final } = await setup();
    const ws = await ready();
    expect(profile.save).not.toHaveBeenCalled();
    speak(lock);
    speak(lock);
    expect(ws.send.mock.calls.slice(1, 5).map(([b]) => b.byteLength)).toEqual([
      3200, 3200, 3200, 2560,
    ]);
    ws.message({ type: "ignored" });
    expect(checking).toHaveBeenLastCalledWith(true);
    expect(final).not.toHaveBeenCalled();
    ws.message({ type: "final", text: "第一句" });
    expect(checking).toHaveBeenLastCalledWith(false);
    ws.message({ type: "final", text: "还有最后一句" });
    expect(final.mock.calls).toEqual([["第一句"], ["还有最后一句"]]);
    lock.pause();
    ws.message({ type: "final", text: "过期的结果" });
    expect(final).toHaveBeenCalledTimes(2);
    lock.dispose();
  });
  it("re-registers after disconnect, ignores stale events and pauses on exhaustion", async () => {
    const { lock, ready, failed, state, final, interrupted } = await setup();
    const ws = await ready();
    speak(lock);
    ws.onclose?.();
    ws.message({ type: "final", text: "过期" });
    expect(state).toHaveBeenLastCalledWith("retrying");
    await vi.advanceTimersByTimeAsync(1000);
    Socket.sockets[1].onclose?.();
    await vi.advanceTimersByTimeAsync(2000);
    Socket.sockets[2].onclose?.();
    expect(failed).toHaveBeenCalledOnce();
    expect(interrupted).toHaveBeenCalledOnce();
    expect(final).not.toHaveBeenCalled();
    lock.dispose();
  });
  it("cancels registration and the retry timer on exit", async () => {
    const { lock, state } = await setup();
    const ws = Socket.sockets[0];
    ws.onclose?.();
    lock.dispose();
    ws.message({ type: "ready" });
    await vi.advanceTimersByTimeAsync(40000);
    expect(state).not.toHaveBeenCalledWith("locked");
    expect(Socket.sockets).toHaveLength(1);
  });
});
