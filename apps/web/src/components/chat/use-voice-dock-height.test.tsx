import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useVoiceDockHeight } from "./use-voice-dock-height";

function Dock() {
  const { vessel, content } = useVoiceDockHeight();
  return (
    <main data-voice-dock-host="">
      <section ref={vessel}>
        <div ref={content} />
      </section>
    </main>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([false, true])(
  "reserves only the target height while resizing both axes (reduced=%s)",
  (matches) => {
    vi.useFakeTimers();
    let measure!: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          measure = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({
      matches,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const w = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(454);
    const h = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(194);
    const view = render(<Dock />);
    const host = view.container.querySelector("main")!;
    const shell = host.querySelector("section")!;
    const clearance = () => host.style.getPropertyValue("--dev-voice-dock-height");
    expect(clearance()).toBe("196px");
    const reserve = vi.spyOn(host.style, "setProperty");
    w.mockReturnValue(298);
    h.mockReturnValue(58);
    measure();
    expect(clearance()).toBe("60px");
    if (!matches) {
      vi.advanceTimersByTime(64);
      expect(parseFloat(shell.style.width)).toBeLessThan(456);
      expect(parseFloat(shell.style.width)).toBeGreaterThan(300);
      expect(parseFloat(shell.style.height)).toBeGreaterThan(60);
      expect(parseFloat(shell.style.height)).toBeLessThan(196);
      expect(reserve).toHaveBeenCalledOnce();
      w.mockReturnValue(454);
      h.mockReturnValue(194);
      measure();
      vi.advanceTimersByTime(64);
      w.mockReturnValue(298);
      h.mockReturnValue(58);
      measure();
      vi.advanceTimersByTime(800);
    }
    expect(shell.style.width).toBe("300px");
    expect(shell.style.height).toBe("60px");
    reserve.mockClear();
    w.mockReturnValue(294);
    measure();
    vi.advanceTimersByTime(800);
    expect(shell.style.width).toBe("296px");
    expect(reserve).not.toHaveBeenCalled();
    view.unmount();
    expect(clearance()).toBe("");
  },
);
