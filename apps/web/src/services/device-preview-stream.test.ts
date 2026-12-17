import { describe, expect, it, vi } from "vitest";
import {
  encodeDevicePreviewH264HttpPacket,
  encodeDevicePreviewHttpFrame,
} from "@dev-anywhere/shared";
import { watchDirectDevicePreview } from "./device-preview-direct";
import { clearRelayClientToken, persistRelayClientToken } from "@/lib/relay-client-token";
import {
  consumeDevicePreviewH264Stream,
  consumeDevicePreviewStream,
  DevicePreviewHttpFrameParser,
  DevicePreviewHttpH264PacketParser,
} from "./device-preview-stream";

function split(bytes: Uint8Array, sizes: number[]): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const size of sizes) {
    chunks.push(bytes.slice(offset, offset + size));
    offset += size;
  }
  if (offset < bytes.byteLength) chunks.push(bytes.slice(offset));
  return chunks;
}

describe("DevicePreviewHttpFrameParser", () => {
  it("parses multiple records across arbitrary fetch chunk boundaries", () => {
    const first = encodeDevicePreviewHttpFrame(7, Uint8Array.from([0xff, 0xd8, 1, 0xff, 0xd9]));
    const second = encodeDevicePreviewHttpFrame(8, Uint8Array.from([0xff, 0xd8, 2, 0xff, 0xd9]));
    const bytes = new Uint8Array(first.byteLength + second.byteLength);
    bytes.set(first);
    bytes.set(second, first.byteLength);

    const parser = new DevicePreviewHttpFrameParser();
    const frames = split(bytes, [1, 2, 4, 3, 7]).flatMap((chunk) => parser.push(chunk));
    parser.finish();

    expect(frames.map((frame) => frame.sequence)).toEqual([7, 8]);
    expect([...frames[0]!.jpeg]).toEqual([0xff, 0xd8, 1, 0xff, 0xd9]);
    expect([...frames[1]!.jpeg]).toEqual([0xff, 0xd8, 2, 0xff, 0xd9]);
  });

  it("rejects zero-sized records and truncated streams", () => {
    const invalid = new Uint8Array(8);
    expect(() => new DevicePreviewHttpFrameParser().push(invalid)).toThrow(
      "Invalid device preview frame length",
    );

    const parser = new DevicePreviewHttpFrameParser();
    parser.push(
      encodeDevicePreviewHttpFrame(1, Uint8Array.from([0xff, 0xd8, 1, 0xff, 0xd9])).slice(0, -1),
    );
    expect(() => parser.finish()).toThrow("truncated frame");
  });
});

describe("DevicePreviewHttpH264PacketParser", () => {
  it("preserves every ordered H.264 packet across arbitrary fetch chunks", () => {
    const configuration = encodeDevicePreviewH264HttpPacket({
      packetSequence: 4,
      configuration: true,
      keyframe: false,
      durationMs: 0,
      annexB: Uint8Array.of(0, 0, 0, 1, 0x67),
    });
    const keyframe = encodeDevicePreviewH264HttpPacket({
      packetSequence: 5,
      configuration: false,
      keyframe: true,
      durationMs: 33,
      annexB: Uint8Array.of(0, 0, 0, 1, 0x65),
    });
    const bytes = new Uint8Array(configuration.length + keyframe.length);
    bytes.set(configuration);
    bytes.set(keyframe, configuration.length);

    const parser = new DevicePreviewHttpH264PacketParser();
    const packets = split(bytes, [1, 3, 2, 11, 4]).flatMap((chunk) => parser.push(chunk));
    parser.finish();

    expect(packets).toMatchObject([
      { sequence: 4, kind: "configuration", keyframe: false, durationMs: 0 },
      { sequence: 5, kind: "frame", keyframe: true, durationMs: 33 },
    ]);
  });
});

