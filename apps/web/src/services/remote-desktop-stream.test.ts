import { webcrypto } from "node:crypto";
import { describe, it, vi, beforeEach, afterEach, expect } from "vitest";
import {
  DesktopCipher,
  encodeDevicePreviewH264HttpPacket,
  type RemoteDesktopAction,
  type RemoteDesktopResult,
} from "@dev-anywhere/shared";
import type { DirectFileRoute } from "@/lib/direct-file-transfer";
import { RemoteDesktopStream } from "./remote-desktop-stream";
import { desktopPlayback } from "./remote-desktop-playback";
import { DevicePreviewWebCodecsPlayer } from "./device-preview-webcodecs-player";

vi.mock("./remote-desktop-playback", () => ({
  desktopPlayback: vi.fn(() => ({ feed: vi.fn(), queued: () => 2, close: vi.fn() })),
}));
class Channel extends EventTarget {
  readyState = "open";
  send = vi.fn();
  close = vi.fn(() => {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  });
  receive(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}
function packet(sequence: number, kind: "config" | "key" | "delta") {
  const config = kind === "config",
    key = kind === "key";
  return encodeDevicePreviewH264HttpPacket(
    {
      packetSequence: sequence,
      annexB: new Uint8Array([0, 0, 0, 1, config ? 103 : key ? 101 : 65, ...new Uint8Array(16)]),
      configuration: config,
      keyframe: key,
      durationMs: config ? 0 : 16,
    },
    true,
  );
}
function gop(seq: number) {
  const a = packet(seq, "config"),
    b = packet(seq + 1, "key");
  const records = new Uint8Array(a.byteLength + b.byteLength);
  records.set(a);
  records.set(b, a.byteLength);
  return records;
}
const streams: RemoteDesktopStream[] = [];
function fixture(
  ready: boolean,
  displayGeneration = 1,
  background?: () => boolean,
  cipher: Pick<DesktopCipher, "packet"> = {
    packet: async (_path, _generation, _id, p) => ({ ...p, annexB: p.annexB.slice(0, -16) }),
  },
) {
  let open!: Parameters<DirectFileRoute["watchDesktop"]>[2];
  const http: ReadableStreamDefaultController<Uint8Array>[] = [];
  const fetchMock = vi.fn(async (_url: string, opts: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        http.push(controller);
        opts.signal?.addEventListener("abort", () => controller.error(new Error("closed")), {
          once: true,
        });
      },
    });
    return new Response(body, { headers: { "x-remote-desktop-format": "h264_annex_b" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  const request = vi.fn(
    async (action: RemoteDesktopAction): Promise<RemoteDesktopResult> =>
      action.kind === "relay"
        ? { kind: "relay", streamId: "stream", ticket: "ticket" }
        : { kind: "ok" },
  );
  const canvas = document.createElement("canvas"),
    reconnecting = vi.fn(),
    paint = vi.fn(),
    failed = vi.fn(),
    input = vi.fn();
  const clear = vi.fn();
  Object.defineProperty(canvas, "getContext", { value: () => ({ clearRect: clear }) });
  const stream = new RemoteDesktopStream({
    cipher,
    route: {
      ready,
      watchDesktop: (_id, _signal, fn) => {
        open = fn;
      },
    },
    leaseId: "lease",
    displayGeneration,
    background,
    rtt: () => 68,
    canvas,
    request,
    paint,
    input,
    failed,
    reconnecting,
  });
  streams.push(stream);
  stream.start();
  function direct() {
    const channel = new Channel(),
      control = new Channel();
    open(
      channel as unknown as RTCDataChannel,
      vi.fn(),
      vi.fn(),
      "peer",
      () => control as unknown as RTCDataChannel,
    );
    return channel;
  }
  const decoder = (n: number) => vi.mocked(desktopPlayback).mock.calls[n]![2];
  return {
    direct,
    stream,
    fetchMock,
    request,
    clear,
    http,
    paint,
    input,
    decoder,
    failed,
    reconnecting,
  };
}
const tick = () => vi.advanceTimersByTimeAsync(0);
describe("desktop route handoff", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    for (const stream of streams.splice(0)) stream.close();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  it.each(["relay", "p2p"] as const)(
    "only feeds authenticated %s NAL units to playback",
    async (path) => {
      vi.useRealTimers();
      vi.stubGlobal("crypto", webcrypto);
      const base = await crypto.subtle.importKey(
        "raw",
        crypto.getRandomValues(new Uint8Array(32)),
        "HKDF",
        false,
        ["deriveKey"],
      );
      const producer = new DesktopCipher(base, "binding", "lease", "p2c");
      const viewer = new DesktopCipher(base, "binding", "lease", "c2p");
      const f = fixture(path === "p2p", 9, undefined, viewer);
      const channel = path === "p2p" ? f.direct() : undefined;
      if (!channel) await vi.waitFor(() => expect(f.http).toHaveLength(1));
      const send = (data: Uint8Array) => {
        if (channel) channel.receive(data.slice().buffer);
        else f.http[0]!.enqueue(data);
      };
      const config = new Uint8Array([0, 0, 0, 1, 103, 66, 7, 9]);
      const key = new Uint8Array([0, 0, 0, 1, 101, 11, 12, 13, 14, 15]);
      const seal = async (packetSequence: number, annexB: Uint8Array) => {
        const encrypted = await producer.packet(path, 9, channel ? "peer" : "stream", {
          configuration: packetSequence === 1,
          keyframe: packetSequence === 2,
          packetSequence,
          annexB,
          durationMs: packetSequence === 1 ? 0 : 16,
        });
        return encodeDevicePreviewH264HttpPacket(encrypted, true);
      };
      const first = await seal(1, config);
      send(first.slice(0, 5));
      send(first.slice(5));
      send(await seal(2, key));
      await vi.waitFor(() => expect(desktopPlayback).toHaveBeenCalledTimes(1));
      const player = vi.mocked(desktopPlayback).mock.results[0]!.value;
      expect(player.feed).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ data: config, sequence: 1 }),
      );
      expect(player.feed).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ data: key, sequence: 2 }),
      );
      const corrupt = await seal(3, new Uint8Array([0, 0, 0, 1, 65, 99]));
      corrupt[corrupt.length - 1] ^= 1;
      send(corrupt);
      await vi.waitFor(() => {
        if (channel) expect(channel.close).toHaveBeenCalled();
        else expect(f.reconnecting).toHaveBeenCalled();
      });
      expect(player.feed).toHaveBeenCalledTimes(2);
    },
  );

  it("binds the paint barrier and cumulative feedback to the current display only", async () => {
    const f = fixture(true, 9);
    const channel = f.direct();
    const data = gop(41);
    channel.receive(data.buffer);
    await tick();
    expect(f.request).not.toHaveBeenCalled();
    f.decoder(0).paint();
    expect(f.paint).not.toHaveBeenCalled();
    await tick();
    expect(f.request.mock.calls[0]?.[0]).toEqual({
      kind: "display_ack",
      leaseId: "lease",
      displayGeneration: 9,
      source: "p2p",
      sequence: 42,
    });
    expect(f.paint).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(750);
    expect(f.request.mock.calls[1]?.[0]).toEqual({
      kind: "feedback",
      leaseId: "lease",
      displayGeneration: 9,
      source: "p2p",
      sequence: 42,
      receivedBytes: data.byteLength,
      receivedFrames: 1,
      paintedFrames: 1,
      rttMs: 68,
      queuedFrames: 2,
    });
    await vi.advanceTimersByTimeAsync(750);
    expect(f.request).toHaveBeenCalledTimes(2);
    f.stream.close();
    f.decoder(0).paint();
    await vi.advanceTimersByTimeAsync(1500);
    expect(f.paint).toHaveBeenCalledOnce();
    expect(f.request).toHaveBeenCalledTimes(2);
  });
  it.each([false, true])(
    "keeps the Relay picture and lease until the direct display is acknowledged (leg lost=%s)",
    async (lost) => {
      const f = fixture(false, 9);
      await tick();
      const http = f.fetchMock.mock.calls[0]![1].signal!;
      f.http[0]!.enqueue(gop(4));
      await tick();
      f.decoder(0).paint();
      await tick();
      expect(f.paint.mock.calls.map(([src]) => src)).toEqual(["relay"]);
      f.clear.mockClear();
      let confirm!: (value: RemoteDesktopResult) => void;
      f.request.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            confirm = resolve;
          }),
      );
      const direct = f.direct();
      direct.receive(gop(4).buffer);
      await tick();
      f.decoder(1).paint();
      f.decoder(1).paint();
      await tick();
      expect(f.request).toHaveBeenLastCalledWith(
        { kind: "display_ack", leaseId: "lease", source: "p2p", sequence: 5, displayGeneration: 9 },
        expect.anything(),
      );
      expect(f.reconnecting).not.toHaveBeenCalled();
      expect(f.clear).not.toHaveBeenCalled();
      expect(http.aborted).toBe(false);
      expect(direct.send).not.toHaveBeenCalledWith("ack:5");
      expect(f.paint).toHaveBeenCalledOnce();
      if (lost) {
        direct.close();
        await tick();
        expect(f.reconnecting).toHaveBeenCalledOnce();
        expect(f.clear).toHaveBeenCalledOnce();
        expect(f.http).toHaveLength(2);
      }
      confirm({ kind: "ok" });
      await tick();
      expect(http.aborted).toBe(true);
      if (lost) {
        expect(f.fetchMock.mock.calls[1]![1].signal!.aborted).toBe(false);
        expect(direct.send).not.toHaveBeenCalledWith("ack:5");
        expect(f.paint).toHaveBeenCalledOnce();
      } else {
        expect(direct.send).toHaveBeenCalledWith("ack:5");
        expect(f.paint.mock.calls.map(([src]) => src)).toEqual(["relay", "p2p"]);
        expect(f.clear).not.toHaveBeenCalled();
        expect(f.reconnecting).not.toHaveBeenCalled();
      }
      expect(f.failed).not.toHaveBeenCalled();
    },
  );
  it.each(["p2p", "relay"] as const)(
    "retains the last presented %s sequence with one or two frames still decoding",
    async (source) => {
      let queued = 0;
      vi.mocked(desktopPlayback).mockReturnValueOnce({
        feed: vi.fn(),
        queued: () => queued,
        close: vi.fn(),
      });
      const f = fixture(source === "p2p", 1);
      const channel = source === "p2p" ? f.direct() : undefined;
      await tick();
      const receive = async (bytes: Uint8Array) => {
        if (channel) channel.receive(bytes.buffer);
        else f.http[0]!.enqueue(bytes);
        await tick();
      };
      await receive(gop(1));
      f.decoder(0).paint(false);
      await tick();
      expect(f.stream.continuity()).toBeUndefined();
      f.decoder(0).paint(true);
      const proof = { source, first: 2, sequence: 2 };
      for (const lag of [1, 2]) {
        queued = lag;
        await receive(packet(2 + lag, "delta"));
        expect(f.stream.continuity()).toEqual(proof);
      }
      queued = 3;
      expect(f.stream.continuity()).toBeUndefined();
      queued = 2;
      await receive(packet(5, "delta"));
      expect(f.stream.continuity()).toBeUndefined();
      f.decoder(0).paint(true);
      expect(f.stream.continuity()).toEqual({ ...proof, sequence: 5 });
      await receive(packet(6, "config"));
      expect(f.stream.continuity()).toBeUndefined();
    },
  );
  it("does not permanently downgrade a hidden peer or treat suspended paints as network congestion", async () => {
    let hidden = false;
    const f = fixture(true, 1, () => hidden);
    const channel = f.direct();
    channel.receive(gop(1).buffer);
    await tick();
    expect(f.stream.continuity()).toBeUndefined();
    f.decoder(0).paint();
    await tick();
    expect(f.stream.continuity()).toEqual({ source: "p2p", first: 2, sequence: 2 });
    hidden = true;
    for (let seq = 3; seq <= 5; seq++) channel.receive(packet(seq, "delta").buffer);
    await vi.advanceTimersByTimeAsync(12000);
    expect(f.stream.continuity()).toBeUndefined();
    expect(channel.close).not.toHaveBeenCalled();
    expect(f.request.mock.calls.map(([a]) => a.kind)).toEqual(["display_ack"]);
    hidden = false;
    channel.receive("pong");
    f.decoder(0).paint(false);
    expect(f.stream.continuity()).toBeUndefined();
    f.decoder(0).paint(true);
    expect(f.stream.continuity()).toMatchObject({ sequence: 5 });
    await vi.advanceTimersByTimeAsync(800);
    expect(f.request.mock.calls.at(-1)?.[0].kind).toBe("feedback");
  });
  it("opens a hot peer without HTTP, confirms only after paint, and probes a static picture", async () => {
    const f = fixture(true),
      channel = f.direct();
    const records = gop(1);
    channel.receive(records.slice(0, 5).buffer);
    channel.receive(records.slice(5).buffer);
    await tick();
    expect(f.input).toHaveBeenCalledOnce();
    expect(channel.send).not.toHaveBeenCalledWith("ack:2");
    f.decoder(0).paint();
    await tick();
    expect(channel.send).toHaveBeenCalledWith("ack:2");
    await vi.advanceTimersByTimeAsync(4500);
    expect(channel.send).toHaveBeenCalledWith("ping");
    channel.receive("pong");
    expect(
      f.request.mock.calls.every(([a]) => a.kind === "display_ack" || a.kind === "feedback"),
    ).toBe(true);
    expect(f.fetchMock).not.toHaveBeenCalled();
    channel.close();
    await tick();
    expect(f.request).toHaveBeenCalledWith(
      { kind: "relay", leaseId: "lease", failedPeerId: "peer", displayGeneration: 1 },
      expect.anything(),
    );
    f.http[0]!.enqueue(packet(3, "delta"));
    await tick();
    expect(desktopPlayback).toHaveBeenCalledTimes(1);
    f.http[0]!.enqueue(gop(4));
    await tick();
    f.decoder(1).paint();
    await tick();
    expect(f.paint).toHaveBeenLastCalledWith("relay", expect.any(Number), expect.any(Number));
    f.clear.mockClear();
    f.stream.close();
    expect(f.clear).toHaveBeenCalledOnce();
  });
  it("keeps HTTP until the direct frame is visible, rejects stale records and never puts the ticket in the URL", async () => {
    const f = fixture(false);
    await tick();
    const [url, init] = f.fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/remote-desktop-streams/stream");
    expect(init.headers).toEqual({ "x-desktop-ticket": "ticket" });
    expect(init.credentials).toBe("same-origin");
    expect(init.redirect).toBe("error");
    f.http[0]!.enqueue(gop(4));
    await tick();
    f.decoder(0).paint();
    await tick();
    f.clear.mockClear();
    const direct = f.direct();
    direct.receive(gop(2).buffer);
    await tick();
    expect(desktopPlayback).toHaveBeenCalledOnce();
    direct.receive(gop(6).buffer);
    await tick();
    expect(init.signal?.aborted).toBe(false);
    f.decoder(1).paint();
    await tick();
    expect(init.signal?.aborted).toBe(true);
    expect(f.failed).not.toHaveBeenCalled();
    expect(direct.send).toHaveBeenCalledWith("ack:7");
    f.decoder(0).paint();
    expect(f.paint).toHaveBeenCalledTimes(2);
    expect(f.clear).not.toHaveBeenCalled();
  });
  it("prefers the same complete IDR over SCTP when HTTP got the only static frame first", async () => {
    const f = fixture(false);
    await tick();
    f.http[0]!.enqueue(gop(4));
    await tick();
    f.decoder(0).paint();
    await tick();
    f.clear.mockClear();
    const direct = f.direct();
    direct.receive(gop(4).buffer);
    await tick();
    expect(desktopPlayback).toHaveBeenCalledTimes(2);
    const signal = f.fetchMock.mock.calls[0]![1].signal;
    expect(signal?.aborted).toBe(false);
    f.decoder(1).paint();
    f.decoder(0).error();
    await tick();
    expect(signal?.aborted).toBe(true);
    expect(f.paint.mock.calls.map(([src]) => src)).toEqual(["relay", "p2p"]);
    expect(direct.send).toHaveBeenCalledWith("ack:5");
    expect(f.failed).not.toHaveBeenCalled();
  });
  it("bounds a decoder fallback even when the second IDR never arrives", async () => {
    vi.spyOn(DevicePreviewWebCodecsPlayer, "isAvailable").mockReturnValue(true);
    const f = fixture(false);
    await tick();
    f.http[0]!.enqueue(gop(1));
    await tick();
    f.decoder(0).error();
    await vi.advanceTimersByTimeAsync(6001);
    expect(f.failed).toHaveBeenCalledWith("encoder_unavailable");
  });
  it("falls back from a stalled direct attempt and switches an unsupported decoder only on a fresh keyframe", async () => {
    vi.spyOn(DevicePreviewWebCodecsPlayer, "isAvailable").mockReturnValue(true);
    const f = fixture(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(f.fetchMock).toHaveBeenCalledOnce();
    f.http[0]!.enqueue(gop(1));
    await tick();
    f.decoder(0).error();
    await tick();
    expect(f.request).toHaveBeenCalledWith({ kind: "resync", leaseId: "lease" }, expect.anything());
    f.http[0]!.enqueue(packet(3, "delta"));
    await tick();
    f.http[0]!.enqueue(gop(4));
    await tick();
    expect(vi.mocked(desktopPlayback).mock.calls.map((c) => c[1])).toEqual([true, false]);
    f.decoder(1).paint();
    expect(f.failed).not.toHaveBeenCalled();
  });
});
