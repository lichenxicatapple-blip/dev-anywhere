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
      onChannel: (channel: RTCDataChannel, markUnreachable: () => void) => void,
    ) => {
      onChannel(channel as unknown as RTCDataChannel, vi.fn());
    },
  );
  const onTransport = vi.fn();
  const options = {
    signal: new AbortController().signal,
    direct: { leaseId: "test-lease", route: { watchDevicePreview }, onTransport },
    fetch,
  };
  return { channel, options, http, watchDevicePreview, onTransport };
}

describe("simulator media route handoff", () => {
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
    expect(watchDevicePreview).not.toHaveBeenCalled();
    http.enqueue(packet(1, "key"));
    await vi.waitFor(() => expect(watchDevicePreview).toHaveBeenCalledTimes(1));
    channel.receive(packet(3, "delta"));
    channel.receive(packet(4, "config"));
    channel.receive(packet(5, "delta"));
    channel.receive(packet(6, "key"));
    await vi.waitFor(() => expect(onTransport).toHaveBeenCalledWith("direct"));
    http.enqueue(packet(2, "delta"));
    channel.receive(packet(7, "delta"));
    await vi.waitFor(() => expect(onPacket.mock.calls.at(-1)?.[0].sequence).toBe(7));
    channel.close();
    http.enqueue(packet(8, "delta"));
    http.enqueue(packet(9, "config"));
    http.enqueue(packet(10, "key"));
    http.close();
    await session;
    expect(onPacket.mock.calls.map(([frame]) => frame.sequence)).toEqual([0, 1, 4, 6, 7, 9, 10]);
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
  it("keeps a responsive static peer alive and reacquires HTTP when both SCTP and Relay recovery stall", async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    try {
      const { options, channel } = mediaFixture("jpeg");
      const restart = vi.fn();
      watchDirectDevicePreview(
        options.direct,
        lifetime.signal,
        () => async () => true,
        () => ({ sequence: 9, transport: "direct" }),
        restart,
      );
      channel.receive(Uint8Array.of(1));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(channel.send).toHaveBeenCalledWith("ping");
      channel.receive("pong");
      await vi.advanceTimersByTimeAsync(4_000);
      expect(channel.readyState).toBe("open");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(channel.readyState).toBe("closed");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(restart).toHaveBeenCalledOnce();
    } finally {
      lifetime.abort();
      vi.useRealTimers();
    }
  });

  it("reacquires the Relay lease if an advertised channel swallows its first frame and the HTTP handoff", async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    try {
      const { channel, options } = mediaFixture("jpeg");
      const restart = vi.fn();
      watchDirectDevicePreview(
        options.direct,
        lifetime.signal,
        () => async () => false,
        () => ({ sequence: 1, transport: "relay" }),
        restart,
      );
      await vi.advanceTimersByTimeAsync(6_000);
      expect(channel.readyState).toBe("closed");
      expect(restart).toHaveBeenCalledOnce();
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
      const restart = vi.fn();
      watchDirectDevicePreview(
        options.direct,
        lifetime.signal,
        () => async () => false,
        () => ({ sequence: 1, transport: "relay" }),
        restart,
      );
      channel.close();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(channel.readyState).toBe("closed");
      expect(restart).not.toHaveBeenCalled();
    } finally {
      lifetime.abort();
      vi.useRealTimers();
    }
  });
});