describe("consumeDevicePreviewStream", () => {
  it("drops superseded frames from the same network chunk", async () => {
    clearRelayClientToken();
    const first = encodeDevicePreviewHttpFrame(1, Uint8Array.from([0xff, 0xd8, 1, 0xff, 0xd9]));
    const second = encodeDevicePreviewHttpFrame(2, Uint8Array.from([0xff, 0xd8, 2, 0xff, 0xd9]));
    const body = new Uint8Array(first.byteLength + second.byteLength);
    body.set(first);
    body.set(second, first.byteLength);
    const onFrame = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
        { headers: { "X-Device-Preview-Format": "jpeg" } },
      ),
    );

    await consumeDevicePreviewStream("/api/device-preview-streams/token", {
      signal: new AbortController().signal,
      onFrame,
      fetch: fetchImpl,
    });

    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ sequence: 2 }));
  });

  it.each([true, false])(
    "acknowledges the newest record only when the Relay opts in (%s)",
    async (supported) => {
      const first = encodeDevicePreviewHttpFrame(7, Uint8Array.of(0xff, 0xd8, 0xff, 0xd9));
      const last = encodeDevicePreviewHttpFrame(11, Uint8Array.of(0xff, 0xd8, 0xff, 0xd9));
      const body = new Uint8Array([...first, ...last]);
      const fetch = vi.fn().mockResolvedValue(
        new Response(body, {
          headers: {
            "X-Device-Preview-Format": "jpeg",
            ...(supported ? { "X-Device-Preview-Frame-Ack": "1" } : {}),
          },
        }),
      );
      const onRelayFrameReceived = vi.fn();
      await consumeDevicePreviewStream("/api/device-preview-streams/token", {
        fetch,
        signal: new AbortController().signal,
        onFrame: vi.fn(),
        onRelayFrameReceived,
      });
      expect(fetch.mock.calls[0]?.[1]?.headers["X-Device-Preview-Frame-Ack"]).toBe("1");
      expect(onRelayFrameReceived.mock.calls).toEqual(supported ? [[11]] : []);
    },
  );

  it("authenticates the private stream with the stored Relay client token", async () => {
    persistRelayClientToken("private-client-token");
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        { headers: { "X-Device-Preview-Format": "jpeg" } },
      ),
    );

    await consumeDevicePreviewStream("/api/device-preview-streams/one-use-token", {
      signal: new AbortController().signal,
      onFrame: vi.fn(),
      fetch: fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/device-preview-streams/one-use-token",
      expect.objectContaining({ headers: { Authorization: "Bearer private-client-token" } }),
    );
    clearRelayClientToken();
  });

  it("never sends the Relay client token to a cross-origin stream URL", async () => {
    persistRelayClientToken("private-client-token");
    const fetchImpl = vi.fn();

    await expect(
      consumeDevicePreviewStream("https://attacker.example/device-stream", {
        signal: new AbortController().signal,
        onFrame: vi.fn(),
        fetch: fetchImpl,
      }),
    ).rejects.toThrow("不受信任");

    expect(fetchImpl).not.toHaveBeenCalled();
    clearRelayClientToken();
  });

  it.each([
    ["missing", undefined],
    ["wrong", "h264_annex_b"],
  ])("rejects a %s JPEG response format", async (_case, format) => {
    clearRelayClientToken();
    const headers = format ? { "X-Device-Preview-Format": format } : undefined;
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(new ReadableStream({ start: (controller) => controller.close() }), {
        headers,
      }),
    );

    await expect(
      consumeDevicePreviewStream("/api/device-preview-streams/jpeg-token", {
        signal: new AbortController().signal,
        onFrame: vi.fn(),
        fetch: fetchImpl,
      }),
    ).rejects.toThrow("错误的模拟器画面格式");
  });
});

