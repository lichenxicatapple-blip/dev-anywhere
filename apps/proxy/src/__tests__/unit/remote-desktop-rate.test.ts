import { describe, expect, it } from "vitest";
import { DesktopRateControl, type DeliverySample } from "#src/serve/remote-desktop/desktop-rate.js";

describe("desktop delivery budget", () => {
  function samples(rate: DesktopRateControl) {
    let at = 0;
    return (count: number, options: Partial<DeliverySample> = {}) => {
      for (let i = 0; i < count; i++) {
        const elapsed = options.elapsed ?? 750;
        at += elapsed;
        rate.update({
          at,
          elapsed,
          bytes: (rate.settings().bitrate * elapsed) / 8000,
          frames: 40,
          painted: 39,
          queued: 1,
          inFlight: 0,
          rttMs: 80,
          blocked: false,
          ...options,
        });
      }
    };
  }
  it.each([
    ["hd", 1440, 8_000_000, 12_000_000, 16_000_000],
    ["auto", 1440, 6_000_000, 10_000_000, 16_000_000],
    ["balanced", 1080, 4_500_000, 8_000_000, 12_000_000],
    ["smooth", 720, 2_200_000, 3_500_000, 4_500_000],
  ] as const)(
    "starts %s with separate Relay and direct budgets and permits immediate refinements",
    (quality, height, relay, direct, cap) => {
      for (const overRelay of [true, false]) {
        const rate = new DesktopRateControl(quality, overRelay);
        const tick = samples(rate);
        expect(rate.maxHeight).toBe(height);
        expect(rate.settings()).toEqual({
          bitrate: overRelay ? relay : direct,
          fps: 60,
          refineBitrate: overRelay
            ? { hd: 14_400_000, auto: 10_800_000, balanced: 10_000_000, smooth: 4_500_000 }[quality]
            : cap,
        });
        tick(100, { frames: 2, painted: 1, bytes: 1024 });
        expect(rate.settings()).toEqual({ bitrate: cap, fps: 60, refineBitrate: cap });
      }
    },
  );
  it("raises the rate on sparse office updates, respecting cooldown, queue and paint progress", () => {
    const rate = new DesktopRateControl("balanced", true);
    const tick = samples(rate);
    const small = { frames: 2, bytes: 700, painted: 1, queued: 2 };
    tick(1, { ...small, painted: 0 });
    tick(1, { ...small, queued: 3 });
    expect(rate.settings()).toMatchObject({ bitrate: 4_500_000, refineBitrate: 0 });
    tick(1, small);
    expect(rate.settings().bitrate).toBe(5_625_000);
    tick(2, small);
    expect(rate.settings().bitrate).toBe(5_625_000);
    tick(1, { ...small, frames: 1, elapsed: 6000 });
    expect(rate.settings().bitrate).toBe(5_625_000);
    tick(1, { ...small, elapsed: 3500, queued: 0 });
    expect(rate.settings()).toEqual({ bitrate: 7_031_250, refineBitrate: 12_000_000, fps: 60 });
  });
  it("starts at 1440p on Relay, tolerates ordinary RTT and reduces only on sustained backlog", () => {
    const rate = new DesktopRateControl("auto", true);
    const tick = samples(rate);
    expect(rate.maxHeight).toBe(1440);
    tick(1, { inFlight: 30000, rttMs: 115, frames: 1, painted: 1 });
    tick(1, { blocked: true, elapsed: 1000 });
    expect(rate.settings()).toEqual({ bitrate: 6_000_000, fps: 60, refineBitrate: 0 });
    tick(1, { inFlight: 190000 });
    expect(rate.settings().bitrate).toBe(4_200_000);
    tick(2, { queued: 10 });
    expect(rate.maxHeight).toBe(1440);
    expect(rate.settings().bitrate).toBe(4_200_000);
    tick(1, { queued: 10 });
    expect(rate.maxHeight).toBe(1080);
    tick(15);
    expect(rate.maxHeight).toBe(1080);
    tick(1);
    expect(rate.maxHeight).toBe(1440);
    tick(200);
    expect(rate.settings()).toMatchObject({ fps: 60, bitrate: 16000000 });
  });
  it.each(["smooth", "hd"] as const)(
    "locks %s resolution, respects bitrate bounds and avoids idle probes",
    (quality) => {
      const rate = new DesktopRateControl(quality, false);
      const tick = samples(rate);
      tick(100, { blocked: true });
      expect(rate.maxHeight).toBe(quality === "hd" ? 1440 : 720);
      expect(rate.settings()).toEqual({ fps: 20, bitrate: 800000, refineBitrate: 0 });
      tick(100, { frames: 1, bytes: 1000, painted: 1 });
      expect(rate.settings().bitrate).toBe(800000);
      tick(150);
      expect(rate.settings().bitrate).toBe(quality === "hd" ? 16000000 : 4500000);
      expect(rate.maxHeight).toBe(quality === "hd" ? 1440 : 720);
    },
  );

  it.each([
    [1920, 1080, [720, 720]],
    [1080, 1920, [720, 720]],
    [1600, 900, [720, 720]],
    [2560, 1080, [1080, 720]],
    [3840, 2160, [1080, 720]],
    [640, 480, [1440, 1440]],
  ] as const)(
    "skips duplicate outputs on %sx%s and restores one effective step at a time",
    (sourceWidth, sourceHeight, expected) => {
      const rate = new DesktopRateControl("auto", true, { sourceWidth, sourceHeight });
      expect(rate.settings().bitrate).toBe(6_000_000);
      const tick = samples(rate);
      for (const next of expected) {
        tick(4, { blocked: true, elapsed: 1000 });
        expect(rate.maxHeight).toBe(next);
      }
      tick(11, { elapsed: 1000 });
      expect(rate.maxHeight).toBe(expected[1]);
      tick(1, { elapsed: 1000 });
      expect(rate.maxHeight).toBe(expected[0] === 1080 ? 1080 : 1440);
      tick(12, { elapsed: 1000 });
      expect(rate.maxHeight).toBe(1440);
    },
  );
  it("keeps the automatic step across route upgrades and locks balanced", () => {
    const auto = new DesktopRateControl("auto", false, undefined, 720);
    expect(auto.maxHeight).toBe(720);
    expect(auto.settings().bitrate).toBe(10_000_000);
    for (const relay of [true, false]) {
      const rate = new DesktopRateControl("balanced", relay);
      expect(rate.settings().bitrate).toBe(relay ? 4_500_000 : 8_000_000);
      const tick = samples(rate);
      tick(80, { blocked: true });
      expect(rate.maxHeight).toBe(1080);
      expect(rate.settings()).toMatchObject({ bitrate: 800_000, fps: 20 });
      tick(200);
      expect(rate.maxHeight).toBe(1080);
      expect(rate.settings().bitrate).toBe(12_000_000);
    }
  });
});
