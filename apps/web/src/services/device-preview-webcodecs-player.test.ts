import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DevicePreviewHttpH264Packet } from "./device-preview-stream";
import { DevicePreviewWebCodecsPlayer } from "./device-preview-webcodecs-player";

const parameterSets = Uint8Array.of(0, 0, 0, 1, 0x67, 0x42, 0x80, 0x1f, 0, 0, 1, 0x68, 2);
const idr = Uint8Array.of(0, 0, 0, 1, 0x65, 3);
const delta = Uint8Array.of(0, 0, 1, 0x41, 4);

function configuration(data = parameterSets): DevicePreviewHttpH264Packet {
  return { sequence: 0, kind: "configuration", keyframe: false, durationMs: 0, data };
}

function frame(keyframe: boolean): DevicePreviewHttpH264Packet {
  return { sequence: 1, kind: "frame", keyframe, durationMs: 33, data: keyframe ? idr : delta };
}

class MockDecoder {
  static instances: MockDecoder[] = [];
  state: CodecState = "unconfigured";
  decodeQueueSize = 0;
  configure = vi.fn((_config: VideoDecoderConfig) => {
    this.state = "configured";
  });
  decode = vi.fn<(chunk: EncodedVideoChunkInit) => void>();
  close = vi.fn(() => {
    this.state = "closed";
  });

  constructor(readonly init: VideoDecoderInit) {
    MockDecoder.instances.push(this);
  }
}

function createPlayer() {
  const canvas = document.createElement("canvas");
  const drawImage = vi.fn();
  const clearRect = vi.fn();
  vi.spyOn(canvas, "getContext").mockReturnValue({
    drawImage,
    clearRect,
  } as unknown as CanvasRenderingContext2D);
  const options = {
    onSize: vi.fn(),
    onStart: vi.fn(),
    onPaint: vi.fn(),
    onError: vi.fn(),
    onResyncRequired: vi.fn(),
  };
  const player = new DevicePreviewWebCodecsPlayer(canvas, options);
  return { player, options, clearRect, drawImage };
}

function decodedFrame(displayWidth = 324, displayHeight = 720) {
  const close = vi.fn();
  return { frame: { displayWidth, displayHeight, close } as unknown as VideoFrame, close };
}