describe("consumeDevicePreviewH264Stream", () => {
  it("requires the H.264 response format and forwards all packets with screen dimensions", async () => {
    clearRelayClientToken();
    const records = [
      encodeDevicePreviewH264HttpPacket({
        packetSequence: 0,
        configuration: true,
        keyframe: false,
        durationMs: 0,
        annexB: Uint8Array.of(0, 0, 0, 1, 0x67),
      }),
      encodeDevicePreviewH264HttpPacket({
        packetSequence: 1,
        configuration: false,
        keyframe: true,
        durationMs: 33,
        annexB: Uint8Array.of(0, 0, 0, 1, 0x65),
      }),
    ];
    const body = new Uint8Array(records[0]!.length + records[1]!.length);
    body.set(records[0]!);
    body.set(records[1]!, records[0]!.length);
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
        {
          headers: {
            "X-Device-Preview-Format": "h264_annex_b",
            "X-Device-Width": "324",
            "X-Device-Height": "720",
          },
        },
      ),
    );
    const onPacket = vi.fn();
    const onSize = vi.fn();

    await consumeDevicePreviewH264Stream("/api/device-preview-streams/h264-token", {
      signal: new AbortController().signal,
      onPacket,
      onSize,
      fetch: fetchImpl,
    });

    expect(onPacket.mock.calls.map(([packet]) => packet.kind)).toEqual(["configuration", "frame"]);
    expect(onSize).toHaveBeenCalledWith({ width: 324, height: 720 });
  });

  it("rejects a JPEG response instead of falling back", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(new ReadableStream({ start: (controller) => controller.close() }), {
        headers: { "X-Device-Preview-Format": "jpeg" },
      }),
    );

    await expect(
      consumeDevicePreviewH264Stream("/api/device-preview-streams/h264-token", {
        signal: new AbortController().signal,
        onPacket: vi.fn(),
        fetch: fetchImpl,
      }),
    ).rejects.toThrow("没有返回 H.264");
  });
});

class TestPreviewChannel extends EventTarget {
  readyState = "open";
  send = vi.fn();
  close = vi.fn(() => {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  });

  receive(bytes: Uint8Array | string): void {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: typeof bytes === "string" ? bytes : Uint8Array.from(bytes).buffer,
      }),
    );
  }
}

function mediaFixture(format: "jpeg" | "h264_annex_b", advertisesDirect = true) {
  const channel = new TestPreviewChannel();
  let http!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = vi.fn().mockResolvedValue(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          http = controller;
        },
      }),
      {
        headers: {
          "X-Device-Preview-Format": format,
          "X-Device-Preview-Frame-Ack": "1",
          ...(advertisesDirect && { "X-Device-Preview-Direct": "1" }),
        },
      },
    ),
  );
  const watchDevicePreview = vi.fn(
    (
      _lease: string,
      _signal: AbortSignal,
      onChannel: (
        channel: RTCDataChannel,
        markUnreachable: () => void,
        noteActivity: () => void,
        peerId: string,
        openInput: () => RTCDataChannel | undefined,
      ) => void,
    ) => {
      onChannel(channel as unknown as RTCDataChannel, vi.fn(), vi.fn(), "peer", () => undefined);
    },
  );
  const onTransport = vi.fn();
  const options = {
    signal: new AbortController().signal,
    direct: {
      leaseId: "test-lease",
      route: { watchDevicePreview },
      onTransport,
      onRoute: vi.fn(() => true),
    },
    fetch,
  };
  return { channel, options, http, watchDevicePreview, onTransport };
}

