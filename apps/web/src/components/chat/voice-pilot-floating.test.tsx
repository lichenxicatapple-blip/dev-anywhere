import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import { VoicePilotFloating } from "./voice-pilot-floating";

const key = STORAGE_KEYS.voicePilotPosition;
const onExpand = vi.fn();
let viewport: EventTarget & {
  width: number;
  height: number;
  offsetLeft: number;
  offsetTop: number;
};
function mount() {
  return render(<VoicePilotFloating sessionId="abc" onExpand={onExpand} />);
}
function positions() {
  const element = document.querySelector<HTMLElement>('[data-slot="voice-pilot-floating"]')!;
  const handle = element.querySelector<HTMLElement>('[data-slot="voice-pilot-expand"]')!;
  const location = () =>
    Array.from(element.style.transform.matchAll(/(-?[\d.]+)px/g), (m) => Number(m[1]));
  return { element, handle, location };
}
function pointer(node: HTMLElement, type: string, x: number, y: number, time: number, id = 1) {
  const event = new MouseEvent("pointer" + type, {
    bubbles: true,
    button: 0,
    clientX: x,
    clientY: y,
  });
  Object.defineProperties(event, { pointerId: { value: id }, timeStamp: { value: time } });
  fireEvent(node, event);
}

beforeEach(() => {
  onExpand.mockClear();
  useVoicePilotStore
    .getState()
    .patch("abc", { enabled: true, phase: "listening", viewMode: "minimized" });
  viewport = Object.assign(new EventTarget(), {
    width: 800,
    height: 800,
    offsetLeft: 0,
    offsetTop: 0,
  });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const [x, y] = Array.from(this.style.transform.matchAll(/(-?[\d.]+)px/g), (m) => Number(m[1]));
    return new DOMRect(x ?? 0, y ?? 0, 260, 62);
  });
});
afterEach(() => {
  cleanup();
  useVoicePilotStore.getState().resetAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem(key);
});

describe("floating voice position", () => {
  it("keeps a five-pixel tap, rejects other pointers and leaves all action buttons out of the drag", () => {
    mount();
    const { element, handle, location } = positions();
    const initial = location();
    pointer(handle, "down", 600, 600, 1);
    pointer(handle, "move", 12, 88, 10, 2);
    pointer(handle, "move", 603, 604, 50);
    expect(location()).toEqual(initial);
    pointer(handle, "up", 603, 604, 100);
    fireEvent.click(handle);
    expect(onExpand).toHaveBeenCalledOnce();
    for (const key of ["primary-toggle", "stop"]) {
      const control = element.querySelector<HTMLElement>('[data-slot="voice-pilot-' + key + '"]')!;
      pointer(control, "down", 600, 500, 200);
      pointer(control, "move", 150, 170, 300);
      pointer(control, "up", 150, 170, 350);
    }
    expect(localStorage.getItem(key)).toBeNull();
    expect(location()).toEqual(initial);
  });

  it("tracks by direct transforms, rubber-bands at the safe edges, then snaps and persists the ratio", () => {
    localStorage.setItem(key, JSON.stringify({ side: "right", ratio: 0 }));
    const view = mount();
    const { element, handle, location } = positions();
    expect(location()).toEqual([528, 60]);
    const listener = vi.fn();
    const unbind = useVoicePilotStore.subscribe(listener);
    pointer(handle, "down", 570, 100, 1);
    pointer(handle, "move", 576, 100, 40);
    expect(location()[0]).toBeCloseTo(529.2);
    pointer(handle, "move", 320, 180, 340);
    expect(element.style.transition).toBe("none");
    expect(location()).toEqual([278, 140]);
    pointer(handle, "move", 4, 50, 690);
    expect(location()).toEqual([2, 50]);
    pointer(handle, "move", 120, 395, 1100);
    pointer(handle, "up", 120, 395, 1200);
    expect(listener).not.toHaveBeenCalled();
    unbind();
    expect(element.style.transition).toContain("240ms");
    expect(location()).toEqual([12, 355]);
    fireEvent.click(handle);
    expect(onExpand).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ side: "left", ratio: 0.5 });
    view.unmount();
    mount();
    const again = positions();
    expect(again.location()).toEqual([12, 355]);
    Object.assign(viewport, { height: 480, width: 390, offsetLeft: 10, offsetTop: 40 });
    viewport.dispatchEvent(new Event("resize"));
    expect(again.location()).toEqual([22, 235]);
    again.element.style.setProperty("--voice-safe-bottom", "30px");
    viewport.dispatchEvent(new Event("scroll"));
    expect(again.location()).toEqual([22, 220]);
  });

  it("uses fast flick direction and can catch an in-flight animation or cancel it", () => {
    mount();
    const { element, handle, location } = positions();
    pointer(handle, "down", 600, 550, 10);
    pointer(handle, "move", 566, 550, 50);
    pointer(handle, "up", 566, 550, 55);
    expect(location()[0]).toBe(12);
    element.style.transform = "translate3d(260px, 241px, 0)";
    pointer(handle, "down", 298, 270, 75);
    expect(element.style.transition).toBe("none");
    pointer(handle, "move", 320, 270, 86);
    expect(location()).toEqual([282, 241]);
    pointer(handle, "cancel", 320, 270, 92);
    expect(location()[0]).toBe(12);
    expect(JSON.parse(localStorage.getItem(key)!).side).toBe("left");
    pointer(handle, "down", 36, 520, 100);
    pointer(handle, "move", 76, 520, 140);
    pointer(handle, "up", 76, 520, 145);
    expect(location()[0]).toBe(528);
  });

  it("honors reduced motion, clamps after rotation, and handles invalid saved data", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    localStorage.setItem(key, "{broken");
    mount();
    const { element, handle, location } = positions();
    pointer(handle, "down", 601, 530, 0);
    pointer(handle, "move", 600, 1100, 500);
    expect(location()[1]).toBeGreaterThan(650);
    pointer(handle, "up", 600, 1100, 690);
    expect(location()).toEqual([528, 650]);
    expect(element.style.transition).toBe("none");
    Object.assign(viewport, { width: 320, height: 390 });
    fireEvent(window, new Event("orientationchange"));
    expect(location()).toEqual([48, 240]);
  });
});
