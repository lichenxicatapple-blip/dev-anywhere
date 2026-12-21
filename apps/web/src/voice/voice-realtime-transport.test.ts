import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectRealtimeVoice } from "./voice-realtime-transport";

vi.mock("@/lib/relay-client-token", () => ({ getRelayClientToken: () => "test + token" }));
const sockets: Socket[] = [];
class Socket {
  static OPEN = 1;
  readyState = 0;
  binaryType = "";
  bufferedAmount = 0;
  onopen = vi.fn();
  onerror = vi.fn();
  onclose = vi.fn();
  onmessage = vi.fn();
  send = vi.fn();
  close = vi.fn();
  constructor(readonly url: string) {
    sockets.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen();
  }
}
function setup() {
  const events = { onAudio: vi.fn(), onMessage: vi.fn(), onError: vi.fn() };
  const transport = connectRealtimeVoice({ sessionId: "s", sessionTitle: "演示", ...events });
  return { transport, ...events };
}

describe("duplex transport", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", Socket);
    sockets.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it("uses the authenticated realtime path and accepts validated text and aligned binary frames", () => {
    const { transport, onAudio, onMessage } = setup();
    const ws = sockets[0];
    expect(new URL(ws.url).pathname).toBe("/voice/realtime");
    expect(new URL(ws.url).searchParams.get("token")).toBe("test + token");
    expect(ws.binaryType).toBe("arraybuffer");
    ws.open();
    expect(JSON.parse(ws.send.mock.calls[0][0])).toEqual({
      type: "start",
      sessionId: "s",
      sessionTitle: "演示",
    });
    const ready = { type: "ready", dialogId: "test", speaker: "S_demo" };
    ws.onmessage({ data: "invalid" });
    ws.onmessage({ data: '{"type":"bad"}' });
    ws.onmessage({ data: JSON.stringify(ready) });
    ws.onmessage({ data: new Uint8Array([1, 2]).buffer });
    ws.onmessage({ data: new Uint8Array([1]).buffer });
    expect(onMessage.mock.calls).toEqual([[ready]]);
    expect(onAudio.mock.calls).toEqual([[new Uint8Array([1, 2])]]);
    const pcm = new Uint8Array(640);
    expect(transport.send(pcm)).toBe(true);
    expect(ws.send).toHaveBeenLastCalledWith(pcm);
    ws.bufferedAmount = 64000;
    expect(transport.send(pcm)).toBe(false);
    transport.close();
    expect(ws.send).toHaveBeenLastCalledWith('{"type":"stop"}');
    expect(ws.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("only retries once before open, even for error followed by close", () => {
    const { onError } = setup();
    sockets[0].onerror();
    sockets[0].onclose();
    expect(sockets).toHaveLength(2);
    expect(new URL(sockets[1].url).pathname).toBe("/voice/asr");
    sockets[1].onclose();
    sockets[1].onerror();
    expect(sockets).toHaveLength(2);
    expect(onError).toHaveBeenCalledOnce();
  });
  it.each(["connecting", "open"])("allows a pause before ASR ready while %s", (phase) => {
    const { transport, onError, onMessage } = setup();
    const ws = sockets[0];
    if (phase === "open") ws.open();
    transport.send({ type: "pause" });
    if (phase === "connecting") ws.open();
    expect(ws.send.mock.calls.map(([raw]) => JSON.parse(raw).type)).toEqual(["start", "pause"]);
    vi.advanceTimersByTime(60_000);
    expect(onError).not.toHaveBeenCalled();
    transport.send({ type: "resume" });
    vi.advanceTimersByTime(19_999);
    const ready = { type: "ready", dialogId: "same", speaker: "S_demo" };
    ws.onmessage({ data: JSON.stringify(ready) });
    expect(onMessage).toHaveBeenCalledWith(ready);
    expect(vi.getTimerCount()).toBe(0);
    transport.close();
  });
  it("delivers the terminal event before the normal close without reporting a lost socket", () => {
    const { transport, onError, onMessage } = setup();
    const ws = sockets[0];
    ws.open();
    onMessage.mockImplementation(() => transport.close());
    const end = { type: "session_ended", reason: "idle_timeout", idleMinutes: 5 };
    ws.onmessage({ data: JSON.stringify(end) });
    ws.onclose();
    vi.advanceTimersByTime(60_000);
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(end);
    expect(onError).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
  });
  it("does not retry a live dialogue, or reopen after an explicit stop", () => {
    const { onError } = setup();
    sockets[0].open();
    sockets[0].onclose();
    expect(sockets).toHaveLength(1);
    expect(onError).toHaveBeenCalledOnce();
    const { transport } = setup();
    transport.close();
    sockets[1].onclose();
    vi.advanceTimersByTime(60000);
    expect(sockets).toHaveLength(2);
  });
  it("handles a failing send without retrying the dialogue or throwing during cleanup", () => {
    const { transport, onError } = setup();
    sockets[0].open();
    sockets[0].send.mockImplementation(() => {
      throw new Error("unavailable");
    });
    expect(transport.send({ type: "pause" })).toBe(false);
    transport.close();
    transport.close();
    expect(onError).toHaveBeenCalledOnce();
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(1);
  });

  it("bounds stalled browser and upstream handshakes", () => {
    const { onError } = setup();
    vi.advanceTimersByTime(10000);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    vi.advanceTimersByTime(20000);
    expect(onError).toHaveBeenCalledOnce();
  });
});