describe("simulator media route handoff", () => {
  it("opens the hot channel while response headers are pending, then resumes the same untouched body", async () => {
    const { options, watchDevicePreview, channel, http } = mediaFixture("jpeg");
    const onFrame = vi.fn();
    let resolve!: (value: Response) => void;
    const headers = new Promise<Response>((r) => {
      resolve = r;
    });
    const pending = consumeDevicePreviewStream("/api/device-preview-streams/token", {
      ...options,
      onFrame,
      direct: { ...options.direct, peerId: "peer" },
      fetch: () => headers,
    });
    expect(watchDevicePreview).toHaveBeenCalledOnce();
    channel.receive(encodeDevicePreviewHttpFrame(0, Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledOnce());
    onFrame.mock.calls[0]![0].onPaint();
    expect(channel.send).toHaveBeenCalledWith("ack:0");
    resolve(await options.fetch());
    channel.close();
    expect(options.direct.onRoute).toHaveBeenCalledExactlyOnceWith("peer", false);
    http.enqueue(encodeDevicePreviewHttpFrame(1, Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)));
    http.close();
    await pending;
    expect(onFrame.mock.calls.map(([frame]) => frame.sequence)).toEqual([0, 1]);
    expect(watchDevicePreview).toHaveBeenCalledOnce();
  });

  it("keeps the media route live when only the input channel cannot attach", async () => {
    const { options, watchDevicePreview, channel, http } = mediaFixture("jpeg");
    const input = new TestPreviewChannel();
    watchDevicePreview.mockImplementationOnce((_lease, _signal, bind) =>
      bind(
        channel as unknown as RTCDataChannel,
        vi.fn(),
        vi.fn(),
        "peer",
        () => input as unknown as RTCDataChannel,
      ),
    );
    const onFrame = vi.fn();
    const session = consumeDevicePreviewStream("/api/device-preview-streams/token", {
      ...options,
      onFrame,
      direct: {
        ...options.direct,
        peerId: "peer",
        onInputChannel: () => {
          throw new Error("input rejected");
        },
      },
    });
    const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
    channel.receive(encodeDevicePreviewHttpFrame(0, jpeg));
    await vi.waitFor(() => expect(input.readyState).toBe("closed"));
    channel.receive(encodeDevicePreviewHttpFrame(1, jpeg));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(2));
    expect(channel.readyState).toBe("open");
    expect(options.direct.onRoute).not.toHaveBeenCalled();
    http.close();
    await session;
  });

  it("confirms a hot H.264 start only after the parameter set and an accepted IDR", async () => {
    const { options, channel, http } = mediaFixture("h264_annex_b");
    const onPacket = vi.fn();
    const onSize = vi.fn();
    const response = await options.fetch();
    response.headers.set("X-Device-Width", "402");
    response.headers.set("X-Device-Height", "874");
    let resolve!: (value: Response) => void;
    options.fetch.mockReturnValue(
      new Promise<Response>((r) => {
        resolve = r;
      }),
    );
    const session = consumeDevicePreviewH264Stream("/api/device-preview-streams/token", {
      ...options,
      direct: { ...options.direct, peerId: "peer" },
      onPacket,
      onSize,
    });
    const packet = (sequence: number, configuration: boolean, keyframe: boolean) =>
      encodeDevicePreviewH264HttpPacket({
        packetSequence: sequence,
        configuration,
        keyframe,
        durationMs: 16,
        annexB: Uint8Array.of(0, 0, 1, configuration ? 0x67 : keyframe ? 0x65 : 0x41),
      });
    channel.receive(packet(0, false, true));
    channel.receive(packet(1, true, false));
    channel.receive(packet(2, false, false));
    await Promise.resolve();
    expect(channel.send).not.toHaveBeenCalledWith("ack:0");
    channel.receive(packet(3, false, true));
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledWith("ack:3"));
    expect(onPacket.mock.calls.map(([frame]) => frame.sequence)).toEqual([1, 3]);
    resolve(response);
    http.close();
    await session;
    expect(onSize).not.toHaveBeenCalled();
  });

  it("starts with HTTP JPEG, accepts the freshest direct frame and resumes the same HTTP lease", async () => {
    const { channel, options, http, watchDevicePreview, onTransport } = mediaFixture("jpeg");
    const onFrame = vi.fn();
    const onRelayFrameReceived = vi.fn();
    const session = consumeDevicePreviewStream("/api/device-preview-streams/token", {
      ...options,
      onFrame,
      onRelayFrameReceived,
    });
    const jpeg = (sequence: number) =>
      encodeDevicePreviewHttpFrame(sequence, Uint8Array.of(0xff, 0xd8, 0xff, 0xd9));
    expect(watchDevicePreview).not.toHaveBeenCalled();
    http.enqueue(jpeg(0));
    await vi.waitFor(() =>
      expect(watchDevicePreview).toHaveBeenCalledWith(
        "test-lease",
        expect.any(AbortSignal),
        expect.any(Function),
      ),
    );
    const chunks = split(jpeg(2), [3]);
    for (const chunk of chunks) channel.receive(chunk);
    await vi.waitFor(() => expect(onTransport).toHaveBeenCalledWith("direct"));
    const rendered = onFrame.mock.calls.at(-1)?.[0].onPaint;
    expect(channel.send).not.toHaveBeenCalled();
    rendered();
    expect(channel.send).toHaveBeenCalledExactlyOnceWith("ack:2");
    http.enqueue(jpeg(1));
    channel.close();
    rendered();
    expect(channel.send).toHaveBeenCalledTimes(1);
    http.enqueue(jpeg(3));
    http.close();
    await session;
    expect(onFrame.mock.calls.map(([frame]) => frame.sequence)).toEqual([0, 2, 3]);
    expect(onTransport.mock.calls.flat()).toEqual(["direct", "relay"]);
    expect(onRelayFrameReceived.mock.calls.flat()).toEqual([0, 1, 3]);
    expect(options.fetch).toHaveBeenCalledOnce();
  });

  it("requires fresh H.264 parameters and an IDR in each direction, ignoring reordered old GOPs", async () => {
    const { channel, options, http, watchDevicePreview, onTransport } =
      mediaFixture("h264_annex_b");
    const packet = (sequence: number, kind: "config" | "key" | "delta") =>
      encodeDevicePreviewH264HttpPacket({
        packetSequence: sequence,
        configuration: kind === "config",
        keyframe: kind === "key",
        durationMs: 33,
        annexB: Uint8Array.of(0, 0, 1, kind === "config" ? 0x67 : kind === "key" ? 0x65 : 0x41),
      });
    const onPacket = vi.fn();
    const session = consumeDevicePreviewH264Stream("/api/device-preview-streams/token", {
      ...options,
      onPacket,
    });
    http.enqueue(packet(0, "config"));
    await vi.waitFor(() => expect(onPacket).toHaveBeenCalledTimes(1));
    expect(watchDevicePreview).toHaveBeenCalledTimes(1);
    http.enqueue(packet(1, "key"));
    await vi.waitFor(() => expect(onPacket).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(watchDevicePreview).toHaveBeenCalledTimes(1));
    channel.receive(packet(3, "delta"));
    channel.receive(packet(4, "config"));
    channel.receive(packet(5, "delta"));
    channel.receive(packet(6, "key"));
    await vi.waitFor(() => expect(onTransport).toHaveBeenCalledWith("direct"));
    http.enqueue(packet(2, "delta"));
    channel.receive(packet(7, "delta"));
    await vi.waitFor(() => expect(onPacket.mock.calls.at(-1)?.[0].sequence).toBe(7));
    const resync = onPacket.mock.calls.at(-1)![0].requestKeyframe;
    expect(resync()).toBe(true);
    expect(channel.send).toHaveBeenCalledWith("resync:7");
    channel.close();
    http.enqueue(packet(8, "delta"));
    http.enqueue(packet(9, "config"));
    http.enqueue(packet(10, "key"));
    http.close();
    await session;
    expect(onPacket.mock.calls.map(([frame]) => frame.sequence)).toEqual([0, 1, 4, 6, 7, 9, 10]);
    expect(resync()).toBe(false);
    expect(onTransport.mock.calls.flat()).toEqual(["direct", "relay"]);
  });

  it("does not probe for direct media when the Relay omits its compatibility header", async () => {
    const { options, http, watchDevicePreview } = mediaFixture("jpeg", false);
    const onFrame = vi.fn();
    const session = consumeDevicePreviewStream("/api/device-preview-streams/token", {
      ...options,
      onFrame,
    });
    http.enqueue(encodeDevicePreviewHttpFrame(1, Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)));
    http.close();
    await session;
    expect(onFrame).toHaveBeenCalledOnce();
    expect(watchDevicePreview).not.toHaveBeenCalled();
  });

  it("keeps HTTP usable when the peer rejects direct media or sends invalid chunks", async () => {
    const { channel, options, http, watchDevicePreview, onTransport } = mediaFixture("jpeg");
    const onFrame = vi.fn();
    const session = consumeDevicePreviewStream("/api/device-preview-streams/token", {
      ...options,
      onFrame,
    });
    const frame = (sequence: number) =>
      encodeDevicePreviewHttpFrame(sequence, Uint8Array.of(0xff, 0xd8, 0xff, 0xd9));
    http.enqueue(frame(1));
    await vi.waitFor(() => expect(watchDevicePreview).toHaveBeenCalled());
    channel.receive(new Uint8Array(16 * 1024 + 1));
    expect(channel.readyState).toBe("closed");
    http.enqueue(frame(2));
    http.close();
    await session;
    expect(onTransport).not.toHaveBeenCalled();
    expect(onFrame.mock.calls.map(([item]) => item.sequence)).toEqual([1, 2]);
  });
});

