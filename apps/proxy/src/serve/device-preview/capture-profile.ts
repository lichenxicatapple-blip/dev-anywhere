import type { DevicePreviewQuality } from "@dev-anywhere/shared";

/** Resolved encoder settings. Only a healthy direct route selects the automatic high tier. */
export interface CaptureProfile {
  tier: DevicePreviewQuality;
  fps: number;
}

export const IOS_ENCODERS = {
  smooth: { scaleFactor: 0.5, compressionQuality: 0.45 },
  auto: { scaleFactor: 0.75, compressionQuality: 0.8 },
  hd: { scaleFactor: 1, compressionQuality: 0.85 },
} as const;

export const ANDROID_ENCODERS = {
  smooth: { maxSize: 720, bitRate: 2_200_000 },
  auto: { maxSize: 1080, bitRate: 6_000_000 },
  hd: { maxSize: 1440, bitRate: 8_000_000 },
} as const;

export function sameProfile(a: CaptureProfile, b: CaptureProfile): boolean {
  return a.fps === b.fps && a.tier === b.tier;
}

export function viewerProfile(
  quality: DevicePreviewQuality,
  fast: boolean,
  requestedFps: number,
): CaptureProfile {
  return {
    tier: quality === "auto" && !fast ? "smooth" : quality,
    fps: Math.min(fast ? 60 : 30, requestedFps),
  };
}

/** With no controller, satisfy the highest requested resolution and frame rate. */
export function mergeProfiles(a: CaptureProfile, b: CaptureProfile): CaptureProfile {
  const tier =
    a.tier === "hd" || b.tier === "hd"
      ? "hd"
      : a.tier === "auto" || b.tier === "auto"
        ? "auto"
        : "smooth";
  return { tier, fps: Math.max(a.fps, b.fps) };
}
