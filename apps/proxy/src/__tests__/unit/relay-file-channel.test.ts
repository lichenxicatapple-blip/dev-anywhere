import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  encodeFileStreamFrame,
  serializeControl,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import type { AgentDelegation } from "#src/serve/agent-delegation.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { RelayFileChannel } from "#src/serve/relay-file-channel.js";
import { createSessionManagerFake } from "./test-fakes.js";

const warnings = vi.hoisted(() => vi.fn());
vi.mock("#src/common/logger.js", () => ({
  serviceLogger: { info: vi.fn(), warn: warnings, debug: vi.fn() },
}));

type Written = (err?: Error) => void;
class Socket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  bufferedAmount = 0;
  ping = vi.fn((_payload: string, _mask: boolean, written: Written) => written());
  send = vi.fn((_data: string | Uint8Array, _options: unknown, written: Written) => written());
  terminate = vi.fn(() => {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006);
  });
  control(data: RelayControlMessage) {
    this.emit("message", Buffer.from(serializeControl(data)), false);
  }
  answer() {
    this.emit("pong", Buffer.from(this.ping.mock.calls.at(-1)![0]));
  }
}

function setup() {
  const sessions = createSessionManagerFake([
    {
      id: "s",
      kind: "agent",
      mode: "json",
      provider: "claude",
      state: "idle",
      createdAt: 1,
      updatedAt: 1,
      cwd: "/unused",
      pid: 1,
    },
  ]);
  const receiver = new FileUploadReceiver("/unused");
  const sendRawNow = vi.fn((_raw: string) => true);
  const delegation = {
    sender: { connected: vi.fn(), disconnect: vi.fn() },
    receiver: { disconnect: vi.fn() },
  };
  const connect = vi.fn((_url: URL) => new Socket());
  const channel = new RelayFileChannel(
    "ws://relay",
    { sendRawNow },
    sessions,
    receiver,
    delegation as unknown as Pick<AgentDelegation, "sender" | "receiver">,
    (url) => connect(url) as unknown as WebSocket,
  );
  const open = () => {
    channel.open("test-ticket");
    const socket = connect.mock.results.at(-1)!.value as Socket;
    socket.readyState = WebSocket.OPEN;
    socket.emit("open");
    return socket;
  };
  channel.request();
  return { channel, open, sendRawNow, receiver, delegation, connect };
}

const missingFile = {
  type: "remote_file_stream_request",
  sessionId: "missing",
  path: "/missing",
  disposition: "download",
  streamId: "read",
} as const;

