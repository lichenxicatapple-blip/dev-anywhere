import type {
  RemoteDesktopAction,
  RemoteDesktopResult,
  RemoteDesktopErrorCode,
} from "@dev-anywhere/shared";
import type { DirectFileRoute } from "@/lib/direct-file-transfer";
import { getRelayClientToken } from "@/lib/relay-client-token";
import { DevicePreviewWebCodecsPlayer } from "./device-preview-webcodecs-player";
import { watchDirectMedia } from "./device-preview-direct";
import {
  DevicePreviewHttpH264PacketParser,
  type DevicePreviewHttpH264Packet,
} from "./device-preview-stream";
import { desktopPlayback } from "./remote-desktop-playback";

type Source = "p2p" | "relay";
type Leg = {
  source: Source;
  parser: DevicePreviewHttpH264PacketParser;
  config?: DevicePreviewHttpH264Packet;
  last: number;
  ack?: (n: number) => void;
};
interface StreamOptions {
  route: Pick<DirectFileRoute, "watchDesktop" | "ready">;
  leaseId: string;
  canvas: HTMLCanvasElement;
  request: (action: RemoteDesktopAction, signal?: AbortSignal) => Promise<RemoteDesktopResult>;
  input: (channel: RTCDataChannel) => void;
  rtt: (ms: number) => void;
  paint: (transport: Source, width: number, height: number) => void;
  telemetry: (fps: number, bitrateKbps: number) => void;
  failed: (code: RemoteDesktopErrorCode) => void;
  reconnecting: () => void;
}
const leg = (source: Source): Leg => ({
  source,
  parser: new DevicePreviewHttpH264PacketParser(),
  last: 0,
});

