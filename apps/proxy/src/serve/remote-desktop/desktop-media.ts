import { WebSocket } from "ws";
import type { DataChannel } from "node-datachannel";
import {
  encodeDevicePreviewH264ProxyPacket,
  encodeDevicePreviewH264HttpPacket,
  RemoteDesktopDirectInputSchema,
  type DevicePreviewH264Packet,
  type RemoteDesktopDirectInput,
  type RemoteDesktopInputAck,
  type PreviewScope,
  type ControlMessage,
} from "@dev-anywhere/shared";
import { forwardDirectMedia, type DirectMediaSink } from "../direct-media.js";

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
type Route = {
  close: () => void;
  send: (config: DevicePreviewH264Packet | undefined, frame: DevicePreviewH264Packet) => void;
  blocked: boolean;
  needsKeyframe: boolean;
};
type DirectRoute = Route & { peerId: string; keyframes: Set<number>; confirmed: boolean };
const HIGH_WATER = 192 * 1024;
const WRITE_STALL_MS = 10_000;

// Each leg has its own recovery point. A slow leg never pauses the shared
// encoder. Once any inter-frame dependency is dropped only a fresh GOP can start it.
export class DesktopMedia {
  private direct?: DirectRoute;
  private relay?: Route;
  private inputClose?: () => void;
  private connecting?: WebSocket;
  private closed = false;
  constructor(
    private readonly hooks: {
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
  private writable(route: Route) {
    route.blocked = false;
    if (route.needsKeyframe) this.hooks.resync();
  }
  push(config: DevicePreviewH264Packet | undefined, frame: DevicePreviewH264Packet) {
    const send = (route: Route) => {
      if (route.blocked) {
        route.needsKeyframe = true;
        return;
      }
      if (route.needsKeyframe && !config) return;
      route.needsKeyframe = false;
      try {
        route.send(config, frame);
      } catch {
        route.close();
      }
    };
    if (this.direct) send(this.direct);
    if (this.relay && !this.direct?.confirmed) send(this.relay);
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
        encodeDevicePreviewH264ProxyPacket(msg.streamId, packet),
        { binary: true, compress: false },
        (err) => {
          if (err) route.close();
        },
      );
    const route: Route = {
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
          route.blocked = true;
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
      peerId: peer.peerId,
      keyframes: new Set(),
      confirmed: false,
      blocked: false,
      needsKeyframe: true,
      close: sink.close,
      send: (config, frame) => {
        if (!peer.valid()) return sink.close();
        const bytes = encodeDevicePreviewH264HttpPacket(frame);
        if (config) {
          route.keyframes.add(frame.packetSequence);
          if (route.keyframes.size > 8)
            route.keyframes.delete(route.keyframes.values().next().value!);
          sink.write(Buffer.concat([encodeDevicePreviewH264HttpPacket(config), bytes]));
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
        route.blocked = true;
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
    channel.onMessage((raw) => {
      if (
        this.inputClose !== close ||
        this.direct?.peerId !== peer.peerId ||
        !peer.valid() ||
        typeof raw !== "string" ||
        raw.length > 4096
      )
        return close();
      try {
        const message = RemoteDesktopDirectInputSchema.parse(JSON.parse(raw));
        if (message.input.kind === "text") return close();
        void this.hooks
          .input(message)
          .then((ack) => {
            if (closed || !peer.valid()) return;
            if (!channel.isOpen() || channel.bufferedAmount() > 65536) return close();
            channel.sendMessage(JSON.stringify(ack));
          })
          .catch(close);
      } catch {
        close();
      }
    });
  }
  detach() {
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