describe("Proxy secondary file socket", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    warnings.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("logs only bounded diagnostic fields for malformed frames, errors and close reasons", () => {
    const { channel, open } = setup();
    const first = open();
    first.answer();
    const url = "wss://private.example/proxy-files?ticket=test-ticket";
    for (let i = 0; i < 20; i++) first.emit("message", Buffer.from(url), false);
    first.emit("error", Object.assign(new Error(url), { code: "ECONNRESET" }));
    const second = open();
    second.emit("close", 1006, Buffer.from(url));
    expect(warnings).toHaveBeenCalledTimes(3);
    expect(warnings.mock.calls[1][0]).toMatchObject({
      generation: 1,
      code: "ECONNRESET",
      lastRttMs: 0,
      droppedFrames: 20,
    });
    expect(warnings.mock.calls[2][0]).toMatchObject({ generation: 2, code: 1006 });
    expect(JSON.stringify(warnings.mock.calls)).not.toMatch(/test-ticket|private\.example/);
    channel.dispose();
  });

  it("caps rapid redial backoff, resetting it after a stable generation", () => {
    const { open, channel, sendRawNow } = setup();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    for (const delay of [1_000, 2_000, 5_000, 10_000, 30_000, 30_000]) {
      const socket = open();
      const calls = sendRawNow.mock.calls.length;
      socket.terminate();
      vi.advanceTimersByTime(delay - 1);
      expect(sendRawNow).toHaveBeenCalledTimes(calls);
      vi.advanceTimersByTime(1);
      expect(sendRawNow).toHaveBeenCalledTimes(calls + 1);
    }
    const stable = open();
    stable.answer();
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(15_000);
      stable.answer();
    }
    sendRawNow.mockClear();
    stable.terminate();
    vi.advanceTimersByTime(1_000);
    expect(sendRawNow).toHaveBeenCalledOnce();
    channel.dispose();
  });

  it("fails a one-way black hole even while receiving requests and empty or old pongs", () => {
    const { channel, open, sendRawNow, delegation } = setup();
    const socket = open();
    socket.answer();
    vi.advanceTimersByTime(15_000);
    expect(socket.ping).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(4_900);
    socket.control(missingFile);
    expect(socket.send).toHaveBeenCalledOnce();
    socket.emit("pong", Buffer.alloc(0));
    socket.emit("pong", Buffer.from(socket.ping.mock.calls[0][0]));
    vi.advanceTimersByTime(100);
    expect(socket.terminate).toHaveBeenCalledOnce();
    expect(delegation.receiver.disconnect).toHaveBeenCalledOnce();
    socket.emit("close", 1006);
    vi.advanceTimersByTime(1_200);
    expect(sendRawNow).toHaveBeenCalledTimes(2);
    expect(sendRawNow.mock.calls.map(([data]) => JSON.parse(data).type)).toEqual([
      "remote_file_channel_request",
      "remote_file_channel_request",
    ]);
    channel.close();
    vi.advanceTimersByTime(60_000);
    channel.open("late");
    expect(delegation.sender.connected).toHaveBeenCalledOnce();
    expect(sendRawNow).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["throw", "callback", "error", "ping"])(
    "retires once on %s and fences delayed callbacks",
    (kind) => {
      const { channel, open, delegation, sendRawNow } = setup();
      const socket = open();
      socket.answer();
      let late!: Written;
      socket.send.mockImplementationOnce((_data, _opts, cb) => {
        late = cb;
      });
      socket.control(missingFile);
      const err = Object.assign(new Error("sensitive URL and ticket"), { code: "EPIPE" });
      if (kind === "throw") {
        socket.send.mockImplementationOnce(() => {
          throw err;
        });
        socket.control(missingFile);
      } else if (kind === "callback") late(err);
      else if (kind === "ping") {
        socket.ping.mockImplementationOnce((_data, _mask, cb) => cb(err));
        vi.advanceTimersByTime(15_000);
      } else socket.emit("error", err);
      expect(socket.terminate).toHaveBeenCalledOnce();
      const next = open();
      next.answer();
      late(err);
      socket.emit("error", err);
      socket.emit("close", 1006);
      socket.control(missingFile);
      vi.advanceTimersByTime(6_000);
      expect(sendRawNow).toHaveBeenCalledOnce();
      expect(next.terminate).not.toHaveBeenCalled();
      expect(next.send).not.toHaveBeenCalled();
      expect(delegation.sender.disconnect).toHaveBeenCalledOnce();
      channel.dispose();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("watches lost tickets, retries constructor failure and cancels retries permanently on shutdown", () => {
    const { channel, sendRawNow, connect } = setup();
    channel.request();
    vi.advanceTimersByTime(4_999);
    expect(sendRawNow).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(sendRawNow).toHaveBeenCalledTimes(2);
    connect.mockImplementationOnce(() => {
      throw new Error("handshake");
    });
    channel.open("invalid");
    vi.advanceTimersByTime(2_300);
    expect(sendRawNow).toHaveBeenCalledTimes(3);
    channel.dispose();
    channel.request();
    channel.open("late");
    vi.advanceTimersByTime(90_000);
    expect(sendRawNow).toHaveBeenCalledTimes(3);
    expect(connect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not redial during a handshake or enqueue a request to an offline control", () => {
    const { channel, connect, sendRawNow } = setup();
    channel.open("connecting");
    channel.request();
    vi.advanceTimersByTime(4_000);
    expect(sendRawNow).toHaveBeenCalledOnce();
    sendRawNow.mockReturnValue(false);
    connect.mock.results[0].value.emit("error", new Error("offline"));
    vi.advanceTimersByTime(60_000);
    expect(sendRawNow).toHaveBeenCalledTimes(2);
    channel.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drains accepted upload bytes but never migrates their ACK or a finish response onto a successor", async () => {
    const { channel, open, receiver } = setup();
    const old = open();
    const upload = {
      type: "remote_file_upload_stream_request",
      sessionId: "s",
      bindingId: "binding",
      uploadId: "34a7fbd1-b792-4c0a-a950-21f9dd05a3c5",
      kind: "file",
      fileName: "test.txt",
      mimeType: "text/plain",
      size: 256 * 1024,
    } as const;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = vi.fn(async () => {
      await gate;
      return upload.size;
    });
    const append = vi
      .spyOn(receiver, "append")
      .mockImplementation(async (_msg, _offset, source) => {
        await source.consume(write);
        return { offset: upload.size };
      });
    const finish = vi.spyOn(receiver, "finish").mockImplementation(async () => {
      await gate;
      return { offset: upload.size, path: "result" };
    });
    old.control({
      ...upload,
      requestId: "a",
      action: { type: "append", offset: 0, length: upload.size },
    });
    old.emit(
      "message",
      Buffer.from(encodeFileStreamFrame("a", 0, Buffer.alloc(upload.size))),
      true,
    );
    old.control({ ...upload, requestId: "b", action: { type: "finish" } });
    await setImmediate();
    expect(write).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledOnce();
    const next = open();
    release();
    await Promise.all([append.mock.results[0].value, finish.mock.results[0].value]);
    await setImmediate();
    expect(old.send).not.toHaveBeenCalled();
    expect(next.send).not.toHaveBeenCalled();
    next.control(missingFile);
    expect(next.send).toHaveBeenCalledOnce();
    channel.dispose();
  });
});
