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
const loadSpeakerSample = vi.hoisted(() => vi.fn());
vi.mock("./speaker-profile", () => ({ loadSpeakerSample }));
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
  loadSpeakerSample.mockResolvedValue(saved ? new Uint8Array(96000) : undefined);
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
  it("can verify a fresh recording in settings and close without starting a chat turn", () => {
    vi.stubGlobal("WebSocket", Socket);
    Socket.sockets = [];
    const verified = vi.fn();
    const lock = new SpeakerLock({
      url: "wss://relay.example/voice/speaker",
      state: vi.fn(),
      verified,
      failed: vi.fn(),
    });
    lock.resume();
    speak(lock, 170);
    const ws = Socket.sockets[0];
    ws.onopen?.();
    expect(verified).not.toHaveBeenCalled();
    ws.message({ type: "ready" });
    expect(ws.close).toHaveBeenCalledOnce();
    expect(verified).toHaveBeenCalledOnce();
    expect(verified.mock.calls[0][0].length).toBe(170 * 640);
    expect(loadSpeakerSample).not.toHaveBeenCalled();
    speak(lock, 180);
    expect(ws.send).toHaveBeenCalledOnce();
    expect(Socket.sockets).toHaveLength(1);
  });
  it("never enrolls a speaker from chat audio if the recording disappears", async () => {
    const { lock, state, failed, final } = await setup(false);
    expect(state).toHaveBeenLastCalledWith("failed");
    expect(failed).toHaveBeenCalledWith("phrase");
    speak(lock, 165);
    expect(Socket.sockets).toHaveLength(0);
    expect(final).not.toHaveBeenCalled();
    lock.dispose();
  });
  it("pauses instead of requesting a new recording when the saved sample is rejected", async () => {
    const { lock, state, failed, final } = await setup();
    Socket.sockets[0].message({ type: "error", code: "phrase" });
    expect(state).toHaveBeenLastCalledWith("failed");
    expect(failed).toHaveBeenCalledWith("phrase");
    await vi.advanceTimersByTimeAsync(3000);
    speak(lock, 165);
    expect(Socket.sockets).toHaveLength(1);
    expect(final).not.toHaveBeenCalled();
    lock.dispose();
  });
  it("rejects a short recording in settings without sending it for verification", () => {
    vi.stubGlobal("WebSocket", Socket);
    Socket.sockets = [];
    const state = vi.fn();
    const lock = new SpeakerLock({
      url: "wss://relay.example/voice/speaker",
      state,
      verified: vi.fn(),
      failed: vi.fn(),
    });
    lock.resume();
    speak(lock);
    expect(state).toHaveBeenLastCalledWith("too-short");
    expect(Socket.sockets).toHaveLength(0);
    lock.dispose();
  });
  it("waits for the last utterance and accepts multiple smart turns including a delayed tail", async () => {
    const { lock, ready, checking, final } = await setup();
    const ws = await ready();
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
