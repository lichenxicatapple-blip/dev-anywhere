import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceKeywords } from "./use-voice-keywords";
import { useVoicePilotStore } from "./voice-pilot-store";

class TestWorker {
  static instances: TestWorker[] = [];
  postMessage = vi.fn();
  terminate = vi.fn();
  onmessage?: (e: { data: { type: string } }) => void;
  constructor() {
    TestWorker.instances.push(this);
  }
  fail() {
    this.onmessage?.({ data: { type: "failed" } });
  }
}

const options = {
  sessionId: "s1",
  enabled: true,
  phase: "standby",
  listeningForDecision: false,
  onKeyword: vi.fn(),
} as const;

describe("voice wake model loading", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Worker", TestWorker);
    TestWorker.instances = [];
    useVoicePilotStore.getState().enable("s1");
    useVoicePilotStore.getState().setPhase("s1", "standby");
  });
  afterEach(() => {
    cleanup();
    useVoicePilotStore.getState().resetAll();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("limits retries and stays in standby on persistent failure", () => {
    renderHook(() => useVoiceKeywords(options));
    for (const delay of [1000, 2000]) {
      const before = TestWorker.instances.length;
      act(() => TestWorker.instances.at(-1)!.fail());
      expect(useVoicePilotStore.getState().bySessionId.s1?.wakeStatus).toBe("loading");
      act(() => {
        vi.advanceTimersByTime(delay);
      });
      expect(TestWorker.instances).toHaveLength(before + 1);
    }
    act(() => TestWorker.instances.at(-1)!.fail());
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(TestWorker.instances).toHaveLength(3);
    expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
      phase: "standby",
      wakeStatus: "unavailable",
    });
  });

  it("cancels a scheduled retry when leaving the page", () => {
    const view = renderHook(() => useVoiceKeywords(options));
    act(() => {
      vi.advanceTimersByTime(45000);
    });
    expect(TestWorker.instances[0]?.terminate).toHaveBeenCalled();
    view.unmount();
    vi.advanceTimersByTime(5000);
    expect(TestWorker.instances).toHaveLength(1);
  });
});
