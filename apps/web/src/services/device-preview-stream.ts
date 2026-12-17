import {
  DEVICE_PREVIEW_FRAME_MAX_BYTES,
  DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES,
  DEVICE_PREVIEW_HTTP_FRAME_HEADER_BYTES,
  decodeDevicePreviewH264HttpPacketHeader,
} from "@dev-anywhere/shared";
import {
  watchDirectDevicePreview,
  type DirectDevicePreview,
  type DevicePreviewTransport,
} from "./device-preview-direct";
import { getRelayClientToken } from "@/lib/relay-client-token";

interface DevicePreviewHttpFrame {
  onPaint?: () => void;
  sequence: number;
  jpeg: Uint8Array;
}

export interface DevicePreviewHttpH264Packet {
  requestKeyframe?: () => boolean;
  sequence: number;
  kind: "configuration" | "frame";
  keyframe: boolean;
  durationMs: number;
  data: Uint8Array;
}

interface DevicePreviewStreamSize {
  width: number;
  height: number;
}

/** A frame may span many HTTP or RTC chunks. Allocate its validated payload once and fill it
 * incrementally, so receiving 16 KiB at a time never recopies the previous fragments. */
class DevicePreviewRecordParser<T> {
  private readonly header: Uint8Array;
  private filled = 0;
  private record?: { bytes: Uint8Array; complete: T };

  constructor(
    headerLength: number,
    private readonly begin: (header: Uint8Array) => { bytes: Uint8Array; complete: T },
    private readonly truncatedMessage: string,
  ) {
    this.header = new Uint8Array(headerLength);
  }

  push(chunk: Uint8Array): T[] {
    const records: T[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      const destination = this.record?.bytes ?? this.header;
      const count = Math.min(destination.length - this.filled, chunk.length - offset);
      destination.set(chunk.subarray(offset, offset + count), this.filled);
      this.filled += count;
      offset += count;
      if (this.filled !== destination.length) continue;
      this.filled = 0;
      if (this.record) {
        records.push(this.record.complete);
        this.record = undefined;
      } else {
        this.record = this.begin(this.header);
      }
    }
    return records;
  }

  finish(): void {
    if (this.filled === 0 && !this.record) return;
    this.filled = 0;
    this.record = undefined;
    throw new Error(this.truncatedMessage);
  }
}

export class DevicePreviewHttpFrameParser extends DevicePreviewRecordParser<DevicePreviewHttpFrame> {
  constructor() {
    super(
      DEVICE_PREVIEW_HTTP_FRAME_HEADER_BYTES,
      (bytes) => {
        const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const length = header.getUint32(0, true);
        if (length === 0 || length > DEVICE_PREVIEW_FRAME_MAX_BYTES) {
          throw new RangeError(`Invalid device preview frame length: ${length}`);
        }
        const jpeg = new Uint8Array(length);
        return { bytes: jpeg, complete: { sequence: header.getUint32(4, true), jpeg } };
      },
      "Device preview stream ended with a truncated frame",
    );
  }
}

export class DevicePreviewHttpH264PacketParser extends DevicePreviewRecordParser<DevicePreviewHttpH264Packet> {
  constructor() {
    super(
      DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES,
      (bytes) => {
        const header = decodeDevicePreviewH264HttpPacketHeader(bytes);
        if (!header) throw new RangeError("Invalid H.264 device preview packet header");
        const data = new Uint8Array(header.annexBLength);
        return {
          bytes: data,
          complete: {
            sequence: header.packetSequence,
            kind: header.configuration ? "configuration" : "frame",
            keyframe: header.keyframe,
            durationMs: header.durationMs,
            data,
          },
        };
      },
      "H.264 device preview stream ended with a truncated packet",
    );
  }
}

interface ConsumeDevicePreviewStreamOptions {
  signal: AbortSignal;
  direct?: DirectDevicePreview;
  onFrame: (frame: DevicePreviewHttpFrame) => void | Promise<void>;
  onRelayFrameReceived?: (sequence: number) => void;
  fetch?: typeof globalThis.fetch;
}

interface ConsumeDevicePreviewH264StreamOptions {
  signal: AbortSignal;
  direct?: DirectDevicePreview;
  onPacket: (packet: DevicePreviewHttpH264Packet) => void | Promise<void>;
  onSize?: (size: DevicePreviewStreamSize) => void;
  fetch?: typeof globalThis.fetch;
}

function assertTrustedDevicePreviewStreamUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value, globalThis.location.href);
  } catch {
    throw new Error("无效的模拟器画面地址");
  }
  if (
    url.origin !== globalThis.location.origin ||
    url.username !== "" ||
    url.password !== "" ||
    !/^\/api\/device-preview-streams\/[A-Za-z0-9_-]{1,256}$/u.test(url.pathname) ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("拒绝连接不受信任的模拟器画面地址");
  }
}

function streamSize(response: Response): DevicePreviewStreamSize | null {
  const width = Number(response.headers.get("X-Device-Width"));
  const height = Number(response.headers.get("X-Device-Height"));
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    return null;
  }
  return { width, height };
}

async function fetchDevicePreviewStream(
  url: string,
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch,
  requestFrameAck = false,
): Promise<Response> {
  assertTrustedDevicePreviewStreamUrl(url);
  const clientToken = getRelayClientToken();
  const response = await fetchImpl(url, {
    method: "GET",
    cache: "no-store",
    credentials: "same-origin",
    headers: {
      ...(clientToken ? { Authorization: `Bearer ${clientToken}` } : {}),
      ...(requestFrameAck ? { "X-Device-Preview-Frame-Ack": "1" } : {}),
    },
    signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`无法打开模拟器画面（${response.status}）`);
  }
  return response;
}

