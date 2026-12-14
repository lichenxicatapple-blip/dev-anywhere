import { describe, expect, it, vi } from "vitest";
import { createPcmFramer } from "./pcm-capture";

describe("20 ms PCM16 framer", () => {
  it.each([16000, 44100, 48000])(
    "converts a second at %i Hz into 50 complete frames across 128-sample boundaries",
    (rate) => {
      const emit = vi.fn();
      const push = createPcmFramer(rate, emit);
      const input = new Float32Array(rate).fill(0.5);
      for (let i = 0; i < rate; i += 128) push(input.subarray(i, i + 128));
      expect(emit).toHaveBeenCalledTimes(50);
      for (const [frame] of emit.mock.calls) {
        expect(frame.pcm).toHaveLength(640);
        expect(frame.activityLevel).toBeCloseTo(0.5);
        expect(Array.from(frame.pcm.slice(0, 2))).toEqual([255, 63]);
      }
    },
  );

  it("clamps and writes signed, little-endian samples and measures RMS", () => {
    const emit = vi.fn();
    const push = createPcmFramer(16000, emit);
    push(new Float32Array([-2, 2]));
    push(new Float32Array(317));
    expect(emit).not.toHaveBeenCalled();
    push(new Float32Array(1));
    const frame = emit.mock.calls[0][0];
    expect(Array.from(frame.pcm.slice(0, 6))).toEqual([0, 128, 255, 127, 0, 0]);
    expect(frame.activityLevel).toBeCloseTo(Math.sqrt(2 / 320));
  });
});
