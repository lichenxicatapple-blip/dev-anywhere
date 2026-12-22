import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { it, describe, expect, beforeEach, afterEach, vi } from "vitest";
import type {
  RemoteDesktopAction,
  RemoteDesktopResult,
  RemoteDesktopEvent,
  RemoteDesktopUnicodeInput,
} from "@dev-anywhere/shared";
import type { InboundMessage } from "@/services/relay-client";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { useAppStore } from "@/stores/app-store";
import { useRemoteDesktopStore } from "@/stores/remote-desktop-store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { toast } from "@/components/toast";
import { RemoteDesktopBinding } from "@/components/remote-desktop/remote-desktop-binding";
import { RemoteDesktopSection } from "@/components/remote-desktop/remote-desktop-row";
import { RemoteDesktopPage } from "./remote-desktop";

const { commands, request, handlers, flags, paint, reconnecting, stop, warn } = vi.hoisted(() => ({
  commands: [] as RemoteDesktopAction[],
  handlers: new Set<(message: InboundMessage) => void>(),
  request: vi.fn<(action: RemoteDesktopAction) => Promise<RemoteDesktopResult>>(),
  flags: {
    unicodeInput: "ready" as RemoteDesktopUnicodeInput,
    v2: false,
    mobile: false,
    landscape: false,
    utf8: true,
    resumable: false,
  },
  paint: vi.fn<(source?: "p2p" | "relay", width?: number, height?: number) => void>(),
  reconnecting: vi.fn<() => void>(),
  stop: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    requestDesktop: (_scope: unknown, action: RemoteDesktopAction) => {
      commands.push(structuredClone(action));
      return request(action);
    },
    onMessage: (handler: (m: InboundMessage) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  },
}));
vi.mock("@/components/toast", () => ({ toast: { error: warn, success: vi.fn(), info: vi.fn() } }));
vi.mock("@/services/remote-desktop-stream", () => ({
  RemoteDesktopStream: class {
    constructor(options: {
      paint: (path: string, w: number, h: number) => void;
      reconnecting: () => void;
    }) {
      paint.mockImplementation((source = "p2p", width = 1280, height = 800) =>
        options.paint(source, width, height),
      );
      reconnecting.mockImplementation(options.reconnecting);
    }
    start() {}
    close() {
      stop();
    }
  },
}));
vi.mock("@/hooks/use-media-query", () => ({
  useMediaQuery: (query: string) =>
    query.includes("orientation: landscape")
      ? flags.landscape
      : !flags.mobile && query === "(min-width: 768px)",
}));
const scope = { proxyId: "mac", bindingId: "bound" };
const grant = {
  kind: "authorized",
  leaseId: "one",
  grantEpoch: 1,
  controller: true,
  utf8: true,
  resumable: false,
} as const;
function page(sidebar = false) {
  return render(
    <MemoryRouter initialEntries={["/remote-desktop?state=p2p"]}>
      <TooltipProvider>
        <RemoteDesktopBinding scope={scope}>
          {sidebar ? <RemoteDesktopSection /> : null}
          <RemoteDesktopPage />
        </RemoteDesktopBinding>
      </TooltipProvider>
    </MemoryRouter>,
  );
}
const slot = (name: string) =>
  document.querySelector<HTMLElement>(`[data-slot="remote-desktop-${name}"]`)!;