export async function consumeDevicePreviewStream(
  url: string,
  options: ConsumeDevicePreviewStreamOptions,
): Promise<void> {
  // The Relay client token authenticates every machine on a Relay. Never attach it to a URL
  // supplied by a compromised Proxy unless it is the exact same-origin, Relay-owned endpoint.
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const parser = new DevicePreviewHttpFrameParser();
  const direct = options.direct;
  assertTrustedDevicePreviewStreamUrl(url);
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal]);
  let lastSequence = -1;
  let transport: DevicePreviewTransport = "relay";
  const accept = (frame: DevicePreviewHttpFrame, source: DevicePreviewTransport) => {
    if (signal.aborted || frame.sequence <= lastSequence) return;
    lastSequence = frame.sequence;
    if (transport !== source) direct?.onTransport?.(source);
    transport = source;
    return options.onFrame(frame);
  };
  const watch = (direct: DirectDevicePreview) =>
    watchDirectDevicePreview(direct, signal, (acknowledgePaint) => {
      const directParser = new DevicePreviewHttpFrameParser();
      return async (bytes) => {
        const latestDirect = directParser.push(bytes).at(-1);
        if (!latestDirect || latestDirect.sequence <= lastSequence) return false;
        latestDirect.onPaint = () => acknowledgePaint(latestDirect.sequence);
        await accept(latestDirect, "direct");
        return true;
      };
    });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    if (direct?.peerId) watch(direct);
    const response = await fetchDevicePreviewStream(
      url,
      signal,
      fetchImpl,
      Boolean(options.onRelayFrameReceived),
    );
    const acknowledge =
      response.headers.get("X-Device-Preview-Frame-Ack") === "1"
        ? options.onRelayFrameReceived
        : undefined;
    if (response.headers.get("X-Device-Preview-Format") !== "jpeg") {
      throw new Error("开发机返回了错误的模拟器画面格式");
    }
    if (direct && !direct.peerId && response.headers.get("X-Device-Preview-Direct") === "1")
      watch(direct);
    reader = response.body!.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Only the newest complete JPEG in each batch is worth painting.
      const latest = parser.push(value).at(-1);
      if (!latest) continue;
      await accept(latest, "relay");
      if (!signal.aborted) acknowledge?.(latest.sequence);
    }
    parser.finish();
  } finally {
    lifetime.abort();
    reader?.releaseLock();
  }
}

export async function consumeDevicePreviewH264Stream(
  url: string,
  options: ConsumeDevicePreviewH264StreamOptions,
): Promise<void> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const parser = new DevicePreviewHttpH264PacketParser();
  const direct = options.direct;
  assertTrustedDevicePreviewStreamUrl(url);
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal]);
  let lastSequence = -1;
  let transport: DevicePreviewTransport = "relay";
  // Both routes carry the same viewer sequence. At each handoff discard late packets and
  // resume only at a configuration + keyframe pair, never a delta from another GOP.
  const pendingConfiguration: Partial<Record<DevicePreviewTransport, DevicePreviewHttpH264Packet>> =
    {};
  const accept = async (packet: DevicePreviewHttpH264Packet, source: DevicePreviewTransport) => {
    if (signal.aborted || packet.sequence <= lastSequence) return false;
    if (source !== transport) {
      if (packet.kind === "configuration") {
        pendingConfiguration[source] = packet;
        return false;
      }
      const config = pendingConfiguration[source];
      if (!packet.keyframe || !config || config.sequence <= lastSequence) return false;
      delete pendingConfiguration[source];
      lastSequence = packet.sequence;
      transport = source;
      direct?.onTransport?.(source);
      await options.onPacket(config);
      if (signal.aborted || transport !== source || lastSequence !== packet.sequence) return false;
    }
    lastSequence = packet.sequence;
    await options.onPacket(packet);
    return packet.keyframe;
  };
  const watch = (direct: DirectDevicePreview) =>
    watchDirectDevicePreview(direct, signal, (acknowledgeKeyframe, requestKeyframe) => {
      const directParser = new DevicePreviewHttpH264PacketParser();
      return async (bytes) => {
        let synced = false;
        for (const packet of directParser.push(bytes)) {
          packet.requestKeyframe = () => requestKeyframe(packet.sequence);
          if (await accept(packet, "direct")) {
            acknowledgeKeyframe(packet.sequence);
            synced = true;
          }
        }
        return synced;
      };
    });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    if (direct?.peerId) watch(direct);
    const response = await fetchDevicePreviewStream(url, signal, fetchImpl);
    if (response.headers.get("X-Device-Preview-Format") !== "h264_annex_b") {
      throw new Error("开发机没有返回 H.264 模拟器画面");
    }
    const size = streamSize(response);
    // A hot direct IDR can beat the HTTP headers. Its decoded dimensions win.
    if (size && lastSequence < 0) options.onSize?.(size);
    if (direct && !direct.peerId && response.headers.get("X-Device-Preview-Direct") === "1")
      watch(direct);
    reader = response.body!.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const packet of parser.push(value)) {
        await accept(packet, "relay");
      }
    }
    parser.finish();
  } finally {
    lifetime.abort();
    reader?.releaseLock();
  }
}