describe("static direct simulator streams", () => {
  it("probes transport liveness without spending the capture budget during tool installation", async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    try {
      const { channel, options } = mediaFixture("jpeg");
      watchDirectDevicePreview(options.direct, lifetime.signal, () => async () => true);
      for (let i = 0; i < 100; i++) {
        await vi.advanceTimersByTimeAsync(2000);
        channel.receive("pong");
      }
      expect(channel.readyState).toBe("open");
      channel.receive(Uint8Array.of(1));
      await vi.advanceTimersByTimeAsync(1);
      expect(options.direct.onRoute).not.toHaveBeenCalledWith("peer", false);
    } finally {
      lifetime.abort();
      vi.useRealTimers();
    }
  });

  it("keeps a slow first record alive and uses flowing media as liveness without pinging", async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    try {
      const { options, channel } = mediaFixture("jpeg");
      let synced = false;
      watchDirectDevicePreview(options.direct, lifetime.signal, () => async () => synced);
      for (let i = 0; i < 12; i++) {
        synced = i >= 5;
        channel.receive(new Uint8Array(16 * 1024));
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(channel.readyState).toBe("open");
      expect(channel.send).toHaveBeenCalledWith("rx:196608");
      expect(channel.send).not.toHaveBeenCalledWith("ping");
      await vi.advanceTimersByTimeAsync(3000);
      expect(channel.send).toHaveBeenCalledWith("ping");
    } finally {
      lifetime.abort();
      vi.useRealTimers();
    }
  });

  it("keeps a responsive static peer alive and detaches a one-way blackhole through trusted WS", async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    try {
      const { options, channel } = mediaFixture("jpeg");
      watchDirectDevicePreview(options.direct, lifetime.signal, () => async () => true);
      channel.receive(Uint8Array.of(1));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(channel.send).toHaveBeenCalledWith("ping");
      channel.receive("pong");
      await vi.advanceTimersByTimeAsync(4_000);
      expect(channel.readyState).toBe("open");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(channel.readyState).toBe("closed");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(options.direct.onRoute).toHaveBeenLastCalledWith("peer", false);
    } finally {
      lifetime.abort();
      vi.useRealTimers();
    }
  });

  it("detaches a silent peer without cancelling the existing lease", async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    try {
      const { channel, options } = mediaFixture("jpeg");
      watchDirectDevicePreview(options.direct, lifetime.signal, () => async () => false);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(channel.readyState).toBe("closed");
      expect(options.direct.onRoute).toHaveBeenLastCalledWith("peer", false);
    } finally {
      lifetime.abort();
      vi.useRealTimers();
    }
  });

  it("honors an immediate refusal without interrupting a static HTTP viewer", async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    try {
      const { channel, options } = mediaFixture("jpeg");
      watchDirectDevicePreview(options.direct, lifetime.signal, () => async () => false);
      channel.close();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(channel.readyState).toBe("closed");
      expect(options.direct.onRoute).toHaveBeenLastCalledWith("peer", false);
    } finally {
      lifetime.abort();
      vi.useRealTimers();
    }
  });
});
