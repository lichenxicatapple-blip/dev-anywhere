import type { RemoteDesktopQuality } from "@dev-anywhere/shared";
import type { DesktopRate } from "./adapter.js";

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

const caps = { auto: 12_000_000, hd: 16_000_000, smooth: 4_500_000 };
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
  private switched = -Infinity;
  private canRefine = false;
  hd: boolean;

  constructor(
    readonly quality: RemoteDesktopQuality,
    readonly relay: boolean,
  ) {
    this.hd = quality !== "smooth";
    this.bitrate = Math.min(caps[quality], relay ? 2_200_000 : 6_000_000);
  }
  settings(): DesktopRate {
    return {
      bitrate: this.bitrate,
      fps: this.fps,
      refineBitrate: this.canRefine
        ? Math.min(caps[this.quality], Math.round(this.bitrate * 1.4))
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
    const busy =
      s.elapsed <= 2000 &&
      s.frames >= 3 &&
      s.painted > 0 &&
      s.bytes * 8000 >= this.bitrate * elapsed * 0.5;
    this.canRefine = !congested && s.queued <= 1 && backlog < 60;
    this.windows = congested ? this.windows + 1 : 0;
    this.pressure = congested ? this.pressure + elapsed : 0;
    this.healthy = !congested && busy && backlog < 90 && s.queued <= 2 ? this.healthy + elapsed : 0;
    if (this.windows >= 2 && this.pressure >= 1000 && s.at - this.lastStep >= STEP_MS) {
      this.bitrate = Math.max(FLOOR, Math.round(this.bitrate * 0.7));
      this.fps = Math.max(20, this.fps - 10);
      this.lastStep = s.at;
    } else if (this.healthy >= STEP_MS && s.at - this.lastStep >= STEP_MS) {
      this.bitrate = Math.min(caps[this.quality], Math.round(this.bitrate * 1.12));
      this.fps = Math.min(60, this.fps + 10);
      this.lastStep = s.at;
    }
    if (
      this.quality === "auto" &&
      s.at - this.switched >= 10_000 &&
      (this.hd ? this.pressure >= 4000 : this.healthy >= 12_000)
    ) {
      this.hd = !this.hd;
      this.switched = s.at;
      this.healthy = this.pressure = this.windows = 0;
      this.canRefine = false;
    }
  }
}
