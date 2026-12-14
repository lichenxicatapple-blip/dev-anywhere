import { Profiler } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import { VoiceWaveform } from "./voice-pilot-display";

const store = useVoicePilotStore.getState;
const id = "wave";
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
const sample = (level: number) =>
  store().meter(id, level, Array(8).fill({ min: -level, max: level }));

describe("VoiceWaveform", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    store().patch(id, { enabled: true, phase: "speaking" });
  });
  afterEach(() => {
    cleanup();
    store().resetAll();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("smooths playback peaks with scaleY alone, without notifying Zustand or rendering per sample", () => {
    const commits = vi.fn();
    const { container } = render(
      <Profiler id="wave" onRender={commits}>
        <VoiceWaveform sessionId={id} compact />
      </Profiler>,
    );
    const lines = Array.from(container.querySelectorAll("line"));
    expect(lines).toHaveLength(8);
    const geometry = () => lines.map((line) => [line.getAttribute("y1"), line.getAttribute("y2")]);
    const initial = geometry();
    const changes = new MutationObserver(() => {});
    changes.observe(container, { attributes: true, subtree: true });
    const notify = vi.fn();
    const unsubscribe = useVoicePilotStore.subscribe(notify);
    commits.mockClear();
    const scale = () => Number(lines[3].style.transform.slice(7, -1));
    advance(320);
    const quiet = scale();
    act(() => sample(1));
    expect(scale()).toBe(quiet);
    advance(16);
    const attack = scale();
    expect(attack).toBeGreaterThan(quiet);
    expect(attack - quiet).toBeLessThan(0.25);
    advance(96);
    const loud = scale();
    expect(loud).toBeGreaterThan(attack);
    act(() => sample(0));
    advance(16);
    expect(scale()).toBeLessThan(loud);
    expect(loud - scale()).toBeLessThan(0.12);
    for (let i = 0; i < 60; i++) {
      act(() => sample(i % 2));
      advance(16);
    }
    expect(geometry()).toEqual(initial);
    const records = changes.takeRecords();
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((record) => record.attributeName === "style")).toBe(true);
    for (const line of lines) {
      expect(line.style.length).toBe(1);
      expect(line.style.transform).toMatch(/^scaleY\(0\.\d+\)$/);
    }
    expect(commits).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    unsubscribe();
    changes.disconnect();
  });

  it("runs one frame loop only while the active view can move", () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", () => media);
    const request = vi.spyOn(window, "requestAnimationFrame");
    const view = render(<VoiceWaveform sessionId={id} active={false} />);
    const idle = () => {
      request.mockClear();
      advance(100);
      expect(request).not.toHaveBeenCalled();
    };
    idle();
    view.rerender(<VoiceWaveform sessionId={id} />);
    request.mockClear();
    advance(16);
    expect(request).toHaveBeenCalledOnce();
    media.matches = true;
    media.dispatchEvent(new Event("change"));
    idle();
    media.matches = false;
    media.dispatchEvent(new Event("change"));
    advance(32);
    expect(request).toHaveBeenCalled();
    for (const phase of ["paused", "error"] as const) {
      act(() => store().patch(id, { phase }));
      idle();
      expect(view.container.querySelector("line")?.style.transform).toBe("scaleY(0.18)");
      act(() => store().patch(id, { phase: "listening" }));
      advance(32);
      expect(request).toHaveBeenCalled();
    }
    view.unmount();
    idle();
  });
});
