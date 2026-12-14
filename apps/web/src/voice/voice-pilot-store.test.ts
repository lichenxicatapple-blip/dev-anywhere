import { beforeEach, describe, expect, it } from "vitest";
import { useVoicePilotStore, DEFAULT_VOICE_PILOT_STATE } from "./voice-pilot-store";
import { VOICE_WAVEFORM_BIN_CAPACITY } from "./pcm-waveform";

const store = useVoicePilotStore.getState;
describe("voice state", () => {
  beforeEach(() => store().resetAll());
  it("allows only one active session and rejects stale writes after closing it", () => {
    expect(store().configured).toBeNull();
    store().setConfigured(true);
    store().patch("one", { enabled: true, phase: "connecting" });
    store().patch("two", { enabled: true, viewMode: "minimized" });
    expect(store().bySessionId.one).toEqual({
      ...DEFAULT_VOICE_PILOT_STATE,
      enabled: true,
      phase: "connecting",
    });
    expect(store().activeSessionId).toBe("one");
    expect(store().bySessionId.two).toBeUndefined();
    store().clear("one");
    expect(store().activeSessionId).toBeNull();
    store().patch("one", { phase: "listening" });
    store().patch("two", { enabled: true, viewMode: "minimized" });
    expect(store().activeSessionId).toBe("two");
    expect(store().bySessionId.one).toBeUndefined();
    expect(store().bySessionId.two.viewMode).toBe("minimized");
    expect(store().configured).toBe(true);
  });
  it("bounds waveform history, clamps levels and ignores late frames", () => {
    const bins = Array.from({ length: 80 }, (_, n) => ({ min: -n / 80, max: n / 80 }));
    store().patch("one", { enabled: true, phase: "listening" });
    store().meter("one", 2, bins);
    expect(store().bySessionId.one.waveform).toEqual(bins.slice(-VOICE_WAVEFORM_BIN_CAPACITY));
    expect(store().bySessionId.one.activityLevel).toBe(1);
    store().patch("one", { phase: "paused", waveform: [], activityLevel: 0 });
    store().meter("one", 1, bins);
    expect(store().bySessionId.one.waveform).toEqual([]);
    expect(store().activeSessionId).toBe("one");
    expect(store().bySessionId.two).toBeUndefined();
    store().clear("one");
    expect(store().activeSessionId).toBeNull();
    store().patch("one", { phase: "listening" });
    store().patch("two", { enabled: true, viewMode: "minimized" });
    expect(store().activeSessionId).toBe("two");
    store().meter("one", 1, bins);
    expect(store().bySessionId.one).toBeUndefined();
  });

  it("keeps the newest samples across packet boundaries without publishing audio as state changes", () => {
    const capacity = VOICE_WAVEFORM_BIN_CAPACITY;
    const bins = Array.from({ length: capacity + 5 }, (_, n) => ({ min: 0, max: n / 100 }));
    store().patch("one", { enabled: true, phase: "speaking" });
    const before = store().bySessionId.one;
    for (let i = 0; i < bins.length; i += 3) {
      store().meter("one", 0.4, bins.slice(i, i + 3));
    }
    expect(store().bySessionId.one).toBe(before);
    expect(before.waveform).toEqual(bins.slice(-capacity));
    store().setCompact("one", true);
    store().meter("one", 0.7, [bins[0]]);
    expect(store().bySessionId.one.waveform).toEqual([...bins.slice(1 - capacity), bins[0]]);
    expect(before.waveform).toEqual(bins.slice(-capacity));
    expect(before.activityLevel).toBe(0.4);
    store().clear("one");
    store().patch("two", { enabled: true, phase: "listening" });
    expect(store().bySessionId.two.waveform).toEqual([]);
    expect(store().bySessionId.two.activityLevel).toBe(0);
  });
});
