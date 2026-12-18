import { StrictMode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollapsibleSection } from "./collapsible-section";

describe("CollapsibleSection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("mounts closed without rendering children, then expands and settles back to auto height", () => {
    const { container, rerender } = render(
      <CollapsibleSection open={false}>
        <div>折叠内容</div>
      </CollapsibleSection>,
    );
    expect(screen.queryByText("折叠内容")).toBeNull();

    const scrollHeightSpy = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockReturnValue(96);

    rerender(
      <CollapsibleSection open>
        <div>折叠内容</div>
      </CollapsibleSection>,
    );

    const wrapper = container.querySelector<HTMLElement>('[data-slot="collapsible-section"]')!;
    expect(wrapper.style.height).toBe("96px");
    expect(wrapper.style.opacity).toBe("1");
    expect(wrapper.style.overflow).toBe("hidden");

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(wrapper.style.height).toBe("");
    expect(wrapper.style.overflow).toBe("");
    expect(screen.getByText("折叠内容")).toBeTruthy();
    scrollHeightSpy.mockRestore();
  });

  it("animates height and opacity when collapsing and unmounts after the transition settles", () => {
    const { container, rerender } = render(
      <CollapsibleSection open>
        <div>内容</div>
      </CollapsibleSection>,
    );
    const wrapper = container.querySelector<HTMLElement>('[data-slot="collapsible-section"]')!;
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 120));

    rerender(
      <CollapsibleSection open={false}>
        <div>内容</div>
      </CollapsibleSection>,
    );

    expect(wrapper.style.height).toBe("0px");
    expect(wrapper.style.opacity).toBe("0");
    expect(wrapper.style.transition).toContain("cubic-bezier(0.23, 1, 0.32, 1)");
    expect(wrapper).toHaveAttribute("inert");

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(screen.queryByText("内容")).toBeNull();
  });

  it("keeps height and opacity locked at 0 on transitionend until React unmounts to prevent a 1-frame flash", () => {
    const { container, rerender } = render(
      <CollapsibleSection open>
        <div>内容</div>
      </CollapsibleSection>,
    );
    const wrapper = container.querySelector<HTMLElement>('[data-slot="collapsible-section"]')!;
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 120));

    rerender(
      <CollapsibleSection open={false}>
        <div>内容</div>
      </CollapsibleSection>,
    );

    let styleAtTransitionEnd: { height: string; opacity: string; overflow: string } | null = null;
    wrapper.addEventListener("transitionend", () => {
      styleAtTransitionEnd = {
        height: wrapper.style.height,
        opacity: wrapper.style.opacity,
        overflow: wrapper.style.overflow,
      };
    });

    act(() => {
      const event = new Event("transitionend", { bubbles: true });
      Object.defineProperty(event, "propertyName", { value: "height" });
      wrapper.dispatchEvent(event);
    });

    expect(styleAtTransitionEnd).toEqual({
      height: "0px",
      opacity: "0",
      overflow: "hidden",
    });
    expect(screen.queryByText("内容")).toBeNull();
  });

  it("reverses cleanly without unmounting when reopened mid-collapse", () => {
    const { container, rerender } = render(
      <CollapsibleSection open>
        <div>内容</div>
      </CollapsibleSection>,
    );
    const wrapper = container.querySelector<HTMLElement>('[data-slot="collapsible-section"]')!;
    Object.defineProperty(wrapper, "scrollHeight", { configurable: true, value: 120 });
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 64));

    rerender(
      <CollapsibleSection open={false}>
        <div>内容</div>
      </CollapsibleSection>,
    );
    expect(wrapper.style.height).toBe("0px");

    act(() => {
      vi.advanceTimersByTime(80);
    });
    rerender(
      <CollapsibleSection open>
        <div>内容</div>
      </CollapsibleSection>,
    );

    expect(wrapper.style.height).toBe("120px");
    expect(wrapper.style.opacity).toBe("1");
    expect(wrapper).not.toHaveAttribute("inert");

    act(() => {
      vi.advanceTimersByTime(260);
    });
    expect(screen.getByText("内容")).toBeTruthy();
    expect(wrapper.style.height).toBe("");
    expect(wrapper.style.overflow).toBe("");
  });

  it("skips motion immediately when prefers-reduced-motion is enabled", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockReturnValue({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    );

    const { container, rerender } = render(
      <CollapsibleSection open>
        <div>内容</div>
      </CollapsibleSection>,
    );
    const wrapper = container.querySelector<HTMLElement>('[data-slot="collapsible-section"]')!;
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 120));

    rerender(
      <CollapsibleSection open={false}>
        <div>内容</div>
      </CollapsibleSection>,
    );
    expect(screen.queryByText("内容")).toBeNull();
  });

  it("does not trigger an expand transition on initial mount in StrictMode", () => {
    const scrollHeightSpy = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockReturnValue(120);
    const { container } = render(
      <StrictMode>
        <CollapsibleSection open>
          <div>初始展开内容</div>
        </CollapsibleSection>
      </StrictMode>,
    );
    const wrapper = container.querySelector<HTMLElement>('[data-slot="collapsible-section"]')!;
    expect(wrapper.style.height).toBe("");
    expect(wrapper.style.overflow).toBe("");
    expect(screen.getByText("初始展开内容")).toBeTruthy();
    scrollHeightSpy.mockRestore();
  });

  it("tracks live inner height growth during expansion and unmounts cleanly on immediate 0px reverse close", () => {
    let observerCallback: (() => void) | null = null;
    let contentHeight = 80;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          observerCallback = cb;
        }
        observe() {}
        disconnect() {
          observerCallback = null;
        }
      },
    );
    const { container, rerender } = render(
      <CollapsibleSection open={false}>
        <div>动态内容</div>
      </CollapsibleSection>,
    );

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.slot === "collapsible-section") return new DOMRect(0, 0, 240, 0);
        return new DOMRect(0, 0, 240, contentHeight);
      });

    rerender(
      <CollapsibleSection open>
        <div>动态内容</div>
      </CollapsibleSection>,
    );
    const wrapper = container.querySelector<HTMLElement>('[data-slot="collapsible-section"]')!;
    expect(wrapper.style.height).toBe("80px");

    contentHeight = 160;
    act(() => {
      observerCallback?.();
    });
    expect(wrapper.style.height).toBe("160px");

    // Reversing close while current visual height is still 0px should immediately unmount
    // instead of jumping to full scrollHeight.
    rerender(
      <CollapsibleSection open={false}>
        <div>动态内容</div>
      </CollapsibleSection>,
    );
    expect(screen.queryByText("动态内容")).toBeNull();
    rectSpy.mockRestore();
    vi.unstubAllGlobals();
  });
});
