import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "./sidebar";
import { BrandHero } from "@/components/brand/brand-hero";
import { EmptyState } from "./empty-state";
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  useAppStore,
} from "@/stores/app-store";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@/components/proxy/proxy-switcher", () => ({
  ProxySwitcher: () => <div data-testid="proxy-switcher" />,
}));

vi.mock("@/components/session/session-list", () => ({
  CreateSessionButton: () => <button type="button">新建会话</button>,
  SessionList: () => <div data-testid="session-list" />,
}));

vi.mock("@/components/shell/settings-dialog", () => ({
  SettingsDialog: () => null,
}));

describe("Sidebar", () => {
  afterEach(() => {
    cleanup();
    localStorage.removeItem(STORAGE_KEYS.sidebarWidth);
    localStorage.removeItem(STORAGE_KEYS.sidebarCollapsed);
    delete document.documentElement.dataset.sidebarResizing;
    useAppStore.setState({ sidebarCollapsed: false, sidebarWidth: DEFAULT_SIDEBAR_WIDTH });
  });

  it("keeps the expanded sidebar below standalone app status bars", () => {
    useAppStore.setState({ sidebarCollapsed: false });

    const { container } = render(
      <TooltipProvider>
        <Sidebar />
      </TooltipProvider>,
    );

    expect(container.querySelector('[data-slot="sidebar-panel"]')?.className).toContain(
      "pt-[env(safe-area-inset-top)]",
    );
    expect(container.querySelector('[data-slot="sidebar-session-list"]')?.className).toContain(
      "min-h-0",
    );
    expect(container.querySelector('[data-slot="sidebar-new-session"]')?.className).toContain(
      "pb-[calc(var(--dev-safe-area-bottom,env(safe-area-inset-bottom))+0.5rem)]",
    );
    expect(container.querySelector('[data-slot="sidebar-new-session"]')?.className).toContain(
      "shrink-0",
    );
  });

  it("collapses the sidebar smoothly to zero width and reopens it from the welcome page at its saved width", () => {
    useAppStore.setState({ sidebarCollapsed: false, sidebarWidth: 355 });
    const { container } = render(
      <TooltipProvider>
        <Sidebar />
        <BrandHero subtitle={null} />
      </TooltipProvider>,
    );
    const sidebar = screen.getByRole("navigation", { name: "侧边栏" });
    expect(sidebar).toHaveAttribute("data-collapsed", "false");
    expect(sidebar).not.toHaveAttribute("aria-hidden");
    expect(sidebar).not.toHaveAttribute("inert");
    const collapse = screen.getByRole("button", { name: "收起侧边栏" });
    expect(collapse.querySelector("g")).toHaveAttribute("transform", "rotate(180 10 10)");
    fireEvent.click(collapse);
    expect(container.querySelector('[data-slot="sidebar-rail"]')).toBeNull();
    expect(sidebar).toHaveAttribute("data-collapsed", "true");
    expect(sidebar).toHaveAttribute("aria-hidden", "true");
    expect(sidebar).toHaveAttribute("inert");
    expect(screen.queryByRole("navigation", { name: "侧边栏" })).toBeNull();
    expect(screen.queryByRole("button", { name: "设置" })).toBeNull();
    expect(screen.queryByRole("button", { name: "新建会话" })).toBeNull();
    const expand = screen.getByRole("button", { name: "展开侧边栏" });
    expect(expand).toHaveClass("hidden", "md:inline-flex", "absolute");
    expect(expand.querySelector("g")).not.toHaveAttribute("transform");
    expect(expand.querySelector("path")).toHaveAttribute("stroke-opacity", "0.45");
    expect(localStorage.getItem(STORAGE_KEYS.sidebarCollapsed)).toBe("1");
    fireEvent.click(expand);
    expect(screen.queryByRole("button", { name: "展开侧边栏" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "侧边栏" })).toHaveAttribute(
      "data-collapsed",
      "false",
    );
    expect(sidebar).not.toHaveAttribute("aria-hidden");
    expect(sidebar).not.toHaveAttribute("inert");
    expect(sidebar.style.getPropertyValue("--dev-sidebar-width")).toBe("355px");
    expect(localStorage.getItem(STORAGE_KEYS.sidebarCollapsed)).toBe("0");
  });

  it.each(["client-token-invalid", "client-token-missing", "no-session"] as const)(
    "keeps settings within reach in the %s fallback",
    (variant) => {
      useAppStore.setState({ sidebarCollapsed: true });
      render(
        <TooltipProvider>
          <Sidebar />
          <EmptyState variant={variant} />
        </TooltipProvider>,
      );
      expect(screen.queryByRole("button", { name: "设置" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "展开侧边栏" }));
      expect(screen.getByRole("button", { name: "设置" })).toBeInTheDocument();
    },
  );

  it("blurs the PTY helper textarea before sidebar interactions", () => {
    useAppStore.setState({ sidebarCollapsed: false });
    const textarea = document.createElement("textarea");
    textarea.className = "xterm-helper-textarea";
    document.body.appendChild(textarea);
    textarea.focus();

    render(
      <TooltipProvider>
        <Sidebar />
      </TooltipProvider>,
    );

    fireEvent.pointerDown(screen.getByLabelText("侧边栏"));

    expect(document.activeElement).not.toBe(textarea);
    textarea.remove();
  });

  it("resizes the expanded sidebar by dragging the edge handle, persists width, and resets on double click", () => {
    const dispatchPointer = (
      target: Element | Window,
      type: string,
      clientX: number,
      pointerId = 1,
    ) => {
      const event = new MouseEvent(type, {
        button: 0,
        clientX,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "pointerId", { value: pointerId });
      Object.defineProperty(event, "isPrimary", { value: true });
      fireEvent(target, event);
    };

    useAppStore.setState({ sidebarCollapsed: false, sidebarWidth: DEFAULT_SIDEBAR_WIDTH });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });

    const { container } = render(
      <TooltipProvider>
        <Sidebar />
      </TooltipProvider>,
    );

    const sidebar = screen.getByLabelText("侧边栏");
    const handle = container.querySelector<HTMLElement>('[data-slot="sidebar-resize-handle"]')!;
    expect(handle).toBeTruthy();
    expect(sidebar.style.getPropertyValue("--dev-sidebar-width")).toBe(
      `${DEFAULT_SIDEBAR_WIDTH}px`,
    );

    dispatchPointer(handle, "pointerdown", 280, 1);
    expect(document.documentElement.dataset.sidebarResizing).toBe("true");
    dispatchPointer(window, "pointerup", 360, 1);

    expect(document.documentElement.dataset.sidebarResizing).toBeUndefined();
    expect(useAppStore.getState().sidebarWidth).toBe(360);
    expect(localStorage.getItem(STORAGE_KEYS.sidebarWidth)).toBe("360");
    expect(sidebar.style.getPropertyValue("--dev-sidebar-width")).toBe("360px");

    dispatchPointer(handle, "pointerdown", 360, 2);
    dispatchPointer(window, "pointerup", 50, 2);
    expect(useAppStore.getState().sidebarWidth).toBe(MIN_SIDEBAR_WIDTH);

    dispatchPointer(handle, "pointerdown", 232, 3);
    dispatchPointer(window, "pointerup", 900, 3);
    expect(useAppStore.getState().sidebarWidth).toBe(MAX_SIDEBAR_WIDTH);

    fireEvent.doubleClick(handle);
    expect(useAppStore.getState().sidebarWidth).toBe(DEFAULT_SIDEBAR_WIDTH);
    expect(localStorage.getItem(STORAGE_KEYS.sidebarWidth)).toBe(String(DEFAULT_SIDEBAR_WIDTH));
  });

  it("supports keyboard resizing on the sidebar separator handle", () => {
    useAppStore.setState({ sidebarCollapsed: false, sidebarWidth: DEFAULT_SIDEBAR_WIDTH });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });

    render(
      <TooltipProvider>
        <Sidebar />
      </TooltipProvider>,
    );

    const handle = screen.getByRole("separator", { name: "调整侧边栏宽度" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(useAppStore.getState().sidebarWidth).toBe(DEFAULT_SIDEBAR_WIDTH + 16);

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(useAppStore.getState().sidebarWidth).toBe(DEFAULT_SIDEBAR_WIDTH);

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    fireEvent.keyDown(handle, { key: "Home" });
    expect(useAppStore.getState().sidebarWidth).toBe(DEFAULT_SIDEBAR_WIDTH);
  });

  it("reports and steps from the viewport-clamped effective width on narrow desktop viewports", () => {
    useAppStore.setState({ sidebarCollapsed: false, sidebarWidth: MAX_SIDEBAR_WIDTH });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });

    render(
      <TooltipProvider>
        <Sidebar />
      </TooltipProvider>,
    );

    const handle = screen.getByRole("separator", { name: "调整侧边栏宽度" });
    expect(handle).toHaveAttribute("aria-valuemax", "400");
    expect(handle).toHaveAttribute("aria-valuenow", "400");

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(useAppStore.getState().sidebarWidth).toBe(384);
    expect(handle).toHaveAttribute("aria-valuenow", "384");
  });
});
