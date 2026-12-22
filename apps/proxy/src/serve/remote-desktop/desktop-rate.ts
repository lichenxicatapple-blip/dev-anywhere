import type { RemoteDesktopQuality } from "@dev-anywhere/shared";
import type { DesktopHeight, DesktopRate } from "./adapter.js";

export type DeliverySample = {
  at: number;
  elapsed: number;
  bytes: number;
  frames: number;
  painted: number;
  inFlight: number;
  rttMs: number;
  queued: number;
  blocked: boolean;
};

const profiles = {
  hd: { height: 1440, relay: 8_000_000, direct: 12_000_000, cap: 16_000_000 },
  auto: { height: 1080, relay: 4_500_000, direct: 8_000_000, cap: 12_000_000 },
  smooth: { height: 720, relay: 2_200_000, direct: 3_500_000, cap: 4_500_000 },
} as const;
const FLOOR = 800_000;
const STEP_MS = 2000;

// One encoder, one controller. Only samples on its current displayed path
// drive adaptation. No synthetic speed probes on a static desktop.
export class DesktopRateControl {
  private bitrate: number;
  private fps = 60;
  private pressure = 0;
  private windows = 0;
  private healthy = 0;
  private queue = 0;
  private previousAt = 0;
  private lastStep = -Infinity;
  private canRefine = true;
  maxHeight: DesktopHeight;

  constructor(
    readonly quality: RemoteDesktopQuality,
    readonly relay: boolean,
  ) {
    const profile = profiles[quality];
    this.maxHeight = profile.height;
    this.bitrate = relay ? profile.relay : profile.direct;
  }
  settings(): DesktopRate {
    return {
      bitrate: this.bitrate,
      fps: this.fps,
      refineBitrate: this.canRefine
        ? Math.min(
            profiles[this.quality].cap,
            Math.max(
              Math.round(this.bitrate * 1.8),
              this.quality === "smooth" ? 4_500_000 : 10_000_000,
            ),
          )
        : 0,
    };
  }
  update(s: DeliverySample) {
    const elapsed = Math.min(s.elapsed, 1250);
    if (s.elapsed > 2000 || (this.previousAt && s.at - this.previousAt > 2000)) {
      this.healthy = 0;
      this.pressure = this.windows = 0;
      this.queue = 0;
    }
    this.previousAt = s.at;
    // The last RTT of traffic normally hasn't reached both ends of the
    // feedback loop yet. Bound the tolerance even with a stale RTT sample.
    const outstanding = Math.max(0, s.inFlight - (this.bitrate * Math.min(500, s.rttMs)) / 8000);
    const backlog = (outstanding * 8000) / this.bitrate;
    const congested =
      s.blocked ||
      s.queued >= 5 ||
      (s.frames >= 6 && !s.painted) ||
      (backlog > 125 && (backlog > 350 || outstanding > this.queue + 8192));
    this.queue = outstanding;
    // Small desktop changes need very few bytes. One healthy delivery window
    // can raise the rate, but restoring the resolution needs sustained progress.
    const healthy =
      s.frames >= 2 && s.painted > 0 && s.bytes > 0 && !congested && backlog < 90 && s.queued <= 2;
    this.canRefine = !congested && s.queued <= 1 && backlog < 60;
    this.windows = congested ? this.windows + 1 : 0;
    this.pressure = congested ? this.pressure + elapsed : 0;
    this.healthy = healthy ? this.healthy + elapsed : 0;
    if (this.windows >= 2 && this.pressure >= 1000 && s.at - this.lastStep >= STEP_MS) {
      this.bitrate = Math.max(FLOOR, Math.round(this.bitrate * 0.7));
      this.fps = Math.max(20, this.fps - 10);
      this.lastStep = s.at;
    } else if (healthy && s.at - this.lastStep >= STEP_MS) {
      this.bitrate = Math.min(profiles[this.quality].cap, Math.round(this.bitrate * 1.25));
      this.fps = Math.min(60, this.fps + 10);
      this.lastStep = s.at;
    }
    if (
      this.quality === "auto" &&
      (this.maxHeight === 1080 ? this.pressure >= 4000 : this.healthy >= 12_000)
    ) {
      this.maxHeight = this.maxHeight === 1080 ? 720 : 1080;
      this.healthy = this.pressure = this.windows = 0;
    }
  }
}
