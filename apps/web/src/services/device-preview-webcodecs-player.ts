import type { DevicePreviewHttpH264Packet } from "./device-preview-stream";

const MAX_DECODE_QUEUE = 6;
const MAX_PENDING_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_AGE_MS = 150;
const DEFAULT_FRAME_DURATION_MS = 1000 / 30;

interface PlayerOptions {
  onSize: (size: { width: number; height: number }) => void;
  onStart: () => void;
  onPaint?: (caughtUp: boolean) => void;
  keepPictureOnError?: boolean;
  onError: (error: Error) => void;
  onResyncRequired?: (error: Error) => void;
}

function annexBCodec(data: Uint8Array): string | null {
  for (let index = 2; index + 4 < data.length; index += 1) {
    if (
      data[index - 2] === 0 &&
      data[index - 1] === 0 &&
      data[index] === 1 &&
      (data[index + 1]! & 0x1f) === 7
    ) {
      const profile = Array.from(data.subarray(index + 2, index + 5), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      return `avc1.${profile}`;
    }
  }
  return null;
}

export class DevicePreviewWebCodecsPlayer {
  static isAvailable(): boolean {
    return typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function";
  }

  private codec: string | null = null;
  private parameterSets: Uint8Array | null = null;
  private decoder: VideoDecoder | null = null;
  private nextTimestamp = 0;
  private submittedTimestamp = -1;
  private readonly queued: { bytes: number; at: number }[] = [];
  private started = false;
  private destroyed = false;
  private readonly context: CanvasRenderingContext2D;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly options: PlayerOptions,
  ) {
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Could not initialize the preview canvas");
    this.context = context;
  }

  feed(packet: DevicePreviewHttpH264Packet): void {
    if (this.destroyed) return;
    try {
      if (packet.kind === "configuration") {
        // idb repeats the SPS/PPS on periodic IDRs. Keep the live decoder
        // (and its last painted picture) until the parameters actually change.
        if (
          this.parameterSets?.length === packet.data.length &&
          packet.data.every((byte, index) => byte === this.parameterSets![index])
        )
          return;
        this.resetDecoder();
        this.codec = annexBCodec(packet.data);
        if (!this.codec) throw new Error("Preview is missing H.264 sequence parameters");
        this.parameterSets = packet.data;
        return;
      }
      if (!this.codec || !this.parameterSets) return;
      const pending = this.decoder?.decodeQueueSize ?? 0;
      // WebCodecs dequeues in decode order. Keep only metadata for compressed
      // packets the decoder hasn't consumed yet, never their backing buffers.
      if (this.queued.length > pending) this.queued.splice(0, this.queued.length - pending);
      const oldest = this.queued[0];
      if (
        pending >= MAX_DECODE_QUEUE ||
        (oldest &&
          (performance.now() - oldest.at >= MAX_PENDING_AGE_MS ||
            this.queued.reduce((sum, item) => sum + item.bytes, packet.data.byteLength) >
              MAX_PENDING_BYTES))
      ) {
        // Delta frames depend on earlier packets. Skip to the next IDR after discarding the queue.
        this.resetDecoder();
        if (!packet.keyframe) {
          this.options.onResyncRequired?.(new Error("H.264 decode queue overflowed"));
          return;
        }
      }
      if (!this.decoder && !packet.keyframe) return;
      const decoder = this.decoder ?? this.createDecoder(this.codec);
      let data = packet.data;
      if (packet.keyframe) {
        // Annex B key chunks must carry the SPS and PPS before the IDR picture.
        data = new Uint8Array(this.parameterSets.byteLength + packet.data.byteLength);
        data.set(this.parameterSets);
        data.set(packet.data, this.parameterSets.byteLength);
      }
      const duration = Math.round((packet.durationMs || DEFAULT_FRAME_DURATION_MS) * 1000);
      this.submittedTimestamp = this.nextTimestamp;
      decoder.decode(
        new EncodedVideoChunk({
          type: packet.keyframe ? "key" : "delta",
          timestamp: this.nextTimestamp,
          duration,
          data,
        }),
      );
      this.queued.push({ bytes: data.byteLength, at: performance.now() });
      this.nextTimestamp += duration;
    } catch (error) {
      this.fail(error);
    }
  }

  get queuedFrames() {
    return this.decoder?.decodeQueueSize ?? 0;
  }

  destroy(keepPicture = false): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.resetDecoder();
    if (!keepPicture) this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private createDecoder(codec: string): VideoDecoder {
    const decoder = new VideoDecoder({
      output: (frame) => {
        if (this.decoder !== decoder) {
          frame.close();
          return;
        }
        this.paint(frame);
      },
      error: (error) => {
        if (this.decoder === decoder) this.fail(error);
      },
    });
    this.decoder = decoder;
    decoder.configure({ codec, optimizeForLatency: true });
    return decoder;
  }

  private paint(frame: VideoFrame): void {
    try {
      const width = frame.displayWidth;
      const height = frame.displayHeight;
      const resized = this.canvas.width !== width || this.canvas.height !== height;
      if (resized) {
        this.canvas.width = width;
        this.canvas.height = height;
      }
      this.context.drawImage(frame, 0, 0, width, height);
      this.options.onPaint?.(frame.timestamp === this.submittedTimestamp);
      if (resized || !this.started) this.options.onSize({ width, height });
      if (!this.started) {
        this.started = true;
        this.options.onStart();
      }
    } catch (error) {
      this.fail(error);
    } finally {
      frame.close();
    }
  }

  private resetDecoder(): void {
    const decoder = this.decoder;
    this.decoder = null;
    this.queued.length = 0;
    if (decoder && decoder.state !== "closed") decoder.close();
  }

  private fail(error: unknown): void {
    this.destroy(this.options.keepPictureOnError);
    this.options.onError(error instanceof Error ? error : new Error(String(error)));
  }
}