// The HTTP and SCTP readers never share a record parser. Only a fresh
// configuration + IDR pair may cross the source fence.
export class RemoteDesktopStream {
  private readonly life = new AbortController();
  private http?: AbortController;
  private direct?: Leg;
  private peer?: string;
  private active?: Leg;
  private player?: ReturnType<typeof desktopPlayback>;
  private useWebCodecs = DevicePreviewWebCodecsPlayer.isAvailable();
  private playerGeneration = 0;
  private painted = false;
  private high = 0;
  private retry = 0;
  private fallback?: ReturnType<typeof setTimeout>;
  private decoderTimer?: ReturnType<typeof setTimeout>;
  private resyncTimer?: ReturnType<typeof setTimeout>;
  private telemetry?: ReturnType<typeof setInterval>;
  private frames = 0;
  private bytes = 0;
  constructor(private readonly options: StreamOptions) {}
  start() {
    const { route, leaseId, input, rtt } = this.options;
    let time = performance.now();
    this.telemetry = setInterval(() => {
      const now = performance.now(),
        elapsed = Math.max(1, now - time);
      this.options.telemetry(
        Math.round((1000 * this.frames) / elapsed),
        Math.round((8 * this.bytes) / elapsed),
      );
      this.bytes = 0;
      this.frames = 0;
      time = now;
    }, 2000);
    if (route.ready) this.fallback = setTimeout(() => this.openHttp(), 1500);
    else this.openHttp();
    watchDirectMedia(
      route.watchDesktop.bind(route),
      {
        leaseId,
        onInputChannel: input,
        onRtt: rtt,
        onRoute: (id, active) => {
          if (active) this.peer = id;
          else if (id === this.peer) {
            this.peer = undefined;
            this.direct = undefined;
            if (this.active?.source === "p2p") {
              this.options.reconnecting();
              this.resetPlayer();
              this.openHttp(id);
            } else if (!this.http) this.openHttp(id);
          }
          return true;
        },
      },
      this.life.signal,
      (ack) => {
        const next = leg("p2p");
        this.direct = next;
        next.ack = ack;
        return async (bytes) => {
          if (this.direct !== next) return false;
          this.read(next, bytes);
          return this.active === next;
        };
      },
    );
  }
  private read(path: Leg, data: Uint8Array) {
    if (this.life.signal.aborted) return;
    for (const packet of path.parser.push(data)) {
      if (packet.sequence <= path.last) throw new Error("Invalid desktop sequence");
      path.last = packet.sequence;
      if (packet.kind === "configuration") {
        if (path.config) throw new Error("Repeated desktop configuration");
        path.config = packet;
        continue;
      }
      const config = path.config;
      path.config = undefined;
      if (packet.keyframe !== !!config || (config && config.sequence + 1 !== packet.sequence))
        throw new Error("Missing desktop parameters");
      // A static desktop may have only one IDR, deliberately duplicated on
      // both legs. Permit the exact same IDR to upgrade Relay to SCTP.
      const upgrade = path.source === "p2p" && !!config && this.active?.source === "relay";
      if (
        packet.sequence < this.high ||
        (packet.sequence === this.high && !upgrade) ||
        (path.source === "relay" && this.active?.source === "p2p")
      )
        continue;
      if (path !== this.active) {
        if (!config) continue;
        this.resetPlayer();
        this.active = path;
        this.install(path, packet.sequence);
      }
      if (!config && packet.sequence !== this.high + 1) throw new Error("Incomplete desktop GOP");
      this.high = packet.sequence;
      this.bytes += packet.data.length + (config?.data.length ?? 0);
      if (config) this.player?.feed(config);
      this.player?.feed(packet);
    }
  }
  private install(path: Leg, first: number) {
    const { canvas } = this.options;
    const generation = ++this.playerGeneration;
    const live = () =>
      this.playerGeneration === generation && this.active === path && !this.life.signal.aborted;
    const fail = () => {
      if (!live()) return;
      this.resetPlayer();
      if (this.useWebCodecs) {
        this.useWebCodecs = false;
        this.resync();
        this.decoderTimer = setTimeout(() => this.options.failed("encoder_unavailable"), 6000);
      } else this.options.failed("encoder_unavailable");
    };
    try {
      this.player = desktopPlayback(canvas, this.useWebCodecs, {
        paint: () => {
          if (!live()) return;
          this.frames++;
          if (!this.painted) {
            this.painted = true;
            clearTimeout(this.decoderTimer);
            clearTimeout(this.resyncTimer);
            this.retry = 0;
            if (path.source === "p2p") {
              // Only a decoded, presented picture can stop the Relay leg.
              path.ack?.(first);
              clearTimeout(this.fallback);
              this.http?.abort();
              this.http = undefined;
            }
          }
          this.options.paint(path.source, canvas.width, canvas.height);
        },
        resync: () => {
          if (live()) this.resync();
        },
        error: () => queueMicrotask(fail),
      });
      // Some decoders buffer the only keyframe of an entirely static screen.
      this.resyncTimer = setTimeout(() => {
        if (!this.painted) this.resync();
      }, 900);
      this.decoderTimer = setTimeout(fail, 5000);
    } catch {
      queueMicrotask(fail);
    }
  }
  private resync() {
    if (!this.life.signal.aborted)
      void this.options.request(
        { kind: "resync", leaseId: this.options.leaseId },
        this.life.signal,
      );
  }
  private resetPlayer() {
    ++this.playerGeneration;
    this.active = undefined;
    this.painted = false;
    clearTimeout(this.decoderTimer);
    clearTimeout(this.resyncTimer);
    this.player?.close();
    this.player = undefined;
  }
  private openHttp(failedPeerId?: string) {
    if (this.life.signal.aborted || (this.active?.source === "p2p" && this.painted)) return;
    clearTimeout(this.fallback);
    this.http?.abort();
    const attempt = new AbortController();
    this.http = attempt;
    const deadline = setTimeout(() => attempt.abort(), 16_000);
    void this.readHttp(attempt.signal, failedPeerId, () => clearTimeout(deadline))
      .catch(() => {
        if (this.http !== attempt || this.life.signal.aborted) return;
        this.http = undefined;
        attempt.abort();
        if (this.active?.source === "p2p") return;
        this.resetPlayer();
        if (this.retry++ >= 2) return this.options.failed("transport");
        this.options.reconnecting();
        this.fallback = setTimeout(() => this.openHttp(failedPeerId), 500 * this.retry);
      })
      .finally(() => clearTimeout(deadline));
  }
  private async readHttp(
    signal: AbortSignal,
    failedPeerId: string | undefined,
    started: () => void,
  ) {
    const { leaseId, request } = this.options;
    const ticket = await request({ kind: "relay", leaseId, failedPeerId }, signal);
    signal.throwIfAborted();
    const token = getRelayClientToken();
    if (ticket.kind !== "relay" || !token) throw new Error("Desktop channel unavailable");
    const response = await fetch(
      `/api/remote-desktop-streams/${encodeURIComponent(ticket.streamId)}`,
      {
        headers: { Authorization: `Bearer ${token}`, "x-desktop-ticket": ticket.ticket },
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal,
      },
    );
    if (
      !response.ok ||
      !response.body ||
      response.headers.get("x-remote-desktop-format") !== "h264_annex_b"
    )
      throw new Error("Desktop relay unavailable");
    const reader = response.body.getReader(),
      path = leg("relay");
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) throw new Error("Desktop stream closed");
        this.read(path, value);
        if (this.active === path) started();
      }
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  close() {
    this.life.abort();
    this.http?.abort();
    this.http = undefined;
    clearTimeout(this.fallback);
    clearInterval(this.telemetry);
    this.resetPlayer();
    const { canvas } = this.options;
    canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
  }
}
