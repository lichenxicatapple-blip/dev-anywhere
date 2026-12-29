import { WebSocket } from "ws";
import type { DataChannel } from "node-datachannel";
import {
  DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES,
  type RemoteDesktopAction,
  type DesktopCipher,
  encodeDevicePreviewH264ProxyPacket,
  encodeDevicePreviewH264HttpPacket,
  RemoteDesktopDirectInputSchema,
  type DevicePreviewH264Packet,
  type RemoteDesktopDirectInput,
  type RemoteDesktopInputAck,
  type PreviewScope,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { DeliverySample } from "./desktop-rate.js";
import { forwardDirectMedia, type DirectMediaSink } from "../direct-media.js";

export type DesktopMediaCipher = Pick<DesktopCipher, "packet" | "openInput" | "sealInput">;

export interface DesktopPeer {
  clientId: string;
  scope: PreviewScope;
  peerId: string;
  valid(): boolean;
}
export type DesktopChannelHandler = (
  peer: DesktopPeer,
  leaseId: string,
  input: boolean,
  data: DataChannel,
  lifetime: AbortSignal,
  done: () => void,
) => void;
type Feedback = Extract<RemoteDesktopAction, { kind: "feedback" }>;
type Receipt = Extract<RemoteDesktopAction, { kind: "display_ack" }>;
function counters() {
  return {
    keyframes: new Set<number>(),
    encrypting: Promise.resolve(),
    pending: 0,
    droppedThrough: 0,
    sentBytes: 0,
    sentFrames: 0,
    last: 0,
    acknowledged: 0,
    pressure: false,
    blockedAt: 0,
    at: performance.now(),
    previous: undefined as Feedback | undefined,
  };
}
type Route = ReturnType<typeof counters> & {
  streamId: string;
  close: () => void;
  send: (config: DevicePreviewH264Packet | undefined, frame: DevicePreviewH264Packet) => void;
  blocked: boolean;
  needsKeyframe: boolean;
};
type DirectRoute = Route & { peerId: string; confirmed: boolean };
const HIGH_WATER = 192 * 1024;
const WRITE_STALL_MS = 10_000;

// Each leg has its own recovery point. A slow leg never pauses the shared
// encoder. Once any inter-frame dependency is dropped only a fresh GOP can start it.
export class DesktopMedia {
  private direct?: DirectRoute;
  private relay?: Route;
  private displayed?: Route;
  private inputClose?: () => void;
  private connecting?: WebSocket;
  private closed = false;
  constructor(
    private readonly hooks: {
      cipher: DesktopMediaCipher;
      generation: () => number;
      changed: () => void;
      resync: () => void;
      input: (event: RemoteDesktopDirectInput) => Promise<RemoteDesktopInputAck>;
      release: () => void;
    },
  ) {}

  get active() {
    return !!this.direct || !!this.relay;
  }
  get relaying() {
    return !!this.relay && !this.direct?.confirmed;
  }
  get blocked() {
    // Stop encoding only while no leg can consume a new picture. Keep a
    // healthy observer moving even if another path is stalled.
    return (
      this.active &&
      (!this.direct || this.direct.blocked) &&
      (!this.relay || !!this.direct?.confirmed || this.relay.blocked)
    );
  }
  get painted() {
    return !!this.displayed && (this.direct === this.displayed || this.relay === this.displayed);
  }
  get displayedSource() {
    if (!this.painted) return;
    return this.displayed === this.direct ? "p2p" : "relay";
  }
  continuous(
    proof: NonNullable<Extract<RemoteDesktopAction, { kind: "foreground" }>["continuity"]>,
  ) {
    const route = this.displayed;
    return (
      !!route &&
      this.displayedSource === proof.source &&
      !route.blocked &&
      !route.needsKeyframe &&
      proof.first === route.acknowledged &&
      proof.sequence >= proof.first &&
      proof.sequence <= route.last &&
      route.last - proof.sequence <= 12
    );
  }
  confirm(receipt: Receipt) {
    const route = receipt.source === "p2p" ? this.direct : this.relay;
    if (
      !route ||
      !route.keyframes.has(receipt.sequence) ||
      receipt.sequence < route.acknowledged ||
      (route === this.relay && this.direct?.confirmed)
    )
      return false;
    this.displayed = route;
    route.acknowledged = receipt.sequence;
    if (route === this.direct) this.direct.confirmed = true;
    this.hooks.changed();
    return true;
  }
  feedback(report: Feedback): DeliverySample | undefined {
    const route = this.displayed;
    if (
      !route ||
      this.displayedSource !== report.source ||
      report.sequence < route.acknowledged ||
      report.sequence > route.last ||
      report.receivedBytes > route.sentBytes ||
      report.receivedFrames > route.sentFrames ||
      report.paintedFrames > report.receivedFrames ||
      report.queuedFrames > report.receivedFrames
    )
      return;
    const prev = route.previous;
    if (
      prev &&
      (report.sequence < prev.sequence ||
        report.receivedBytes <= prev.receivedBytes ||
        report.receivedFrames < prev.receivedFrames ||
        report.paintedFrames < prev.paintedFrames)
    )
      return;
    const at = performance.now();
    const elapsed = at - route.at;
    if (elapsed < 350) return;
    route.at = at;
    route.previous = report;
    const blocked = route.pressure || route.blocked;
    route.pressure = false;
    return {
      at,
      elapsed,
      bytes: report.receivedBytes - (prev?.receivedBytes ?? 0),
      frames: report.receivedFrames - (prev?.receivedFrames ?? 0),
      painted: report.paintedFrames - (prev?.paintedFrames ?? 0),
      inFlight: route.sentBytes - report.receivedBytes,
      rttMs: report.rttMs,
      queued: report.queuedFrames,
      blocked,
    };
  }
  private block(route: Route) {
    if (route.blocked) return;
    route.blockedAt = performance.now();
    route.blocked = true;
    this.hooks.changed();
  }
  private writable(route: Route) {
    route.blocked = false;
    if (performance.now() - route.blockedAt >= 60) route.pressure = true;
    this.hooks.changed();
    if (route.needsKeyframe) this.hooks.resync();
  }
  push(config: DevicePreviewH264Packet | undefined, frame: DevicePreviewH264Packet) {
    const send = (
      route: Route,
      config: DevicePreviewH264Packet | undefined,
      frame: DevicePreviewH264Packet,
    ) => {
      if (route.blocked) {
        route.pressure = true;
        route.needsKeyframe = true;
        return;
      }
      if (route.needsKeyframe && !config) return;
      // An older IDR can finish encryption after a subsequent frame was
      // dropped. It must not clear the recovery barrier for that gap.
      route.needsKeyframe = frame.packetSequence <= route.droppedThrough;
      try {
        if (config) {
          route.keyframes.add(frame.packetSequence);
          if (route.keyframes.size > 8)
            route.keyframes.delete(route.keyframes.values().next().value!);
          route.sentBytes +=
            DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES + config.annexB.byteLength;
        }
        route.last = frame.packetSequence;
        route.sentFrames++;
        route.sentBytes += DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES + frame.annexB.byteLength;
        route.send(config, frame);
      } catch {
        route.close();
      }
    };
    const enqueue = (route: Route, path: "p2p" | "relay") => {
      const { cipher } = this.hooks;
      // Bound the work before WebCrypto as well as after it. Dropping a
      // dependency makes the leg wait for a fresh configuration + IDR.
      if (route.blocked || route.pending >= 4) {
        route.pressure = true;
        route.droppedThrough = frame.packetSequence;
        route.needsKeyframe = true;
        return;
      }
      const generation = this.hooks.generation();
      const current = () =>
        !this.closed &&
        generation === this.hooks.generation() &&
        (path === "p2p" ? this.direct === route : this.relay === route && !this.direct?.confirmed);
      route.pending++;
      route.encrypting = route.encrypting
        .then(async () => {
          if (!current() || (route.needsKeyframe && !config)) return;
          const protect = (p: DevicePreviewH264Packet) =>
            cipher.packet(path, generation, route.streamId, p);
          const [header, picture] = await Promise.all([config && protect(config), protect(frame)]);
          if (current()) send(route, header, picture);
        })
        .catch(() => route.close())
        .finally(() => {
          if (--route.pending === 0 && route.needsKeyframe && !route.blocked && current())
            this.hooks.resync();
        });
    };
    if (this.direct) enqueue(this.direct, "p2p");
    if (this.relay && !this.direct?.confirmed) enqueue(this.relay, "relay");
  }

  openRelay(base: string, msg: ControlMessage<"remote_desktop_stream_start">) {
    if (this.closed) return;
    if (msg.failedPeerId && this.direct?.peerId === msg.failedPeerId) this.direct.close();
    this.connecting?.terminate();
    const socket = new WebSocket(base.replace(/\/$/u, "") + "/proxy-desktop", {
      perMessageDeflate: false,
      handshakeTimeout: 6500,
      maxPayload: 1024,
      headers: { "x-desktop-ticket": msg.ticket },
    });
    this.connecting = socket;
    let timer: NodeJS.Timeout | undefined;
    let blockedAt = 0,
      lastQueued = 0;
    const retire = () => {
      clearTimeout(timer);
      if (this.connecting === socket) this.connecting = undefined;
      if (this.relay === route) {
        this.relay = undefined;
        this.hooks.changed();
      }
    };
    const check = () => {
      if (this.relay !== route) return;
      const queued = socket.bufferedAmount;
      if (queued <= HIGH_WATER / 4) return this.writable(route);
      if (queued < lastQueued) blockedAt = performance.now();
      if (performance.now() - blockedAt >= WRITE_STALL_MS) return route.close();
      lastQueued = queued;
      timer = setTimeout(check, 40).unref();
    };
    const write = (packet: DevicePreviewH264Packet) =>
      socket.send(
        encodeDevicePreviewH264ProxyPacket(msg.streamId, packet, true),
        { binary: true, compress: false },
        (err) => {
          if (err) route.close();
        },
      );
    const route: Route = {
      streamId: msg.streamId,
      ...counters(),
      blocked: false,
      needsKeyframe: true,
      close: () => {
        retire();
        socket.terminate();
      },
      send: (config, frame) => {
        if (config) write(config);
        write(frame);
        if (socket.bufferedAmount >= HIGH_WATER) {
          this.block(route);
          lastQueued = socket.bufferedAmount;
          blockedAt = performance.now();
          timer = setTimeout(check, 40).unref();
        }
      },
    };
    socket.on("error", () => route.close());
    socket.on("close", retire);
    socket.on("open", () => {
      if (this.connecting !== socket || this.closed) return route.close();
      this.connecting = undefined;
      const old = this.relay;
      this.relay = route;
      old?.close();
      this.hooks.changed();
      this.hooks.resync();
    });
  }

  openDirect(peer: DesktopPeer, channel: DataChannel, lifetime: AbortSignal, done: () => void) {
    forwardDirectMedia(
      channel,
      (sink) => {
        if (this.closed || !peer.valid()) return;
        return this.attach(peer, sink);
      },
      lifetime,
      done,
    );
  }
  private attach(peer: DesktopPeer, sink: DirectMediaSink) {
    const route: DirectRoute = {
      streamId: peer.peerId,
      peerId: peer.peerId,
      ...counters(),
      confirmed: false,
      blocked: false,
      needsKeyframe: true,
      close: sink.close,
      send: (config, frame) => {
        if (!peer.valid()) return sink.close();
        const bytes = encodeDevicePreviewH264HttpPacket(frame, true);
        if (config) {
          sink.write(Buffer.concat([encodeDevicePreviewH264HttpPacket(config, true), bytes]));
        } else sink.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      },
    };
    this.direct?.close();
    this.direct = route;
    // Connect the producer after the credit writer has installed the consumer.
    queueMicrotask(() => {
      if (this.direct === route) {
        this.hooks.changed();
        this.hooks.resync();
      }
    });
    return {
      pause: () => {
        this.block(route);
      },
      resume: () => {
        if (this.direct === route) this.writable(route);
      },
      destroy: () => {
        if (this.direct !== route) return;
        this.direct = undefined;
        this.inputClose?.();
        if (this.relay) {
          this.relay.needsKeyframe = true;
          this.hooks.resync();
        }
        this.hooks.changed();
      },
      report: ({ kind, value }: { kind: "rx" | "resync" | "ack"; value: number }) => {
        if (this.direct !== route || !peer.valid()) return;
        if (kind === "resync") this.hooks.resync();
        if (kind === "ack" && route.keyframes.has(value) && !route.confirmed) {
          route.confirmed = true;
          this.hooks.changed();
        }
      },
    };
  }

  openInput(peer: DesktopPeer, channel: DataChannel, lifetime: AbortSignal, done: () => void) {
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      lifetime.removeEventListener("abort", close);
      if (this.inputClose === close) {
        this.inputClose = undefined;
        this.hooks.release();
      }
      channel.close();
      done();
    };
    if (this.closed || !peer.valid() || this.direct?.peerId !== peer.peerId || lifetime.aborted)
      return close();
    this.inputClose?.();
    this.inputClose = close;
    lifetime.addEventListener("abort", close, { once: true });
    channel.onClosed(close);
    channel.onError(close);
    let pending = 0;
    let tail = Promise.resolve();
    channel.onMessage((raw) => {
      if (
        this.inputClose !== close ||
        this.direct?.peerId !== peer.peerId ||
        !peer.valid() ||
        typeof raw !== "string" ||
        raw.length > 4096
      )
        return close();
      if (++pending > 64) return close();
      const { cipher } = this.hooks;
      tail = tail
        .then(async () => {
          const message = RemoteDesktopDirectInputSchema.parse(await cipher.openInput(raw));
          if (closed || !peer.valid() || message.input.kind === "text") return close();
          const ack = await this.hooks.input(message);
          const reply = await cipher.sealInput(ack);
          if (closed || !peer.valid()) return;
          if (!channel.isOpen() || channel.bufferedAmount() > 65536) return close();
          channel.sendMessage(reply);
        })
        .catch(close)
        .finally(() => {
          pending--;
        });
    });
  }
  detach() {
    this.displayed = undefined;
    this.connecting?.terminate();
    this.connecting = undefined;
    this.relay?.close();
    this.direct?.close();
    this.inputClose?.();
  }
  close() {
    this.closed = true;
    this.detach();
  }
}
