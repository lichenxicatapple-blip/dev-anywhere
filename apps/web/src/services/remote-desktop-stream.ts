import { desktopChannelId } from "@dev-anywhere/shared";
import type {
  RemoteDesktopAction,
  DesktopCipher,
  RemoteDesktopResult,
  RemoteDesktopErrorCode,
} from "@dev-anywhere/shared";
import type { DirectFileRoute } from "@/lib/direct-file-transfer";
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
  receivedBytes: number;
  receivedFrames: number;
  paintedFrames: number;
  lastFrame: number;
  ack?: (n: number) => void;
};
interface StreamOptions {
  cipher: Pick<DesktopCipher, "packet">;
  route: Pick<DirectFileRoute, "watchDesktop" | "ready">;
  leaseId: string;
  displayGeneration: number;
  rtt?: () => number;
  canvas: HTMLCanvasElement;
  mediaHost?: HTMLElement;
  background?: () => boolean;
  request: (action: RemoteDesktopAction, signal?: AbortSignal) => Promise<RemoteDesktopResult>;
  input: (channel: RTCDataChannel) => void;
  paint: (transport: Source, width: number, height: number) => void;
  failed: (code: RemoteDesktopErrorCode) => void;
  reconnecting: () => void;
}
const leg = (source: Source): Leg => ({
  source,
  parser: new DevicePreviewHttpH264PacketParser(true),
  last: 0,
  lastFrame: 0,
  receivedBytes: 0,
  receivedFrames: 0,
  paintedFrames: 0,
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
  private feedback?: ReturnType<typeof setInterval>;
  private high = 0;
  private confirmedFirst = 0;
  private paintedSequence = 0;
  private retry = 0;
  private fallback?: ReturnType<typeof setTimeout>;
  private decoderTimer?: ReturnType<typeof setTimeout>;
  private resyncTimer?: ReturnType<typeof setTimeout>;
  constructor(private readonly options: StreamOptions) {}
  continuity() {
    const path = this.active;
    if (
      !path ||
      path.config ||
      !this.confirmedFirst ||
      !this.painted ||
      !this.player ||
      // Decoding is asynchronous. Prove only the last presented sequence,
      // tolerating a small pipeline at both ends of the foreground request.
      this.paintedSequence <= 0 ||
      path.lastFrame < this.paintedSequence ||
      path.lastFrame - this.paintedSequence > 2 ||
      this.player.queued() > 2
    )
      return;
    return { source: path.source, first: this.confirmedFirst, sequence: this.paintedSequence };
  }
  start() {
    const { route, leaseId, input } = this.options;
    if (route.ready) this.fallback = setTimeout(() => this.openHttp(), 1500);
    else this.openHttp();
    watchDirectMedia(
      route.watchDesktop.bind(route),
      {
        leaseId: desktopChannelId(leaseId, this.options.displayGeneration),
        onInputChannel: input,
        background: this.options.background,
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
          await this.read(next, bytes, this.peer ?? "", this.life.signal);
          return this.active === next;
        };
      },
    );
  }
  private async read(path: Leg, data: Uint8Array, streamId: string, signal: AbortSignal) {
    if (this.life.signal.aborted) return;
    path.receivedBytes += data.byteLength;
    for (const packet of path.parser.push(data)) {
      if (packet.sequence <= path.last) throw new Error("Invalid desktop sequence");
      const opened = await this.options.cipher.packet(
        path.source,
        this.options.displayGeneration,
        streamId,
        {
          packetSequence: packet.sequence,
          configuration: packet.kind === "configuration",
          keyframe: packet.keyframe,
          durationMs: packet.durationMs,
          annexB: packet.data,
        },
      );
      if (
        signal.aborted ||
        this.life.signal.aborted ||
        (path.source === "p2p" && path !== this.direct)
      )
        return;
      packet.data = opened.annexB;
      path.last = packet.sequence;
      if (packet.kind === "configuration") {
        if (path.config) throw new Error("Repeated desktop configuration");
        path.config = packet;
        continue;
      }
      path.receivedFrames++;
      path.lastFrame = packet.sequence;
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
        // A Relay → direct upgrade within this display keeps the presented
        // pixels and input grant alive until the direct decoder takes over.
        if (!upgrade && this.active) this.options.reconnecting();
        this.resetPlayer(upgrade);
        this.active = path;
        this.install(path, packet.sequence);
      }
      if (!config && packet.sequence !== this.high + 1) throw new Error("Incomplete desktop GOP");
      this.high = packet.sequence;
      if (config) this.player?.feed(config);
      this.player?.feed(packet);
    }
  }
  private install(path: Leg, first: number) {
    const { canvas, displayGeneration, leaseId } = this.options;
    let authorized = false;
    const generation = ++this.playerGeneration;
    const live = () =>
      this.playerGeneration === generation && this.active === path && !this.life.signal.aborted;
    const accept = () => {
      if (path.source === "p2p") {
        // The Proxy must move its displayed route before either the
        // DataChannel ACK or HTTP abort can retire the previous grant.
        path.ack?.(first);
        if (!live()) return; // An ACK send failure can start a new HTTP leg.
        clearTimeout(this.fallback);
        this.http?.abort();
        this.http = undefined;
      }
      authorized = true;
      this.confirmedFirst = first;
      this.report(path, displayGeneration);
      this.options.paint(path.source, canvas.width, canvas.height);
    };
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
      this.player = desktopPlayback(
        canvas,
        this.useWebCodecs,
        {
          paint: (caughtUp = true) => {
            if (!live()) return;
            // Receiving or handing a packet to the decoder is not presentation.
            this.paintedSequence = caughtUp ? path.lastFrame : 0;
            path.paintedFrames = Math.min(path.receivedFrames, path.paintedFrames + 1);
            if (!this.painted) {
              this.painted = true;
              clearTimeout(this.decoderTimer);
              clearTimeout(this.resyncTimer);
              this.retry = 0;
              void this.options
                .request(
                  {
                    kind: "display_ack",
                    leaseId,
                    displayGeneration,
                    source: path.source,
                    sequence: first,
                  },
                  this.life.signal,
                )
                .then((result) => {
                  if (!live()) return;
                  if (result.kind !== "ok")
                    return this.options.failed(result.kind === "error" ? result.code : "protocol");
                  accept();
                });
            } else if (authorized) this.options.paint(path.source, canvas.width, canvas.height);
          },
          resync: () => {
            if (live()) this.resync();
          },
          error: () => queueMicrotask(fail),
        },
        this.options.mediaHost,
      );
      // Some decoders buffer the only keyframe of an entirely static screen.
      this.resyncTimer = setTimeout(() => {
        if (!this.painted) this.resync();
      }, 900);
      this.decoderTimer = setTimeout(fail, 5000);
    } catch {
      queueMicrotask(fail);
    }
  }
  private report(path: Leg, displayGeneration: number) {
    let lastReported = 0,
      pending = false;
    this.feedback = setInterval(() => {
      if (
        this.options.background?.() ||
        pending ||
        path !== this.active ||
        path.receivedBytes === lastReported
      )
        return;
      pending = true;
      lastReported = path.receivedBytes;
      void this.options
        .request(
          {
            kind: "feedback",
            leaseId: this.options.leaseId,
            displayGeneration,
            source: path.source,
            sequence: path.lastFrame,
            receivedBytes: path.receivedBytes,
            receivedFrames: path.receivedFrames,
            paintedFrames: path.paintedFrames,
            queuedFrames: this.player?.queued() ?? 0,
            rttMs: this.options.rtt?.() ?? 0,
          },
          this.life.signal,
        )
        .finally(() => {
          pending = false;
        });
    }, 750);
  }
  private resync() {
    if (!this.life.signal.aborted)
      void this.options.request(
        { kind: "resync", leaseId: this.options.leaseId },
        this.life.signal,
      );
  }
  private resetPlayer(keepPicture = false) {
    ++this.playerGeneration;
    clearInterval(this.feedback);
    this.active = undefined;
    this.painted = false;
    this.confirmedFirst = this.paintedSequence = 0;
    clearTimeout(this.decoderTimer);
    clearTimeout(this.resyncTimer);
    this.player?.close();
    this.player = undefined;
    if (!keepPicture) this.clearCanvas();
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
    const ticket = await request(
      {
        kind: "relay",
        leaseId,
        failedPeerId,
        displayGeneration: this.options.displayGeneration,
      },
      signal,
    );
    signal.throwIfAborted();
    if (ticket.kind !== "relay") throw new Error("Desktop channel unavailable");
    const response = await fetch(
      `/api/remote-desktop-streams/${encodeURIComponent(ticket.streamId)}`,
      {
        credentials: "same-origin",
        headers: { "x-desktop-ticket": ticket.ticket },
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
        await this.read(path, value, ticket.streamId, signal);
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
    this.resetPlayer();
  }
  private clearCanvas() {
    const { canvas } = this.options;
    canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
  }
}