describe("DevicePreviewWebCodecsPlayer", () => {
  beforeEach(() => {
    MockDecoder.instances = [];
    vi.stubGlobal("VideoDecoder", MockDecoder);
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        constructor(init: EncodedVideoChunkInit) {
          Object.assign(this, init);
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("distinguishes the latest painted frame from a delayed output without retaining either frame", () => {
    const { player, options } = createPlayer();
    player.feed(configuration());
    player.feed(frame(true));
    player.feed(frame(false));
    const decoder = MockDecoder.instances[0]!;
    for (const [chunk] of decoder.decode.mock.calls) {
      const { frame, close } = decodedFrame();
      decoder.init.output(Object.assign(frame, { timestamp: chunk.timestamp }));
      expect(close).toHaveBeenCalledOnce();
    }
    expect(options.onPaint.mock.calls).toEqual([[false], [true]]);
    player.destroy();
  });

  it("starts each decoder at an Annex B key chunk and paints decoded frames immediately", () => {
    const { player, options, drawImage } = createPlayer();
    player.feed(configuration());
    player.feed(frame(false));
    expect(MockDecoder.instances).toHaveLength(0);
    player.feed(frame(true));
    player.feed(frame(false));
    const decoder = MockDecoder.instances[0]!;
    expect(decoder.configure).toHaveBeenCalledWith({
      codec: "avc1.42801f",
      optimizeForLatency: true,
    });
    expect(decoder.decode).toHaveBeenNthCalledWith(1, {
      type: "key",
      timestamp: 0,
      duration: 33_000,
      data: Uint8Array.from([...parameterSets, ...idr]),
    });
    expect(decoder.decode).toHaveBeenNthCalledWith(2, {
      type: "delta",
      timestamp: 33_000,
      duration: 33_000,
      data: delta,
    });
    const first = decodedFrame();
    decoder.init.output(first.frame);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(first.frame, 0, 0, 324, 720);
    expect(first.close).toHaveBeenCalledOnce();
    expect(options.onSize).toHaveBeenCalledExactlyOnceWith({ width: 324, height: 720 });

    const rotated = decodedFrame(720, 324);
    decoder.init.output(rotated.frame);
    expect(drawImage).toHaveBeenLastCalledWith(rotated.frame, 0, 0, 720, 324);
    expect(rotated.close).toHaveBeenCalledOnce();
    expect(options.onSize).toHaveBeenLastCalledWith({ width: 720, height: 324 });
    expect(options.onStart).toHaveBeenCalledOnce();
    expect(options.onError).not.toHaveBeenCalled();
    player.destroy();
  });

  it("keeps the prior pixels through a scale change and ignores output from a retired generation", () => {
    const { player, drawImage, clearRect, options } = createPlayer();
    player.feed(configuration());
    player.feed(frame(true));
    const first = MockDecoder.instances[0]!;
    first.init.output(decodedFrame(904, 1966).frame);
    player.feed(configuration());
    player.feed(frame(true));
    expect(MockDecoder.instances).toHaveLength(1);
    const replacement = parameterSets.slice();
    replacement[7] = 0x34;
    player.feed(configuration(replacement));
    first.init.output(decodedFrame(904, 1966).frame);
    expect(clearRect).not.toHaveBeenCalled();
    expect(drawImage).toHaveBeenCalledOnce();
    player.feed(frame(true));
    MockDecoder.instances[1]!.init.output(decodedFrame(2622, 1206).frame);
    expect(options.onSize).toHaveBeenLastCalledWith({ width: 2622, height: 1206 });
    expect(options.onStart).toHaveBeenCalledOnce();
    expect(clearRect).not.toHaveBeenCalled();
    player.destroy();
  });

  it("erases the revoked lease's pixels and rejects late output on the same canvas", () => {
    const { player, drawImage, clearRect } = createPlayer();
    player.feed(configuration());
    player.feed(frame(true));
    const decoder = MockDecoder.instances[0]!;
    decoder.init.output(decodedFrame(324, 720).frame);
    player.destroy();
    const late = decodedFrame();
    decoder.init.output(late.frame);
    expect(clearRect).toHaveBeenCalledExactlyOnceWith(0, 0, 324, 720);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(late.close).toHaveBeenCalledOnce();
  });

  it("drops an overloaded decoder and resumes at the next IDR without replaying its old output", () => {
    const { player, drawImage, options } = createPlayer();
    player.feed(configuration());
    player.feed(frame(true));
    const decoder = MockDecoder.instances[0]!;
    decoder.decodeQueueSize = 6;
    player.feed(frame(false));
    expect(decoder.close).toHaveBeenCalledOnce();
    player.feed(frame(false));
    expect(MockDecoder.instances).toHaveLength(1);
    expect(options.onResyncRequired).toHaveBeenCalledOnce();
    expect(options.onError).not.toHaveBeenCalled();
    player.feed(frame(true));
    expect(MockDecoder.instances).toHaveLength(2);
    const late = decodedFrame();
    decoder.init.output(late.frame);
    expect(late.close).toHaveBeenCalledOnce();
    expect(drawImage).not.toHaveBeenCalled();
    player.destroy();
  });

  it.each(["age", "bytes"])(
    "requests a new GOP on compressed packet %s overload and can use an immediately available keyframe",
    (reason) => {
      vi.useFakeTimers();
      const { player, options } = createPlayer();
      try {
        player.feed(configuration());
        player.feed(frame(true));
        const decoder = MockDecoder.instances[0]!;
        decoder.decodeQueueSize = 1;
        if (reason === "age") vi.advanceTimersByTime(151);
        const delta = frame(false);
        if (reason === "bytes") delta.data = new Uint8Array(2 * 1024 * 1024);
        player.feed(delta);
        expect(options.onResyncRequired).toHaveBeenCalledOnce();
        player.feed(frame(true));
        MockDecoder.instances[1]!.decodeQueueSize = 6;
        player.feed(frame(true));
        expect(MockDecoder.instances).toHaveLength(3);
        expect(options.onResyncRequired).toHaveBeenCalledOnce();
      } finally {
        player.destroy();
        vi.useRealTimers();
      }
    },
  );

  it("reports decoder failures and ignores late callbacks so the caller can switch players", () => {
    const { player, options } = createPlayer();
    player.feed(configuration());
    player.feed(frame(true));
    const decoder = MockDecoder.instances[0]!;
    const error = new DOMException("Codec unavailable", "NotSupportedError");
    decoder.init.error(error);
    decoder.init.error(error);
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining("Codec unavailable") }),
    );
    expect(decoder.close).toHaveBeenCalledOnce();
    player.feed(frame(true));
    expect(MockDecoder.instances).toHaveLength(1);
  });
});
