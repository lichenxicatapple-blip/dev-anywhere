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
  it("starts at 1080p on Relay, tolerates ordinary RTT and reduces only on sustained backlog", () => {
    const rate = new DesktopRateControl("auto", true);
    const tick = samples(rate);
    expect(rate.hd).toBe(true);
    expect(rate.settings().bitrate).toBe(2200000);
    tick(1, { inFlight: 30000, rttMs: 115 });
    tick(1, { blocked: true, elapsed: 1000 });
    expect(rate.settings().bitrate).toBe(2200000);
    tick(1, { inFlight: 190000 });
    expect(rate.settings().bitrate).toBe(1540000);
    tick(2, { queued: 10 });
    expect(rate.hd).toBe(true);
    expect(rate.settings().bitrate).toBe(1540000);
    tick(1, { queued: 10 });
    expect(rate.hd).toBe(false);
    tick(15);
    expect(rate.hd).toBe(false);
    tick(1);
    expect(rate.hd).toBe(true);
    tick(200);
    expect(rate.settings()).toMatchObject({ fps: 60, bitrate: 12000000 });
  });
  it.each(["smooth", "hd"] as const)(
    "locks %s resolution, respects bitrate bounds and avoids idle probes",
    (quality) => {
      const rate = new DesktopRateControl(quality, false);
      const tick = samples(rate);
      tick(100, { blocked: true });
      expect(rate.hd).toBe(quality === "hd");
      expect(rate.settings()).toEqual({ fps: 20, bitrate: 800000, refineBitrate: 0 });
      tick(100, { frames: 1, bytes: 1000, painted: 1 });
      expect(rate.settings().bitrate).toBe(800000);
      tick(150);
      expect(rate.settings().bitrate).toBe(quality === "hd" ? 16000000 : 4500000);
      expect(rate.hd).toBe(quality === "hd");
    },
  );
});
