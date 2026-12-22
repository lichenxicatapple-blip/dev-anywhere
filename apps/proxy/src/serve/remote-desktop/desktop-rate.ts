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
  auto: { height: 1440, relay: 6_000_000, direct: 10_000_000, cap: 16_000_000 },
  balanced: { height: 1080, relay: 4_500_000, direct: 8_000_000, cap: 12_000_000 },
  smooth: { height: 720, relay: 2_200_000, direct: 3_500_000, cap: 4_500_000 },
} as const;
const FLOOR = 800_000;
const STEP_MS = 2000;

type Source = { sourceWidth: number; sourceHeight: number };
// Mirror CaptureLimit.scale in rfb-vt-bridge.swift, including rotation and
// even-pixel rounding. Keep the highest cap for each distinct output so
// learning the source size never forces an identical encoder restart.
export function outputSize(limit: DesktopHeight, source: Source) {
  const { sourceWidth: w, sourceHeight: h } = source;
  const ratio = Math.min(1, (limit * 16) / 9 / Math.max(w, h), limit / Math.min(w, h));
  return [w, h].map((n) => Math.max(2, Math.floor((n * ratio) / 2) * 2)).join("x");
}
function ladder(source?: Source) {
  const limits: DesktopHeight[] = [1440, 1080, 720];
  if (!source) return limits;
  const seen = new Set<string>();
  return limits.filter((limit) => {
    const size = outputSize(limit, source);
    if (seen.has(size)) return false;
    seen.add(size);
    return true;
  });
}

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
  private levels: DesktopHeight[] = [];
  private readonly profile: (typeof profiles)[RemoteDesktopQuality];
  maxHeight: DesktopHeight;

  constructor(
    readonly quality: RemoteDesktopQuality,
    readonly relay: boolean,
    readonly version: 2 | 3 = 3,
    source?: Source,
    previousHeight?: DesktopHeight,
  ) {
    const profile = (this.profile =
      version === 2 && quality === "auto" ? profiles.balanced : profiles[quality]);
    this.maxHeight = previousHeight ?? profile.height;
    this.bitrate = relay ? profile.relay : profile.direct;
    this.setSource(source);
  }
  setSource(source?: Source) {
    if (this.quality !== "auto") return;
    this.levels = this.version === 2 ? [1080, 720] : ladder(source);
    // If two caps collapse after hotplug, their effective output is identical.
    this.maxHeight =
      this.levels.filter((limit) => limit >= this.maxHeight).at(-1) ?? this.levels[0];
    this.healthy = this.pressure = this.windows = 0;
  }
  settings(): DesktopRate {
    return {
      bitrate: this.bitrate,
      fps: this.fps,
      refineBitrate: this.canRefine
        ? Math.min(
            this.profile.cap,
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
      this.bitrate = Math.min(this.profile.cap, Math.round(this.bitrate * 1.25));
      this.fps = Math.min(60, this.fps + 10);
      this.lastStep = s.at;
    }
    const step = this.pressure >= 4000 ? 1 : this.healthy >= 12_000 ? -1 : 0;
    const next = this.levels[this.levels.indexOf(this.maxHeight) + step];
    if (this.quality === "auto" && step && next) {
      this.maxHeight = next;
      this.healthy = this.pressure = this.windows = 0;
    }
  }
}