const preference = STORAGE_KEYS.desktopClipboardSync(scope.proxyId);
function emit(event: RemoteDesktopEvent) {
  act(() =>
    handlers.forEach((handler) =>
      handler({ type: "remote_desktop_event", scope, leaseId: "one", event }),
    ),
  );
}
const syncs = () => commands.filter((a) => a.kind === "clipboard_sync");
const inputs = () => commands.flatMap((action) => (action.kind === "input" ? [action.input] : []));
async function waitForPicture() {
  const password = await screen.findByPlaceholderText<HTMLInputElement>("输入登录密码");
  await waitFor(() => expect(password.disabled).toBe(false));
  expect(screen.getByPlaceholderText<HTMLInputElement>("macOS 账户名").value).toBe("testuser");
  expect(slot("canvas")).toBeNull();
  fireEvent.change(password, { target: { value: "sample-secret" } });
  fireEvent.click(slot("auth-submit"));
  expect(password.value).toBe("");
  await waitFor(() => expect(slot("canvas")).toBeTruthy());
  expect(slot("page").dataset.status).toBe("reconnecting");
  expect(JSON.stringify(useRemoteDesktopStore.getState())).not.toContain("sample-secret");
}
async function submitLogin() {
  await waitForPicture();
  act(() => paint());
  expect(slot("page").dataset.status).toBe("streaming");
}
async function login() {
  page();
  await submitLogin();
}
function visibilityChange(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => document.dispatchEvent(new Event("visibilitychange")));
}
function paste(target: HTMLElement, text: string) {
  fireEvent.paste(target, { clipboardData: { getData: () => text } });
}
function compose(target: HTMLElement, text: string) {
  fireEvent.compositionStart(target);
  fireEvent.input(target, { target: { value: " " + text }, data: text, isComposing: true });
  fireEvent.compositionEnd(target, { data: text });
  fireEvent.input(target, { target: { value: " " + text }, data: text, inputType: "insertText" });
}
beforeEach(() => {
  vi.clearAllMocks();
  flags.unicodeInput = "ready";
  localStorage.removeItem(preference);
  flags.v2 = false;
  flags.mobile = false;
  flags.landscape = false;
  flags.utf8 = true;
  flags.resumable = false;
  commands.length = 0;
  useAppStore.setState({ selectedProxyId: "mac", selectedProxyName: "Mac" });
  useRemoteDesktopStore.setState({ byProxyId: {} });
  request.mockReset().mockImplementation(async (action) => {
    if (action.kind === "probe") return { kind: "probe", username: "testuser", state: "ready" };
    if (action.kind === "resume" || action.kind === "auth")
      return {
        ...grant,
        utf8: flags.utf8,
        resumable: flags.resumable,
        ...(flags.v2
          ? {
              display: {
                displayGeneration: action.kind === "resume" ? 2 : 1,
                locked: false,
                unicodeInput: flags.unicodeInput,
              },
            }
          : {}),
      };
    return { kind: "ok" };
  });
});
afterEach(() => {
  cleanup();
  localStorage.removeItem(preference);
  vi.restoreAllMocks();
  expect(handlers.size).toBe(0);
});
describe("remote desktop page", () => {
  it.each([false, true])(
    "offers only cancel while waiting for the first picture (mobile=%s)",
    async (mobile) => {
      flags.mobile = mobile;
      page(true);
      await waitForPicture();
      const overlay = within(slot("reconnecting-overlay"));
      expect(overlay.getByRole("status").textContent).toBe("正在连接远程桌面");
      expect(overlay.getAllByRole("button").map((button) => button.textContent)).toEqual(["取消"]);
      expect(slot("row-select")).toHaveTextContent("连接中");
      expect(slot("disconnect")).toBeNull();
      expect(slot("mobile-more-trigger")).toBeNull();
      fireEvent.click(overlay.getByRole("button", { name: "取消" }));
      expect(commands.at(-1)).toEqual({ kind: "disconnect", leaseId: "one" });
      expect(stop).toHaveBeenCalledOnce();
      expect(slot("canvas")).toBeNull();
    },
  );

  it.each([false, true])(
    "shows the retry count and keeps the last canvas during reconnect (mobile=%s)",
    async (mobile) => {
      flags.mobile = mobile;
      await login();
      const canvas = slot("canvas");
      act(() => reconnecting());
      act(() => reconnecting());
      const overlay = within(slot("reconnecting-overlay"));
      expect(overlay.getByText("正在重新连接")).toBeTruthy();
      expect(overlay.getByText("第 2 次尝试")).toBeTruthy();
      expect(overlay.getByRole("button", { name: "断开" })).toBeTruthy();
      fireEvent.click(overlay.getByRole("button", { name: "立即重试" }));
      expect(stop).toHaveBeenCalledOnce();
      act(() => paint("relay"));
      expect(slot("canvas")).toBe(canvas);
      expect(slot("reconnecting-overlay")).toBeNull();
    },
  );

  it("keeps the header, sidebar and fullscreen toolbar free of transport details across routes", async () => {
    page(true);
    await submitLogin();
    for (const source of ["p2p", "relay"] as const) {
      act(() => paint(source));
      expect(slot("row-select").textContent).toBe("Mac屏幕共享已连接");
      expect(slot("transport-pill")).toBeNull();
      expect(within(slot("header")).getByText("Mac")).toBeTruthy();
      expect(slot("header").textContent).not.toMatch(/直连|中继|Mbps|fps| ms|·/u);
    }
    fireEvent.click(slot("fullscreen-trigger"));
    const bar = slot("fullscreen-bar");
    expect(bar.firstElementChild).toBe(slot("shortcuts-trigger"));
    expect(bar.textContent).not.toMatch(/直连|中继|Mbps|fps| ms|·/u);
    fireEvent.click(slot("exit-fullscreen"));
    expect(slot("quality-select")).toHaveTextContent("均衡");
    fireEvent.click(slot("quality-select"));
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "高清画面最清晰",
      "均衡画质与流畅平衡",
      "流畅更省流量",
    ]);
  });

  it.each([false, true])(
    "keeps 1:1 at the source dimensions across quality changes (v2=%s)",
    async (v2) => {
      flags.v2 = v2;
      await login();
      const desktop = () => useRemoteDesktopStore.getState().byProxyId.mac!;
      const canvas = slot("canvas");
      const frame = canvas.parentElement!;
      fireEvent.blur(slot("keyboard-proxy"));
      expect(slot("focus-hint")).toBeNull();
      expect(desktop().sourceResolution).toBeNull();
      fireEvent.click(slot("scale-toggle"));
      expect(frame).toHaveClass("m-auto", "shrink-0");
      expect(frame).toHaveStyle({ width: "1280px", height: "800px" });
      expect(slot("viewport")).toHaveClass("overflow-auto");
      const source = { sourceWidth: 2560, sourceHeight: 1440 };
      emit({ kind: "size", ...source, width: 1920, height: 1080 });
      act(() => paint("relay", 1920, 1080));
      expect(frame).toHaveStyle({ width: "2560px", height: "1440px" });
      fireEvent.click(slot("quality-select"));
      fireEvent.click(await screen.findByRole("option", { name: /流畅/ }));
      await waitFor(() => expect(desktop().quality).toBe("smooth"));
      emit({ kind: "size", ...source, width: 1280, height: 720 });
      expect(desktop().resolution).toEqual({ width: 1920, height: 1080 });
      act(() => paint("relay", 1280, 720));
      expect(desktop().resolution).toEqual({ width: 1280, height: 720 });
      expect(slot("canvas")).toBe(canvas);
      expect(frame).toHaveStyle({ width: "2560px", height: "1440px" });
      emit({ kind: "size", width: 720, height: 1280, sourceWidth: 1080, sourceHeight: 1920 });
      expect(frame).toHaveStyle({ width: "1080px", height: "1920px" });
      fireEvent.click(slot("scale-toggle"));
      expect(frame).not.toHaveClass("m-auto");
      expect(frame.style.height).toBe("");
      emit({ kind: "closed", code: "disconnected" });
      expect(desktop().sourceResolution).toBeNull();
    },
  );

  it("keeps the sidebar connected while the desktop is paused in the background", async () => {
    flags.v2 = flags.resumable = true;
    page(true);
    await submitLogin();
    visibilityChange("hidden");
    expect(slot("row")).toHaveAttribute("data-status", "paused");
    expect(slot("row-select").textContent).toBe("Mac屏幕共享已连接");
    expect(within(slot("row")).getByRole("status")).toHaveAccessibleName("远程桌面状态：已连接");
  });

  it("keeps the clipboard switch accessible in both desktop toolbars", async () => {
    flags.v2 = true;
    await login();
    const toggle = screen.getByRole("switch", { name: "剪贴板同步" });
    expect(toggle).toBe(slot("clipboard-sync"));
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toHaveAttribute("aria-busy", "false");
    expect(toggle).toHaveClass("h-8", "rounded-md", "text-muted-foreground", "font-normal");
    expect(toggle.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(slot("quality-select")).toHaveClass(
      "border-transparent",
      "bg-transparent",
      "shadow-none",
    );
    await act(async () => fireEvent.click(toggle));
    fireEvent.click(slot("fullscreen-trigger"));
    const compact = within(slot("fullscreen-bar")).getByRole("switch", { name: "剪贴板同步" });
    expect(compact).toHaveAttribute("aria-checked", "true");
    expect(compact).toHaveAttribute("aria-busy", "false");
    expect(compact).toHaveClass("h-7", "rounded-full", "bg-accent", "text-foreground");
    expect(compact.querySelector("svg")).toHaveClass("text-primary");
    await act(async () => fireEvent.click(compact));
    expect(compact).toHaveAttribute("aria-checked", "false");
    expect(compact).not.toHaveClass("bg-accent");
  });

  describe("fullscreen toolbar", () => {
    function advance(ms: number) {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    }

    beforeEach(async () => {
      await login();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fireEvent.click(slot("fullscreen-trigger"));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("leaves the Mac menu bar outside the narrow handle interactive after the intro", () => {
      advance(2199);
      expect(slot("fullscreen-bar")).toHaveAttribute("data-visible", "true");
      advance(1);
      const zone = slot("fullscreen-zone");
      const bar = slot("fullscreen-bar");
      expect(zone).toHaveClass("pointer-events-none", "top-0");
      expect(slot("fullscreen-handle")).toHaveClass("pointer-events-auto", "w-14", "h-2");
      expect(bar.parentElement).toHaveClass("absolute", "pointer-events-none");
      expect(bar.parentElement).toHaveAttribute("inert");
      expect(bar).toHaveClass("pointer-events-none");
      fireEvent.pointerEnter(zone);
      fireEvent.pointerEnter(bar);
      const canvas = slot("canvas");
      vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1280, 800));
      fireEvent.pointerEnter(canvas);
      fireEvent(
        canvas,
        new MouseEvent("pointerdown", { bubbles: true, buttons: 1, clientX: 540, clientY: 5 }),
      );
      expect(inputs().at(-1)).toMatchObject({ kind: "pointer", x: 540 / 1280, y: 5 / 800 });
      advance(500);
      expect(bar).toHaveAttribute("data-visible", "false");
    });

    it("requires 300 ms of continuous hover and cancels a pending hide on re-entry", () => {
      advance(2200);
      const handle = slot("fullscreen-handle");
      const bar = slot("fullscreen-bar");
      fireEvent.pointerEnter(handle);
      advance(299);
      expect(bar).toHaveAttribute("data-visible", "false");
      fireEvent.pointerLeave(handle);
      advance(300);
      expect(bar).toHaveAttribute("data-visible", "false");
      fireEvent.pointerEnter(handle);
      advance(300);
      expect(bar).toHaveAttribute("data-visible", "true");
      expect(bar.parentElement).not.toHaveAttribute("inert");
      fireEvent.pointerLeave(bar);
      advance(259);
      expect(bar).toHaveAttribute("data-visible", "true");
      fireEvent.pointerEnter(bar);
      advance(300);
      expect(bar).toHaveAttribute("data-visible", "true");
      fireEvent.pointerLeave(bar);
      advance(260);
      expect(bar).toHaveAttribute("data-visible", "false");
    });

    it("opens on click immediately and stays open while pinned or using a popover", () => {
      advance(2200);
      const bar = slot("fullscreen-bar");
      fireEvent.pointerEnter(slot("fullscreen-handle"));
      fireEvent.click(slot("fullscreen-handle"));
      expect(bar).toHaveAttribute("data-visible", "true");
      fireEvent.click(slot("fullscreen-pin"));
      fireEvent.pointerLeave(bar);
      advance(500);
      expect(bar).toHaveAttribute("data-visible", "true");
      fireEvent.pointerEnter(bar);
      fireEvent.click(slot("fullscreen-pin"));
      fireEvent.click(slot("shortcuts-trigger"));
      fireEvent.pointerLeave(bar);
      advance(500);
      expect(slot("shortcuts-popover")).toBeTruthy();
      expect(bar).toHaveAttribute("data-visible", "true");
      fireEvent.click(slot("shortcuts-trigger"));
      expect(bar).toHaveAttribute("data-visible", "false");
    });

    it("discards pending reveals on fullscreen exit and unmount", () => {
      advance(2200);
      fireEvent.pointerEnter(slot("fullscreen-handle"));
      advance(100);
      fireEvent(document, new Event("fullscreenchange"));
      expect(slot("fullscreen-zone")).toBeNull();
      fireEvent.click(slot("fullscreen-trigger"));
      advance(2200);
      expect(slot("fullscreen-bar")).toHaveAttribute("data-visible", "false");
      fireEvent.pointerEnter(slot("fullscreen-handle"));
      cleanup();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("offers opt-in in the mobile sheet and closes it when the grant is lost", async () => {
    flags.mobile = true;
    flags.v2 = true;
    await login();
    fireEvent.click(slot("mobile-more-trigger"));
    const toggle = within(slot("mobile-more-sheet")).getByRole("switch", { name: "剪贴板同步" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle.querySelector('[aria-hidden="true"]')).toHaveClass("h-4", "w-7");
    await act(async () => fireEvent.click(toggle));
    expect(toggle).toHaveAttribute("aria-checked", "true");
    act(() =>
      handlers.forEach((handler) =>
        handler({
          type: "remote_desktop_event",
          scope,
          leaseId: "one",
          event: { kind: "control", controller: false, grantEpoch: 2 },
        }),
      ),
    );
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toBeDisabled();
  });
  it.each([
    { v2: false, mobile: false },
    { v2: true, mobile: false },
    { v2: true, mobile: true },
  ])(
    "keeps keyboard focus and the current edit across Relay to direct handoff (v2=$v2 mobile=$mobile)",
    async ({ v2, mobile }) => {
      flags.v2 = v2;
      flags.mobile = mobile;
      page();
      await waitForPicture();
      act(() => paint("relay"));
      if (mobile) fireEvent.click(slot("keyboard-trigger"));
      else if (v2) await act(async () => fireEvent.click(slot("clipboard-sync")));
      const proxy = slot("keyboard-proxy");
      act(() => proxy.focus());
      fireEvent.compositionStart(proxy);
      act(() => paint("p2p"));
      expect(slot("keyboard-proxy")).toBe(proxy);
      expect(document.activeElement).toBe(proxy);
      expect(slot("reconnecting-overlay")).toBeNull();
      if (v2 && !mobile) expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "true");
      fireEvent.compositionEnd(proxy, { data: "test" });
      expect(inputs()).toEqual([{ kind: "text", text: "test", clipboard: false }]);
    },
  );

  it.each([
    { platform: "MacIntel", modifiers: ["Control", "Meta"], sync: true },
    { platform: "MacIntel", modifiers: ["Shift", "Meta"], sync: true },
    { platform: "MacIntel", modifiers: ["Shift", "Meta"], sync: false },
    { platform: "MacIntel", modifiers: ["Alt", "Meta"], sync: true },
    { platform: "Win32", modifiers: ["Control", "Shift"], sync: false },
    { platform: "Win32", modifiers: ["Control", "Shift"], sync: true },
    { platform: "Win32", modifiers: ["Control", "Meta"], sync: true },
  ])(
    "forwards the complete $platform $modifiers + V chord (sync=$sync)",
    async ({ platform, modifiers, sync }) => {
      flags.v2 = true;
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      await login();
      if (sync) await act(async () => fireEvent.click(slot("clipboard-sync")));
      const proxy = slot("keyboard-proxy");
      const symbols = new Map([
        ["Meta", 0xffe7],
        ["Control", 0xffe3],
        ["Alt", 0xffe9],
        ["Shift", 0xffe1],
      ]);
      for (const key of modifiers) fireEvent.keyDown(proxy, { key, code: key + "Left" });
      const shifted = modifiers.includes("Shift");
      const event = {
        key: shifted ? "V" : "v",
        code: "KeyV",
        metaKey: modifiers.includes("Meta"),
        ctrlKey: modifiers.includes("Control"),
        altKey: modifiers.includes("Alt"),
        shiftKey: shifted,
      };
      expect(fireEvent.keyDown(proxy, event)).toBe(false);
      expect(inputs()).toEqual(
        [...modifiers.map((key) => symbols.get(key)), event.key.charCodeAt(0)].map((keysym) => ({
          kind: "key",
          keysym,
          down: true,
        })),
      );
      fireEvent.keyUp(proxy, event);
      expect(inputs().at(-1)).toEqual({
        kind: "key",
        keysym: event.key.charCodeAt(0),
        down: false,
      });
    },
  );
  it("keeps Mac Command-C/V on the remote machine until the user explicitly enables sync", async () => {
    flags.v2 = true;
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await login();
    const proxy = slot("keyboard-proxy");
    fireEvent.keyDown(proxy, { key: "Meta", code: "MetaLeft" });
    fireEvent.keyDown(proxy, { key: "c", code: "KeyC", metaKey: true });
    fireEvent.keyUp(proxy, { key: "c", code: "KeyC", metaKey: true });
    expect(fireEvent.keyDown(proxy, { key: "v", code: "KeyV", metaKey: true })).toBe(false);
    expect(inputs().filter((i) => i.kind === "key" && i.down)).toEqual(
      [0xffe7, 99, 118].map((keysym) => ({ kind: "key", keysym, down: true })),
    );
    fireEvent.keyUp(proxy, { key: "v", code: "KeyV", metaKey: true });
    fireEvent.keyUp(proxy, { key: "Meta", code: "MetaLeft" });
    await act(async () => fireEvent.click(slot("clipboard-sync")));
    fireEvent.keyDown(proxy, { key: "Meta", code: "MetaLeft" });
    expect(fireEvent.keyDown(proxy, { key: "v", code: "KeyV", metaKey: true })).toBe(true);
    expect(inputs().at(-1)).toEqual({ kind: "key", keysym: 0xffe7, down: false });
    paste(proxy, "本地\n🙂");
    expect(inputs().at(-1)).toEqual({ kind: "text", text: "本地\n🙂", clipboard: true, syncId: 1 });
    await act(async () => fireEvent.click(slot("clipboard-sync")));
    const spy = vi.fn();
    fireEvent.paste(proxy, { clipboardData: { getData: spy } });
    expect(spy).not.toHaveBeenCalled();
    expect(slot("text-trigger")).toBeNull();
  });
  it("switches mobile quality in one row and preserves the guide and disconnect controls", async () => {
    flags.mobile = true;
    await login();
    fireEvent.click(slot("mobile-more-trigger"));
    const sheet = slot("mobile-more-sheet");
    expect(sheet.textContent).not.toMatch(/直连|中继|Mbps|fps| ms|·|触控手势/u);
    const quality = slot("mobile-quality");
    expect(quality).toHaveClass("grid-cols-3");
    const choices = within(quality).getAllByRole("button");
    expect(choices.map((b) => b.textContent)).toEqual(["高清", "均衡", "流畅"]);
    expect(choices[1]).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(quality).getByRole("button", { name: "流畅" }));
    expect(commands.at(-1)).toEqual({ kind: "quality", leaseId: "one", quality: "smooth" });
    await waitFor(() => expect(slot("mobile-more-sheet")).toBeNull());
    fireEvent.click(slot("mobile-more-trigger"));
    expect(within(slot("mobile-quality")).getByRole("button", { pressed: true })).toHaveTextContent(
      "流畅",
    );
    fireEvent.click(slot("open-gesture-guide"));
    expect(slot("gesture-guide")).toBeTruthy();
    fireEvent.click(slot("guide-back"));
    fireEvent.click(slot("mobile-disconnect"));
    expect(commands.at(-1)).toEqual({ kind: "disconnect", leaseId: "one" });
  });

  it("offers the same compact controls from the landscape icon", async () => {
    flags.landscape = true;
    await login();
    const trigger = slot("landscape-fab");
    expect(trigger.children).toHaveLength(1);
    expect(trigger.firstElementChild?.tagName).toBe("svg");
    fireEvent.click(trigger);
    fireEvent.click(within(slot("landscape-controls")).getByRole("button", { name: "更多" }));
    expect(within(slot("mobile-quality")).getAllByRole("button")).toHaveLength(3);
  });

  it("uses the real setup response, rechecks and never activates a query preset", async () => {
    request.mockResolvedValueOnce({ kind: "probe", state: "missing_tools", username: "dev" });
    page();
    expect(await screen.findByText("xcode-select --install")).toBeTruthy();
    expect(slot("setup")).not.toHaveTextContent("辅助功能");
    expect(slot("setup-back")).toBeNull();
    fireEvent.click(slot("recheck"));
    await screen.findByPlaceholderText("输入登录密码");
    expect(commands.map((c) => c.kind)).toEqual(["probe", "probe"]);
    fireEvent.click(slot("open-guide"));
    expect(slot("setup")).toHaveTextContent(
      "如需直接输入中文，连入后按提示开启 隐私与安全性 → 辅助功能",
    );
    expect(slot("setup-back")).toBeTruthy();
    fireEvent.click(slot("setup-back"));
    expect(slot("auth-submit")).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each(["insecure", "setup_required", "platform_unsupported", "transport"] as const)(
    "never invites a password submission after a %s probe failure",
    async (code) => {
      request.mockResolvedValueOnce({ kind: "error", code });
      page();
      await waitFor(() => expect(slot("recheck")).toBeTruthy());
      expect(slot("setup-back")).toBeNull();
      expect(slot("password-input")).toBeNull();
      expect(commands).toEqual([{ kind: "probe" }]);
    },
  );
  it("keeps unsubmitted credentials local across a temporary background visit and clears them on exit", async () => {
    const view = page();
    await waitFor(() => expect((slot("auth-submit") as HTMLButtonElement).disabled).toBe(false));
    const input = slot("password-input") as HTMLInputElement;
    fireEvent.change(slot("username-input"), { target: { value: "changed-user" } });
    fireEvent.change(input, { target: { value: "local-draft" } });
    visibilityChange("hidden");
    visibilityChange("visible");
    expect(slot("password-input")).toBe(input);
    expect(input.value).toBe("local-draft");
    expect((slot("username-input") as HTMLInputElement).value).toBe("changed-user");
    expect(commands).toEqual([{ kind: "probe" }]);
    expect(JSON.stringify(useRemoteDesktopStore.getState())).not.toContain("local-draft");
    view.unmount();
    expect(useRemoteDesktopStore.getState().byProxyId).toEqual({});
  });
  it("cancels an in-flight login on hide and rejects a late grant", async () => {
    page();
    await waitFor(() => expect((slot("auth-submit") as HTMLButtonElement).disabled).toBe(false));
    let finish!: (result: RemoteDesktopResult) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    fireEvent.change(slot("password-input"), { target: { value: "fixture" } });
    fireEvent.click(slot("auth-submit"));
    visibilityChange("hidden");
    expect(commands.at(-1)?.kind).toBe("cancel_auth");
    visibilityChange("visible");
    await act(async () => finish(grant));
    expect(commands.at(-1)).toEqual({ kind: "disconnect", leaseId: "one" });
    expect(slot("canvas")).toBeNull();
    expect(slot("page").dataset.status).toBe("auth");
  });
  it("requires new authorization after leaving on a non-resumable platform and discards a stale authorization", async () => {
    let resolve!: (r: RemoteDesktopResult) => void;
    const view = page();
    await waitFor(() => expect((slot("auth-submit") as HTMLButtonElement).disabled).toBe(false));
    request.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    fireEvent.change(slot("password-input"), { target: { value: "test" } });
    fireEvent.click(slot("auth-submit"));
    view.unmount();
    expect(commands.at(-1)?.kind).toBe("cancel_auth");
    resolve(grant);
    await waitFor(() => expect(commands.at(-1)).toEqual({ kind: "disconnect", leaseId: "one" }));
    expect(useRemoteDesktopStore.getState().byProxyId).toEqual({});
  });
  it("does not read local paste data in v2 privacy mode, and never replays cancelled compositions", async () => {
    flags.v2 = true;
    await login();
    const proxy = slot("keyboard-proxy");
    const data = vi.fn();
    fireEvent.paste(proxy, { clipboardData: { getData: data } });
    expect(data).not.toHaveBeenCalled();
    expect(slot("clipboard-sync").getAttribute("aria-checked")).toBe("false");
    fireEvent.compositionStart(proxy);
    fireEvent.keyDown(proxy, { key: "Enter", keyCode: 229 });
    fireEvent.compositionEnd(proxy, { data: "" });
    fireEvent.compositionStart(proxy);
    fireEvent.blur(proxy);
    fireEvent.compositionEnd(proxy, { data: "discard" });
    fireEvent.input(proxy, { data: "discard", target: { value: "discard" } });
    expect(inputs().filter((i) => i.kind !== "release")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.keyDown(proxy, { key: "v", code: "KeyV", ctrlKey: true });
    expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffe7, 118] });
  });
  it.each([
    "forbidden",
    "expired",
    "locked",
    "timeout",
    "transport",
    "disconnected",
    "input_failed",
  ] as const)(
    "clears local clipboard state on an unsuccessful disable without dropping a safe session (%s)",
    async (code) => {
      flags.v2 = true;
      await login();
      const toggle = slot("clipboard-sync");
      await act(async () => fireEvent.click(toggle));
      expect(toggle).toHaveAttribute("aria-checked", "true");
      request.mockResolvedValueOnce({ kind: "error", code });
      await act(async () => fireEvent.click(toggle));
      expect(commands.some((a) => a.kind === "clipboard_sync" && !a.enabled)).toBe(true);
      if (code === "forbidden" || code === "expired" || code === "locked") {
        expect(slot("page").dataset.status).toBe("streaming");
        expect(toggle).toHaveAttribute("aria-checked", "false");
        expect(warn).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
        expect(commands.some((a) => a.kind === "disconnect")).toBe(false);
      } else {
        expect(commands.at(-1)).toMatchObject({ kind: "disconnect", leaseId: "one" });
        expect(slot("page").dataset.status).toBe("auth");
      }
    },
  );
  it("keeps v2 clipboard opt-in local to the displayed grant, and never pastes stale local text over a new remote copy", async () => {
    flags.v2 = true;
    const writeText = vi.fn().mockRejectedValue(new Error("gesture required"));
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      await login();
      const toggle = slot("clipboard-sync");
      await act(async () => fireEvent.click(toggle));
      expect(writeText).not.toHaveBeenCalled();
      expect(commands.at(-1)).toMatchObject({
        kind: "clipboard_sync",
        enabled: true,
        syncId: 1,
        displayGeneration: 1,
      });
      const proxy = slot("keyboard-proxy");
      paste(proxy, "old");
      expect(inputs().at(-1)).toMatchObject({ kind: "text", text: "old" });
      const send = (syncId: number) =>
        handlers.forEach((handler) =>
          handler({
            type: "remote_desktop_event",
            scope,
            leaseId: "one",
            event: {
              kind: "clipboard_text",
              syncId,
              grantEpoch: 1,
              displayGeneration: 1,
              text: "fake-new-copy",
            },
          }),
        );
      await act(async () => send(2));
      expect(writeText).not.toHaveBeenCalled();
      await act(async () => send(1));
      expect(writeText).toHaveBeenCalledWith("fake-new-copy");
      expect(JSON.stringify(useRemoteDesktopStore.getState())).not.toContain("fake-new-copy");
      expect(slot("copy-notice").textContent).not.toContain("fake-new-copy");
      paste(proxy, "old");
      expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffe7, 118] });
      writeText.mockResolvedValueOnce(undefined);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "复制" })));
      expect(slot("copy-notice")).toBeNull();
      expect(writeText).toHaveBeenCalledTimes(2);
      await act(async () => send(1));
      paste(proxy, "new-local");
      expect(inputs().at(-1)).toMatchObject({ kind: "text", text: "new-local" });
      await act(async () => send(1));
      act(() =>
        handlers.forEach((handler) =>
          handler({
            type: "remote_desktop_event",
            scope,
            leaseId: "one",
            event: {
              kind: "display",
              displayGeneration: 2,
              locked: true,
              unicodeInput: "unavailable",
            },
          }),
        ),
      );
      expect(slot("copy-notice")).toBeNull();
      expect(slot("keyboard-proxy")).toBeNull();
      expect(stop).toHaveBeenCalled();
      act(() => paint());
      expect(slot("clipboard-sync").getAttribute("aria-checked")).toBe("false");
      expect((slot("clipboard-sync") as HTMLButtonElement).disabled).toBe(true);
      await act(async () => send(1));
      expect(writeText).toHaveBeenCalledTimes(4);
      fireEvent.keyDown(slot("keyboard-proxy"), { key: "a" });
      expect(commands.at(-1)).toMatchObject({
        kind: "input",
        displayGeneration: 2,
        input: { kind: "key", keysym: 97 },
      });
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
  it("commits the same IME edit twice only if there were two distinct edits", async () => {
    flags.v2 = true;
    await login();
    await act(async () => fireEvent.click(slot("clipboard-sync")));
    const proxy = slot("keyboard-proxy");
    compose(proxy, "中");
    compose(proxy, "中");
    fireEvent.keyDown(proxy, { key: "x" });
    expect(inputs().filter((i) => i.kind === "text")).toEqual([
      { kind: "text", text: "中中", clipboard: false },
    ]);
    expect(inputs().at(-1)).toMatchObject({ kind: "key", keysym: 120 });
    compose(proxy, "pending发");
    fireEvent.blur(proxy);
    fireEvent.keyDown(proxy, { key: "y" });
    expect(inputs().filter((i) => i.kind === "text")).toHaveLength(1);
  });
  it("serializes a rapid hide / show / hide and ignores late paints, old grants and clipboard changes", async () => {
    flags.v2 = flags.resumable = true;
    await login();
    const oldPaint = paint.getMockImplementation()!;
    await act(async () => fireEvent.click(slot("clipboard-sync")));
    let finishPause!: (r: RemoteDesktopResult) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPause = resolve;
        }),
    );
    visibilityChange("hidden");
    visibilityChange("visible");
    visibilityChange("hidden");
    act(() => oldPaint());
    expect(commands.filter((c) => c.kind === "pause")).toHaveLength(1);
    expect(commands.filter((c) => c.kind === "resume")).toHaveLength(0);
    expect(slot("page").dataset.status).toBe("paused");
    expect(slot("canvas")).toBeNull();
    expect(useRemoteDesktopStore.getState().byProxyId.mac?.clipboardSync).toBe(false);
    visibilityChange("visible");
    await act(async () => finishPause({ kind: "ok" }));
    expect(commands.filter((c) => c.kind === "resume")).toHaveLength(1);
    expect(slot("page").dataset.status).toBe("reconnecting");
    act(() => oldPaint());
    expect(slot("keyboard-proxy")).toBeNull();
    expect(localStorage.getItem(preference)).toBe("1");
    await act(async () => paint());
    expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "true");
    expect(syncs().at(-1)).toMatchObject({ enabled: true, displayGeneration: 2 });
    fireEvent.keyDown(slot("keyboard-proxy"), { key: "a" });
    expect(commands.at(-1)).toMatchObject({ kind: "input", displayGeneration: 2 });
  });
  it("does not resume the previous display generation or extend the absolute deadline", async () => {
    flags.v2 = flags.resumable = true;
    await login();
    visibilityChange("hidden");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 15 * 60 * 1000 + 1);
    visibilityChange("visible");
    await waitFor(() => expect(slot("page").dataset.status).toBe("auth"));
    expect(commands.some((a) => a.kind === "resume")).toBe(false);
    expect(slot("canvas")).toBeNull();
  });
  it("releases all desktop keys on blur without suspending the active picture", async () => {
    flags.v2 = true;
    await login();
    const proxy = slot("keyboard-proxy");
    fireEvent.keyDown(proxy, { key: "Shift", code: "ShiftLeft" });
    fireEvent.compositionStart(proxy);
    fireEvent(window, new Event("blur"));
    fireEvent.compositionEnd(proxy, { data: "late" });
    fireEvent.input(proxy, { data: "late", target: { value: "late" } });
    fireEvent.keyUp(proxy, { key: "Shift", code: "ShiftLeft" });
    expect(inputs().at(-1)).toMatchObject({ kind: "release" });
    expect(slot("page").dataset.status).toBe("streaming");
    expect(commands.some((a) => a.kind === "pause")).toBe(false);
    expect(inputs().filter((i) => i.kind === "text")).toHaveLength(0);
  });
  describe("desktop pointer edges", () => {
    beforeEach(async () => {
      await login();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(slot("canvas"), "getBoundingClientRect").mockReturnValue(
        new DOMRect(100, 30, 640, 400),
      );
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function move(
      target: HTMLElement,
      clientX: number,
      clientY: number,
      leaveTo?: HTMLElement,
    ) {
      fireEvent(
        target,
        new MouseEvent(leaveTo ? "pointerout" : "pointermove", {
          bubbles: true,
          clientX,
          clientY,
          relatedTarget: leaveTo,
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(17);
      });
    }

    it.each([false, true])(
      "tracks all four edges and corners in fit mode (fullscreen=%s)",
      async (fullscreen) => {
        if (fullscreen) fireEvent.click(slot("fullscreen-trigger"));
        const viewport = slot("viewport");
        const focus = document.activeElement;
        await move(slot("canvas"), 420, 431, viewport);
        await move(viewport, 580, 460);
        await move(viewport, 90, 130);
        await move(viewport, 741, 330);
        await move(viewport, 260, 12);
        await move(viewport, 790, 470);
        expect(inputs()).toEqual([
          { kind: "pointer", x: 0.5, y: 1, buttons: 0 },
          { kind: "pointer", x: 0.75, y: 1, buttons: 0 },
          { kind: "pointer", x: 0, y: 0.25, buttons: 0 },
          { kind: "pointer", x: 1, y: 0.75, buttons: 0 },
          { kind: "pointer", x: 0.25, y: 0, buttons: 0 },
          { kind: "pointer", x: 1, y: 1, buttons: 0 },
        ]);
        expect(document.activeElement).toBe(focus);
      },
    );

    it("ignores overlay targets, repeated canvas events and actual-size margins", async () => {
      const canvas = slot("canvas");
      await move(canvas, 420, 230);
      expect(canvas.getBoundingClientRect).toHaveBeenCalledOnce();
      const viewport = slot("viewport");
      const overlay = viewport.appendChild(document.createElement("button"));
      await move(canvas, 420, 38, overlay);
      await move(overlay, 80, 430);
      fireEvent.pointerDown(viewport);
      fireEvent.click(slot("scale-toggle"));
      expect(slot("stage")).toHaveAttribute("data-scale-mode", "actual");
      await move(viewport, 420, 431);
      expect(inputs()).toEqual([{ kind: "pointer", x: 0.5, y: 0.5, buttons: 0 }]);
    });
  });

  it("maps pointer coordinates and releases keyboard control on blur, revoke and lock", async () => {
    await login();
    const canvas = slot("canvas");
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 30, 640, 400));
    fireEvent(
      canvas,
      new MouseEvent("pointerdown", { bubbles: true, buttons: 2, clientX: 420, clientY: 130 }),
    );
    fireEvent(
      canvas,
      new MouseEvent("pointerup", { bubbles: true, buttons: 0, clientX: 420, clientY: 130 }),
    );
    fireEvent.keyDown(slot("keyboard-proxy"), { key: "Meta", code: "MetaLeft" });
    expect(document.activeElement).toBe(slot("keyboard-proxy"));
    fireEvent.blur(slot("keyboard-proxy"));
    expect(inputs()).toEqual([
      { kind: "pointer", x: 0.5, y: 0.25, buttons: 4 },
      { kind: "pointer", x: 0.5, y: 0.25, buttons: 0 },
      { kind: "key", keysym: 0xffe7, down: true },
      { kind: "release" },
    ]);
    act(() =>
      handlers.forEach((handler) =>
        handler({
          type: "remote_desktop_event",
          scope,
          leaseId: "one",
          event: { kind: "control", controller: false, grantEpoch: 2 },
        }),
      ),
    );
    expect(slot("claim-control")).toBeTruthy();
    fireEvent.keyDown(canvas, { key: "Enter" });
    expect(inputs()).toHaveLength(4);
    act(() =>
      handlers.forEach((handler) =>
        handler({
          type: "remote_desktop_event",
          scope,
          leaseId: "one",
          event: { kind: "closed", code: "locked" },
        }),
      ),
    );
    expect(slot("canvas")).toBeNull();
    expect(slot("auth-error").textContent).toContain("锁屏");
    expect(stop).toHaveBeenCalledOnce();
  });
  it("hints without reading a v2 mobile paste when sync is off, even after using direct IME input", async () => {
    flags.mobile = flags.v2 = true;
    await login();
    fireEvent.click(slot("keyboard-trigger"));
    const proxy = slot("keyboard-proxy");
    const getData = vi.fn(() => "private");
    expect(fireEvent.paste(proxy, { clipboardData: { getData } })).toBe(false);
    fireEvent.input(proxy, { inputType: "insertFromPaste", target: { value: "private" } });
    expect(getData).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledOnce();
    expect(toast.info).toHaveBeenCalledWith("请先开启剪贴板同步", expect.anything());
    expect(inputs()).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(proxy);
    compose(proxy, "中文");
    await waitFor(() => expect(inputs()).toHaveLength(1));
    fireEvent.paste(proxy, { clipboardData: { getData } });
    expect(getData).not.toHaveBeenCalled();
    expect(inputs()).toEqual([{ kind: "text", text: "中文", clipboard: false }]);
    expect(commands.some((a) => a.kind === "clipboard_sync")).toBe(false);
  });
  it("accepts one v2 mobile paste when sync is on and refuses clipboard access after locking", async () => {
    flags.mobile = flags.v2 = true;
    await login();
    fireEvent.click(slot("mobile-more-trigger"));
    await act(async () => fireEvent.click(slot("clipboard-sync")));
    fireEvent.keyDown(slot("mobile-more-sheet"), { key: "Escape" });
    await waitFor(() => expect(slot("mobile-more-sheet")).toBeNull());
    fireEvent.click(slot("keyboard-trigger"));
    const proxy = slot("keyboard-proxy");
    paste(proxy, "手机\n🙂");
    fireEvent.input(proxy, { inputType: "insertFromPaste", target: { value: "手机\n🙂" } });
    expect(inputs()).toEqual([{ kind: "text", text: "手机\n🙂", clipboard: true, syncId: 1 }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    act(() =>
      handlers.forEach((h) =>
        h({
          type: "remote_desktop_event",
          scope,
          leaseId: "one",
          event: {
            kind: "display",
            displayGeneration: 2,
            locked: true,
            unicodeInput: "unavailable",
          },
        }),
      ),
    );
    act(() => paint());
    const getData = vi.fn();
    fireEvent.paste(slot("keyboard-proxy"), { clipboardData: { getData } });
    expect(getData).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
  it.each([false, true])(
    "keeps permission guidance inside the desktop without replaying a blocked IME edit (mobile=%s)",
    async (mobile) => {
      flags.v2 = true;
      flags.mobile = mobile;
      flags.unicodeInput = "permission_required";
      await login();
      if (mobile) fireEvent.click(slot("keyboard-trigger"));
      const proxy = slot("keyboard-proxy");
      const getData = vi.fn();
      compose(proxy, "待授权");
      compose(proxy, "未发送");
      expect(inputs()).toEqual([]);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      const notice = slot("unicode-notice");
      expect(slot("page").contains(notice)).toBe(true);
      expect(notice).toHaveTextContent("开启 Mac「辅助功能」后可直接输入中文");
      expect(commands.some((a) => a.kind === "request_unicode_access")).toBe(false);
      expect(document.activeElement).toBe(proxy);
      expect(JSON.stringify(useRemoteDesktopStore.getState())).not.toContain("待授权");
      fireEvent.click(within(notice).getByRole("button", { name: "收起辅助功能提示" }));
      expect(slot("unicode-notice")).toBeNull();
      compose(proxy, "再次");
      const open = screen.getByRole("button", { name: "去开启" });
      await act(async () => {
        fireEvent.click(open);
        fireEvent.click(open);
      });
      expect(commands.filter((a) => a.kind === "request_unicode_access")).toEqual([
        { kind: "request_unicode_access", displayGeneration: 1, grantEpoch: 1, leaseId: "one" },
      ]);
      emit({ kind: "unicode_input", displayGeneration: 2, unicodeInput: "ready" });
      expect(slot("unicode-notice")).not.toBeNull();
      emit({ kind: "unicode_input", displayGeneration: 1, unicodeInput: "ready" });
      expect(slot("unicode-notice")).toBeNull();
      fireEvent.paste(proxy, { clipboardData: { getData } });
      expect(getData).not.toHaveBeenCalled();
      expect(inputs()).toEqual([]);
      compose(proxy, "新🙂");
      await waitFor(() =>
        expect(inputs()).toEqual([{ kind: "text", text: "新🙂", clipboard: false }]),
      );
      expect(localStorage.getItem(preference)).toBeNull();
    },
  );
  it("handles an authorization change on the actual write, even when sync is enabled", async () => {
    flags.v2 = true;
    await login();
    await act(async () => fireEvent.click(slot("clipboard-sync")));
    request.mockResolvedValueOnce({ kind: "error", code: "permission_required" });
    const proxy = slot("keyboard-proxy");
    compose(proxy, "文本");
    await waitFor(() => expect(slot("unicode-notice")).not.toBeNull());
    expect(inputs()).toEqual([{ kind: "text", text: "文本", clipboard: false }]);
    compose(proxy, "未投递");
    paste(proxy, "跨机");
    expect(inputs().at(-1)).toEqual({ kind: "text", text: "跨机", clipboard: true, syncId: 1 });
    emit({ kind: "control", controller: false, grantEpoch: 2 });
    expect(slot("unicode-notice")).toBeNull();
    expect(inputs().filter((i) => i.kind === "text")).toHaveLength(2);
  });
  it.each(["lock", "pause", "disconnect"])(
    "clears the authorization hint on %s",
    async (reason) => {
      flags.v2 = flags.resumable = true;
      flags.unicodeInput = "permission_required";
      await login();
      compose(slot("keyboard-proxy"), "测试");
      expect(slot("unicode-notice")).toBeTruthy();
      if (reason === "lock")
        emit({ kind: "display", displayGeneration: 2, locked: true, unicodeInput: "unavailable" });
      else if (reason === "pause") visibilityChange("hidden");
      else emit({ kind: "closed", code: "locked" });
      expect(slot("unicode-notice")).toBeNull();
      expect(useRemoteDesktopStore.getState().byProxyId.mac?.unicodeNotice).toBeFalsy();
      expect(inputs().some((i) => i.kind === "text")).toBe(false);
    },
  );
  it("never uses the clipboard as a fallback for unavailable or malformed typed text", async () => {
    flags.v2 = true;
    flags.unicodeInput = "unavailable";
    await login();
    const proxy = slot("keyboard-proxy");
    compose(proxy, "无助手");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("暂不支持"));
    emit({ kind: "unicode_input", displayGeneration: 1, unicodeInput: "ready" });
    for (const value of ["一\n二", "a\tb", "文".repeat(513)]) compose(proxy, value);
    fireEvent.keyDown(proxy, { key: "Enter" });
    expect(inputs()).toEqual([{ kind: "key", keysym: 0xff0d, down: true }]);
    expect(slot("unicode-notice")).toBeNull();
  });
  it("keeps literal v1 key input available without exposing new fields or silently pasting", async () => {
    localStorage.setItem(preference, "1");
    await login();
    const proxy = slot("keyboard-proxy");
    const getData = vi.fn();
    compose(proxy, "abc");
    compose(proxy, "文字");
    fireEvent.paste(proxy, { clipboardData: { getData } });
    expect(getData).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("升级"));
    expect(inputs()).toEqual([{ kind: "text", text: "abc", clipboard: false }]);
    expect(
      commands.some((a) => a.kind === "clipboard_sync" || a.kind === "request_unicode_access"),
    ).toBe(false);
    expect(slot("clipboard-sync")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("remembers only explicit switches per proxy and restores once after each new live grant", async () => {
    flags.v2 = true;
    const other = STORAGE_KEYS.desktopClipboardSync("other");
    localStorage.setItem(other, "1");
    try {
      const first = page();
      await submitLogin();
      expect(syncs()).toEqual([]);
      await act(async () => fireEvent.click(slot("clipboard-sync")));
      expect(localStorage.getItem(preference)).toBe("1");
      first.unmount();
      expect(localStorage.getItem(preference)).toBe("1");
      commands.length = 0;
      page();
      await waitForPicture();
      expect(syncs()).toHaveLength(0);
      await act(async () => paint("relay"));
      expect(syncs()).toHaveLength(1);
      act(() => paint("p2p"));
      expect(syncs()).toHaveLength(1);
      expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "true");
      emit({ kind: "display", displayGeneration: 2, locked: true, unicodeInput: "unavailable" });
      act(() => paint());
      expect(syncs()).toHaveLength(1);
      expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "false");
      emit({ kind: "display", displayGeneration: 3, locked: false, unicodeInput: "ready" });
      expect(syncs()).toHaveLength(1);
      await act(async () => paint());
      expect(syncs().at(-1)).toMatchObject({ enabled: true, displayGeneration: 3, syncId: 2 });
      emit({ kind: "control", controller: false, grantEpoch: 2 });
      expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "false");
      expect(localStorage.getItem(preference)).toBe("1");
      await act(async () => emit({ kind: "control", controller: true, grantEpoch: 3 }));
      emit({ kind: "control", controller: true, grantEpoch: 3 });
      expect(syncs()).toHaveLength(3);
      expect(syncs().at(-1)).toMatchObject({ enabled: true, grantEpoch: 3, syncId: 3 });
      await act(async () => fireEvent.click(slot("clipboard-sync")));
      expect(syncs().at(-1)).toMatchObject({ enabled: false });
      expect(localStorage.getItem(preference)).toBe("0");
      expect(localStorage.getItem(other)).toBe("1");
      emit({ kind: "control", controller: false, grantEpoch: 4 });
      emit({ kind: "control", controller: true, grantEpoch: 5 });
      expect(syncs()).toHaveLength(4);
    } finally {
      localStorage.removeItem(other);
    }
  });
  it("re-reads an opt-out from another tab before restoring a paused session", async () => {
    flags.v2 = flags.resumable = true;
    await login();
    await act(async () => fireEvent.click(slot("clipboard-sync")));
    expect(localStorage.getItem(preference)).toBe("1");
    visibilityChange("hidden");
    localStorage.setItem(preference, "0");
    visibilityChange("visible");
    await waitFor(() => expect(slot("page").dataset.status).toBe("reconnecting"));
    await act(async () => paint());
    expect(syncs()).toHaveLength(1);
    expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem(preference)).toBe("0");
  });
  it("requires a confirmed sync ID and discards a delayed enable across revocation", async () => {
    flags.v2 = true;
    await login();
    let enable!: (value: RemoteDesktopResult) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          enable = resolve;
        }),
    );
    fireEvent.click(slot("clipboard-sync"));
    expect(slot("clipboard-sync")).toBeDisabled();
    expect(slot("clipboard-sync")).toHaveAttribute("aria-busy", "true");
    const getData = vi.fn(() => "late");
    fireEvent.paste(slot("keyboard-proxy"), { clipboardData: { getData } });
    expect(getData).not.toHaveBeenCalled();
    emit({ kind: "control", controller: false, grantEpoch: 2 });
    await act(async () => enable({ kind: "ok" }));
    expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem(preference)).toBe("1");
    await act(async () => emit({ kind: "control", controller: true, grantEpoch: 3 }));
    paste(slot("keyboard-proxy"), "new");
    expect(inputs().at(-1)).toEqual({ kind: "text", text: "new", clipboard: true, syncId: 2 });
  });
  it.each(["forbidden", "timeout", "input_failed"] as const)(
    "keeps the session and stored preference after a failed automatic restore (%s)",
    async (code) => {
      flags.v2 = true;
      localStorage.setItem(preference, "1");
      page();
      await waitForPicture();
      request.mockResolvedValueOnce({ kind: "error", code });
      await act(async () => paint("relay"));
      act(() => paint("p2p"));
      expect(slot("page").dataset.status).toBe("streaming");
      expect(localStorage.getItem(preference)).toBe("1");
      expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "false");
      expect(slot("clipboard-sync")).not.toBeDisabled();
      expect(toast.info).toHaveBeenCalledWith("剪贴板同步未恢复");
      expect(warn).not.toHaveBeenCalled();
      expect(syncs().filter((a) => a.enabled)).toHaveLength(1);
      expect(commands.some((a) => a.kind === "disconnect")).toBe(false);
      paste(slot("keyboard-proxy"), "never");
      expect(inputs()).toHaveLength(0);
    },
  );
  it.each([false, true])(
    "drops the live picture on pagehide and honors resumable=%s",
    async (resumable) => {
      flags.resumable = resumable;
      await login();
      act(() => window.dispatchEvent(new Event("pagehide")));
      expect(stop).toHaveBeenCalledOnce();
      expect(commands.at(-1)?.kind).toBe(resumable ? "pause" : "disconnect");
      act(() => window.dispatchEvent(new Event("pageshow")));
      await waitFor(() =>
        expect(commands.some((a) => a.kind === (resumable ? "resume" : "probe"))).toBe(true),
      );
      if (!resumable) expect(commands.filter((c) => c.kind === "probe")).toHaveLength(2);
    },
  );
});
