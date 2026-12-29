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

const attachInput = vi.hoisted(() => vi.fn<(channel: RTCDataChannel) => void>());
const { commands, request, handlers, flags, paint, reconnecting, failed, stop, warn } = vi.hoisted(
  () => ({
    commands: [] as RemoteDesktopAction[],
    handlers: new Set<(message: InboundMessage) => void>(),
    request: vi.fn<(action: RemoteDesktopAction) => Promise<RemoteDesktopResult>>(),
    flags: {
      unicodeInput: "ready" as RemoteDesktopUnicodeInput,
      precise: false,
      multi: false,
      mobile: false,
      landscape: false,
      utf8: true,
      resumable: false,
    },
    paint: vi.fn<(source?: "p2p" | "relay", width?: number, height?: number) => void>(),
    reconnecting: vi.fn<() => void>(),
    failed: vi.fn<(code: "expired" | "transport") => void>(),
    stop: vi.fn(),
    warn: vi.fn(),
  }),
);
vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    desktopCipher: () => ({
      sealInput: async (value: unknown) => JSON.stringify(value),
      openInput: async (frame: string) => JSON.parse(frame),
    }),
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
      input: (channel: RTCDataChannel) => void;
      paint: (path: string, w: number, h: number) => void;
      reconnecting: () => void;
      failed: (code: "expired" | "transport") => void;
    }) {
      attachInput.mockImplementation(options.input);
      paint.mockImplementation((source = "p2p", width = 1280, height = 800) =>
        options.paint(source, width, height),
      );
      reconnecting.mockImplementation(options.reconnecting);
      failed.mockImplementation(options.failed);
    }
    start() {}
    continuity() {
      return { first: 2, sequence: 3, source: "p2p" };
    }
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
const panels = [
  { id: "42", label: "显示器 1", width: 1920, height: 1080, primary: true },
  { id: "7", label: "显示器 2", width: 1440, height: 900, primary: false },
];
const scope = { proxyId: "mac", bindingId: "bound" };
const grant = {
  kind: "authorized",
  platform: "darwin",
  leaseId: "one",
  grantEpoch: 1,
  controller: true,
  utf8: true,
  resumable: false,
  desktopVersion: 6,
  display: {
    displayGeneration: 1,
    locked: false,
    unicodeInput: "ready",
    displays: [],
    activeDisplayId: "all",
  },
} satisfies Extract<RemoteDesktopResult, { kind: "authorized" }>;
function page(sidebar = false) {
  const tree = (live: boolean, bindingId = scope.bindingId) => (
    <MemoryRouter initialEntries={["/remote-desktop?state=p2p"]}>
      <TooltipProvider>
        <RemoteDesktopBinding scope={{ ...scope, bindingId }}>
          {sidebar ? <RemoteDesktopSection /> : null}
          {live ? <RemoteDesktopPage /> : null}
        </RemoteDesktopBinding>
      </TooltipProvider>
    </MemoryRouter>
  );
  const view = render(tree(true));
  return {
    ...view,
    route: (live: boolean, bindingId?: string) => view.rerender(tree(live, bindingId)),
  };
}
const slot = (name: string) =>
  document.querySelector<HTMLElement>(`[data-slot="remote-desktop-${name}"]`)!;
function expectDesktopNotice(notice: HTMLElement, action: string, dismiss: string) {
  expect(slot("page")).toContainElement(notice);
  expect(notice).toHaveAttribute("role", "status");
  expect(notice).toHaveClass(
    "top-4",
    "bg-card",
    "border-l-4",
    "border-l-[var(--color-status-working)]",
  );
  const info = notice.querySelector(":scope > svg");
  expect(info).toHaveAttribute("aria-hidden", "true");
  expect(info).toHaveClass("size-4", "text-[var(--color-status-working)]");
  const primary = within(notice).getByRole("button", { name: action });
  const close = within(notice).getByRole("button", { name: dismiss });
  expect(primary).toHaveClass("h-7", "bg-primary", "text-primary-foreground");
  expect(close).toHaveClass("size-6", "text-muted-foreground");
  expect(fireEvent.pointerDown(primary)).toBe(false);
  expect(fireEvent.pointerDown(close)).toBe(false);
}
const preference = STORAGE_KEYS.desktopClipboardSync(scope.proxyId);
const desktopPreferences = STORAGE_KEYS.desktopPreferences(scope.proxyId);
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
  localStorage.removeItem(desktopPreferences);
  flags.precise = flags.multi = false;
  flags.mobile = false;
  flags.landscape = false;
  flags.utf8 = true;
  flags.resumable = false;
  commands.length = 0;
  useAppStore.setState({ selectedProxyId: "mac", selectedProxyName: "Mac" });
  useRemoteDesktopStore.setState({ byProxyId: {} });
  request.mockReset().mockImplementation(async (action) => {
    if (action.kind === "probe")
      return {
        kind: "probe",
        platform: "darwin",
        authMethods: ["system_password"],
        username: "testuser",
        state: "ready",
      };
    if (action.kind === "auth" || action.kind === "foreground")
      return {
        ...grant,
        grantEpoch: action.kind === "foreground" ? 3 : 1,
        utf8: flags.utf8,
        resumable: flags.resumable,
        ...(flags.precise ? { preciseScroll: true as const } : {}),
        display: {
          displayGeneration: action.kind === "foreground" && !action.continuity ? 2 : 1,
          locked: false,
          unicodeInput: flags.unicodeInput,
          displays: flags.multi ? panels : [],
          activeDisplayId: flags.multi ? "42" : "all",
        },
      };
    return { kind: "ok" };
  });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  localStorage.removeItem(preference);
  localStorage.removeItem(desktopPreferences);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(handlers.size).toBe(0);
});
describe("Windows desktop", () => {
  it("never guesses a platform during a slow probe or when a binding changes", async () => {
    const view = page(true);
    await screen.findByPlaceholderText("macOS 账户名");
    let reply!: (value: RemoteDesktopResult) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    view.route(true, "replacement");
    expect(slot("probing")).toHaveTextContent("连接到 Mac");
    expect(slot("auth")).toBeNull();
    expect(slot("row-select")).toHaveTextContent("连接中");
    expect(useRemoteDesktopStore.getState().byProxyId.mac).toMatchObject({
      platform: null,
      authMethods: [],
    });
    await act(async () =>
      reply({
        kind: "probe",
        platform: "win32",
        authMethods: ["access_password"],
        username: "PC",
        state: "ready",
      }),
    );
    const input = screen.getByPlaceholderText("输入访问口令");
    fireEvent.change(input, { target: { value: "example" } });
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    fireEvent.click(slot("auth-submit"));
    expect(slot("page")).toHaveAttribute("data-status", "connecting");
    expect(screen.getByPlaceholderText("输入访问口令")).toBe(input);
    expect(input).toBeDisabled();
    await act(async () => reply({ kind: "error", code: "auth_failed" }));
    expect(input).toBeEnabled();
  });
  it("silently cancels a probe and ignores its late response", async () => {
    let reply!: (value: RemoteDesktopResult) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    page(true);
    fireEvent.click(within(slot("probing")).getByText("取消"));
    await act(async () =>
      reply({
        kind: "probe",
        platform: "win32",
        authMethods: ["access_password"],
        username: "PC",
        state: "ready",
      }),
    );
    expect(slot("auth")).toBeNull();
    expect(slot("row")).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
  });
  function windows(ready = true) {
    request.mockImplementation(async (action) => {
      if (action.kind === "probe")
        return {
          kind: "probe",
          platform: "win32",
          username: "PC\\owner",
          state: ready ? "ready" : "setup_required",
          authMethods: ["access_password", "system_password"],
        };
      if (action.kind === "auth") return { ...grant, platform: "win32" };
      return { kind: "ok" };
    });
    page();
  }
  async function connected() {
    windows();
    const input = await screen.findByPlaceholderText("输入访问口令");
    expect(slot("username-input")).toBeNull();
    fireEvent.change(input, { target: { value: "access-fixture" } });
    fireEvent.click(slot("auth-submit"));
    await waitFor(() => expect(slot("canvas")).toBeTruthy());
    act(() => paint());
    expect(commands.find((a) => a.kind === "auth")).toEqual({
      kind: "auth",
      method: "access_password",
      password: "access-fixture",
      quality: "auto",
    });
    expect(JSON.stringify(useRemoteDesktopStore.getState())).not.toContain("access-fixture");
  }
  it("clears secrets on method switches and never retries a rejected access password", async () => {
    windows();
    const input = await screen.findByPlaceholderText<HTMLInputElement>("输入访问口令");
    fireEvent.change(input, { target: { value: "rejected" } });
    request.mockResolvedValueOnce({ kind: "error", code: "auth_failed" });
    fireEvent.click(slot("auth-submit"));
    expect(await screen.findByText("访问口令不正确")).toBeTruthy();
    expect(commands.filter((a) => a.kind === "auth")).toHaveLength(1);
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "not-for-system" } });
    fireEvent.click(screen.getByRole("button", { name: "账户密码" }));
    expect(screen.getByPlaceholderText<HTMLInputElement>("输入登录密码").value).toBe("");
    expect(screen.getByPlaceholderText<HTMLInputElement>("Windows 账户名").value).toBe("PC\\owner");
    fireEvent.change(slot("password-input"), { target: { value: "system-fixture" } });
    await act(async () => fireEvent.click(slot("auth-submit")));
    expect(commands.filter((a) => a.kind === "auth").at(-1)).toMatchObject({
      method: "system_password",
      username: "PC\\owner",
      password: "system-fixture",
    });
  });
  it("offers only Windows setup instructions when no console is available", async () => {
    windows(false);
    expect(await screen.findByText("dev-anywhere windows-desktop enable")).toBeTruthy();
    expect(slot("setup").textContent).not.toContain("Mac");
    expect(slot("setup-back")).toBeNull();
  });
  it.each(["MacIntel", "Win32"])(
    "uses remote Ctrl+V without opening Windows clipboard history on %s",
    async (platform) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      await connected();
      const target = slot("keyboard-proxy");
      const apple = platform === "MacIntel";
      const modifier = apple ? { metaKey: true } : { ctrlKey: true };
      fireEvent.keyDown(target, {
        key: apple ? "Meta" : "Control",
        code: apple ? "MetaLeft" : "ControlLeft",
        ...modifier,
      });
      expect(fireEvent.keyDown(target, { key: "v", code: "KeyV", ...modifier })).toBe(false);
      expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffe3, 118] });
      expect(inputs().some((i) => i.kind === "key" && i.keysym === 0xffeb)).toBe(false);
      fireEvent.click(slot("shortcuts-trigger"));
      const menu = within(slot("shortcuts-popover"));
      expect(menu.getByText("Alt Tab")).toBeTruthy();
      expect(menu.getByText("Win L")).toBeTruthy();
      fireEvent.click(menu.getByText("Ctrl Shift Esc"));
      expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffe3, 0xffe1, 0xff1b] });
    },
  );
  it("offers Windows editing chords and sticky modifiers on phones", async () => {
    flags.mobile = true;
    await connected();
    fireEvent.click(slot("keyboard-trigger"));
    expect(slot("mod-win")).toHaveTextContent("Win");
    fireEvent.click(slot("mod-ctrl"));
    fireEvent.click(slot("mod-shift"));
    fireEvent.click(within(slot("mobile-keyboard")).getByText("Esc"));
    expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffe3, 0xffe1, 0xff1b] });
    fireEvent.click(slot("keyboard-close"));
    fireEvent.click(slot("mobile-shortcuts-trigger"));
    fireEvent.click(within(slot("mobile-shortcuts-sheet")).getByText("Ctrl V"));
    expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffe3, 118] });
  });
});
describe("remote desktop page", () => {
  it.each([false, true])(
    "offers only cancel while waiting for the first picture (mobile=%s)",
    async (mobile) => {
      flags.mobile = mobile;
      page(true);
      await waitForPicture();
      act(() => reconnecting());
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
    "debounces the entire recovery without restarting the handshake (mobile=%s)",
    async (mobile) => {
      flags.mobile = mobile;
      await login();
      const canvas = slot("canvas");
      vi.useFakeTimers();
      act(() => reconnecting());
      act(() => vi.advanceTimersByTime(200));
      act(() => reconnecting());
      act(() => vi.advanceTimersByTime(99));
      expect(slot("reconnecting-overlay")).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      const overlay = within(slot("reconnecting-overlay"));
      expect(overlay.getByRole("status")).toHaveTextContent("正在恢复画面…");
      expect(overlay.getAllByRole("button").map((b) => b.textContent)).toEqual(["断开"]);
      expect(stop).not.toHaveBeenCalled();
      act(() => paint("relay"));
      expect(slot("canvas")).toBe(canvas);
      expect(slot("reconnecting-overlay")).toBeNull();
    },
  );

  it("only offers retry for an exhausted stream with a valid lease", async () => {
    await login();
    act(() => failed("transport"));
    expect(slot("error-overlay")).toHaveTextContent("连接已中断");
    fireEvent.click(slot("error-retry"));
    expect(slot("error-overlay")).toBeNull();
    expect(slot("page")).toHaveAttribute("data-status", "reconnecting");
    act(() => failed("expired"));
    expect(slot("error-overlay")).toBeNull();
    expect(slot("auth")).toBeTruthy();
  });

  it.each([false, true])("offers four qualities after login (mobile=%s)", async (mobile) => {
    flags.resumable = true;
    flags.mobile = mobile;
    await login();
    expect(commands.find((c) => c.kind === "auth")).toMatchObject({ quality: "auto" });
    if (mobile) {
      fireEvent.click(slot("mobile-more-trigger"));
      const group = slot("mobile-quality");
      expect(group).toHaveClass("grid-cols-4");
      const choices = within(group).getAllByRole("button");
      expect(choices.map((b) => b.textContent)).toEqual(["自动", "高清", "均衡", "流畅"]);
      fireEvent.click(choices[2]);
    } else {
      expect(slot("quality-select")).toHaveTextContent("自动");
      fireEvent.click(slot("quality-select"));
      const choices = await screen.findAllByRole("option");
      expect(choices.map((o) => o.textContent)).toEqual([
        "自动随网络调节",
        "高清画面最清晰",
        "均衡画质与流畅平衡",
        "流畅更省流量",
      ]);
      fireEvent.click(choices[2]);
    }
    expect(commands.at(-1)).toEqual({ kind: "quality", leaseId: "one", quality: "balanced" });
  });
  it("authenticates at the selected quality on re-login and after disconnect and reload", async () => {
    const view = page();
    await submitLogin();
    fireEvent.click(slot("scale-toggle"));
    fireEvent.click(slot("quality-select"));
    fireEvent.click(await screen.findByRole("option", { name: /高清/ }));
    await waitFor(() => expect(slot("quality-select")).toHaveTextContent("高清"));

    emit({ kind: "closed", code: "expired" });
    await submitLogin();
    expect(slot("quality-select")).toHaveTextContent("高清");
    fireEvent.click(slot("disconnect"));
    expect(useRemoteDesktopStore.getState().byProxyId.mac).toBeUndefined();
    view.unmount();

    await login();
    expect(commands.filter((a) => a.kind === "auth").map((a) => a.quality)).toEqual([
      "auto",
      "hd",
      "hd",
    ]);
    expect(commands.filter((a) => a.kind === "quality")).toHaveLength(1);
    expect(slot("quality-select")).toHaveTextContent("高清");
    expect(slot("scale-toggle")).toHaveTextContent("1:1 原始");
  });
  it("restores direct touch on the first mobile picture after a reload", async () => {
    flags.mobile = true;
    const view = page();
    await submitLogin();
    fireEvent.click(slot("mode-toggle"));
    expect(slot("mobile-stage")).toHaveAttribute("data-touch-mode", "direct");
    view.unmount();
    useRemoteDesktopStore.setState({ byProxyId: {} });
    await login();
    expect(slot("mobile-stage")).toHaveAttribute("data-touch-mode", "direct");
  });
  it("keeps the last confirmed preferences when a quality change is refused", async () => {
    const saved = JSON.stringify({ quality: "hd", scaleMode: "fit", touchMode: "direct" });
    localStorage.setItem(desktopPreferences, saved);
    await login();
    fireEvent.click(slot("quality-select"));
    const smooth = await screen.findByRole("option", { name: /^流畅/ });
    request.mockResolvedValueOnce({ kind: "error", code: "forbidden" });
    fireEvent.click(smooth);
    await waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(commands.at(-1)).toMatchObject({ kind: "quality", quality: "smooth" });
    expect(slot("quality-select")).toHaveTextContent("高清");
    expect(localStorage.getItem(desktopPreferences)).toBe(saved);
  });
  it("distinguishes transient refusals, blur and authoritative control revocation", async () => {
    await login();
    request.mockResolvedValueOnce({ kind: "error", code: "forbidden" });
    fireEvent.keyDown(slot("keyboard-proxy"), { key: "a", code: "KeyA" });
    request.mockResolvedValueOnce({ kind: "error", code: "timeout" });
    await act(async () => fireEvent(window, new Event("blur")));
    expect(warn).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
    expect(inputs().filter((i) => i.kind === "release")).toHaveLength(2);
    emit({ kind: "control", controller: false, grantEpoch: 2 });
    emit({ kind: "control", controller: false, grantEpoch: 2 });
    expect(toast.info).toHaveBeenCalledExactlyOnceWith("桌面控制权已变更");
  });
  it("reports uncertain user input once without blaming a control change or replaying it", async () => {
    flags.resumable = true;
    await login();
    request.mockResolvedValueOnce({ kind: "error", code: "timeout" });
    await act(async () => fireEvent.keyDown(slot("keyboard-proxy"), { key: "a", code: "KeyA" }));
    expect(warn).toHaveBeenCalledExactlyOnceWith("未能确认输入，请检查远程画面");
    expect(inputs().filter((i) => i.kind === "key")).toHaveLength(1);
    expect(toast.info).not.toHaveBeenCalled();
  });
  it("parks one surface and restores sync only after foreground proof, never showing auth", async () => {
    flags.resumable = true;
    localStorage.setItem(preference, "1");
    await login();
    await waitFor(() => expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "true"));
    const canvas = slot("canvas");
    visibilityChange("hidden");
    expect(canvas.style.visibility).toBe("hidden");
    expect(slot("canvas")).toBeNull();
    expect(stop).not.toHaveBeenCalled();
    expect(commands.at(-1)).toMatchObject({ kind: "background", revision: 1 });
    emit({ kind: "control", controller: false, grantEpoch: 2 });
    expect(toast.info).not.toHaveBeenCalled();
    visibilityChange("visible");
    expect(slot("password-input")).toBeNull();
    expect(slot("reconnecting-overlay")).toBeNull();
    expect(slot("canvas")).toBe(canvas);
    expect(canvas.style.visibility).toBe("hidden");
    await waitFor(() => expect(slot("page").dataset.status).toBe("streaming"));
    expect(canvas.style.visibility).toBe("");
    expect(document.activeElement).toBe(slot("keyboard-proxy"));
    expect(syncs().at(-1)).toMatchObject({ enabled: true, grantEpoch: 3 });
    expect(commands).toContainEqual(
      expect.objectContaining({
        kind: "foreground",
        revision: 2,
        continuity: { source: "p2p", displayGeneration: 1, locked: false, first: 2, sequence: 3 },
      }),
    );
    expect(stop).not.toHaveBeenCalled();
  });
  it("keeps the bound media element across route unmounts and handles pagehide away from the desktop", async () => {
    flags.resumable = true;
    const view = page(true);
    await submitLogin();
    const canvas = slot("canvas");
    view.route(false);
    expect(slot("page")).toBeNull();
    expect(canvas.isConnected).toBe(true);
    expect(canvas.closest('[aria-hidden="true"]')).toBeTruthy();
    expect(canvas.style.visibility).toBe("hidden");
    expect(commands.at(-1)).toMatchObject({ kind: "background", revision: 1 });
    expect(stop).not.toHaveBeenCalled();
    view.route(true);
    await waitFor(() => expect(slot("page").dataset.status).toBe("streaming"));
    expect(slot("canvas")).toBe(canvas);
    view.route(false);
    act(() => window.dispatchEvent(new Event("pagehide")));
    expect(commands.at(-1)).toMatchObject({ kind: "background", immediate: true, revision: 4 });
    expect(stop).toHaveBeenCalledOnce();
    expect(syncs()).toHaveLength(0);
    view.unmount();
    expect(canvas.isConnected).toBe(false);
  });
  it("seals a superseded foreground proof before revealing pixels or restoring input", async () => {
    flags.resumable = true;
    await login();
    const canvas = slot("canvas");
    visibilityChange("hidden");
    let resolve!: (value: RemoteDesktopResult) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    visibilityChange("visible");
    await waitFor(() => expect(commands.at(-1)?.kind).toBe("foreground"));
    visibilityChange("hidden");
    const late = {
      ...grant,
      grantEpoch: 3,
      resumable: true,
    } as const;
    await act(async () => resolve(late));
    emit({ kind: "control", controller: true, grantEpoch: 3 });
    expect(slot("page").dataset.status).toBe("paused");
    expect(canvas.style.visibility).toBe("hidden");
    expect(slot("keyboard-proxy")).toBeNull();
    visibilityChange("visible");
    await waitFor(() => expect(slot("page").dataset.status).toBe("streaming"));
    expect(
      commands.filter((action) => action.kind === "foreground").map((a) => a.revision),
    ).toEqual([2, 4]);
    expect(slot("canvas")).toBe(canvas);
    expect(warn).not.toHaveBeenCalled();
  });
  it.each(["freeze", "pagehide", "held", "lock"])(
    "clears a parked stream on %s, hides old paints and delays the cold overlay",
    async (cause) => {
      flags.resumable = true;
      await login();
      const late = paint.getMockImplementation()!;
      visibilityChange("hidden");
      if (cause === "held") emit({ kind: "held", revision: 1 });
      else if (cause === "lock")
        emit({ kind: "display", displayGeneration: 2, locked: true, unicodeInput: "unavailable" });
      else if (cause === "freeze") act(() => document.dispatchEvent(new Event("freeze")));
      else act(() => window.dispatchEvent(new Event("pagehide")));
      expect(stop).toHaveBeenCalledOnce();
      if (cause === "pagehide")
        expect(commands.at(-1)).toMatchObject({ kind: "background", revision: 2, immediate: true });
      vi.useFakeTimers();
      try {
        visibilityChange("visible");
        act(() => late());
        await act(async () => {
          await vi.advanceTimersByTimeAsync(299);
        });
        expect(slot("password-input")).toBeNull();
        expect(slot("reconnecting-overlay")).toBeNull();
        expect(slot("canvas").style.visibility).toBe("hidden");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(slot("reconnecting-overlay")).toBeTruthy();
        act(() => paint());
        expect(slot("canvas").style.visibility).toBe("");
      } finally {
        vi.useRealTimers();
      }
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
    expect(slot("quality-select")).toHaveTextContent("自动");
    fireEvent.click(slot("quality-select"));
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "自动随网络调节",
      "高清画面最清晰",
      "均衡画质与流畅平衡",
      "流畅更省流量",
    ]);
  });

  it("keeps 1:1 at the source dimensions across quality changes", async () => {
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
    const source = {
      displayGeneration: 1,
      activeDisplayId: "all",
      sourceWidth: 2560,
      sourceHeight: 1440,
    };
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
    emit({
      kind: "size",
      displayGeneration: 1,
      activeDisplayId: "all",
      width: 720,
      height: 1280,
      sourceWidth: 1080,
      sourceHeight: 1920,
    });
    expect(frame).toHaveStyle({ width: "1080px", height: "1920px" });
    fireEvent.click(slot("scale-toggle"));
    expect(frame).not.toHaveClass("m-auto");
    expect(frame.style.height).toBe("");
    emit({ kind: "closed", code: "disconnected" });
    expect(desktop().sourceResolution).toBeNull();
  });

  it("keeps the sidebar connected while the desktop is paused in the background", async () => {
    flags.resumable = true;
    page(true);
    await submitLogin();
    visibilityChange("hidden");
    expect(slot("row")).toHaveAttribute("data-status", "paused");
    expect(slot("row-select").textContent).toBe("Mac屏幕共享已连接");
    expect(within(slot("row")).getByRole("status")).toHaveAccessibleName("远程桌面状态：已连接");
  });

  it.each(["expired", "disconnected"] as const)(
    "retains the waiting entry after a background %s, until explicit disconnect",
    async (code) => {
      flags.multi = flags.resumable = true;
      const view = page(true);
      await submitLogin();
      view.route(false);
      emit({ kind: "closed", code });
      expect(stop).toHaveBeenCalledOnce();
      expect(slot("row-select")).toHaveTextContent("等待验证");
      expect(useRemoteDesktopStore.getState().byProxyId.mac).toMatchObject({
        status: "auth",
        username: "testuser",
        authError: expect.stringMatching(/重新验证/),
        displays: [],
        activeDisplayId: "all",
        locked: false,
        sourceResolution: null,
        controlMode: "view_only",
        clipboardSync: false,
      });
      view.route(true);
      await waitFor(() => expect(slot("auth-error")).toHaveTextContent("重新验证"));
      view.route(false);
      fireEvent.keyDown(slot("row-menu-trigger"), { key: "Enter" });
      fireEvent.click(await screen.findByText("断开连接"));
      expect(slot("row")).toBeNull();
      expect(useRemoteDesktopStore.getState().byProxyId).toEqual({});
    },
  );
  it("retires the old binding in the background without deleting the row or creating rows for idle bindings", async () => {
    flags.multi = flags.resumable = true;
    const view = page(true);
    await submitLogin();
    const canvas = slot("canvas");
    view.route(false);
    view.route(false, "rebound");
    expect(commands.filter((a) => a.kind === "disconnect")).toEqual([
      { kind: "disconnect", leaseId: "one" },
    ]);
    expect(stop).toHaveBeenCalledOnce();
    expect(canvas.isConnected).toBe(false);
    expect(slot("row-select")).toHaveTextContent("等待验证");
    expect(useRemoteDesktopStore.getState().byProxyId.mac).toMatchObject({
      status: "auth",
      displays: [],
      clipboardSync: false,
      username: "testuser",
    });
    act(() => useRemoteDesktopStore.getState().disconnect("mac"));
    view.route(false, "empty");
    expect(useRemoteDesktopStore.getState().byProxyId).toEqual({});
    act(() => {
      useRemoteDesktopStore.getState().open("mac");
      useRemoteDesktopStore.getState().update("mac", { status: "idle" });
    });
    view.route(false, "other");
    expect(useRemoteDesktopStore.getState().byProxyId.mac?.status).toBe("idle");
    expect(slot("row")).toBeNull();
  });
  it("keeps an expired background desktop addressable when its local holding deadline passes", async () => {
    flags.resumable = true;
    const view = page(true);
    await submitLogin();
    vi.useFakeTimers();
    try {
      view.route(false);
      await act(async () => vi.advanceTimersByTimeAsync(17 * 60_000));
      expect(commands.at(-1)).toMatchObject({ kind: "disconnect", leaseId: "one" });
      expect(slot("row")).toHaveAttribute("data-status", "auth");
      expect(useRemoteDesktopStore.getState().byProxyId.mac?.authError).toContain("登录已过期");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["header", "fullscreen", "mobile"])(
    "exposes only identified displays to the controller in %s",
    async (surface) => {
      flags.multi = true;
      flags.mobile = surface === "mobile";
      await login();
      if (flags.mobile) {
        fireEvent.click(slot("mobile-more-trigger"));
        const choices = within(slot("mobile-displays")).getAllByRole("button");
        expect(choices.map((b) => b.textContent)).toEqual(["显示器 1", "显示器 2"]);
        expect(choices[0]).toHaveAttribute("aria-pressed", "true");
        fireEvent.click(choices[1]);
      } else {
        if (surface === "fullscreen") fireEvent.click(slot("fullscreen-trigger"));
        expect(slot("display-select")).toHaveTextContent("显示器 1");
        fireEvent.click(slot("display-select"));
        const options = await screen.findAllByRole("option");
        expect(options.map((o) => o.textContent)).toEqual(["显示器 1", "显示器 2"]);
        fireEvent.click(options[1]);
      }
      const displayId = "7";
      expect(commands).toContainEqual({
        kind: "select_display",
        leaseId: "one",
        grantEpoch: 1,
        displayGeneration: 1,
        displayId,
      });
      const session = () => useRemoteDesktopStore.getState().byProxyId.mac!;
      expect(session().activeDisplayId).toBe("42");
      act(() => paint());
      emit({ kind: "displays", displayGeneration: 1, displays: panels, activeDisplayId: "42" });
      const canvas = slot("canvas");
      emit({ kind: "display", locked: false, displayGeneration: 2, unicodeInput: "ready" });
      expect(canvas.style.visibility).toBe("hidden");
      expect(slot("reconnecting-overlay")).toBeNull();
      if (flags.mobile) {
        expect(slot("keyboard-trigger")).toBeNull();
        fireEvent.keyDown(slot("keyboard-proxy"), { key: "Enter" });
        expect(inputs().some((input) => input.kind === "key")).toBe(false);
      } else expect(slot("keyboard-proxy")).toBeNull();
      expect(stop).toHaveBeenCalledOnce();
      emit({
        kind: "displays",
        displayGeneration: 2,
        displays: panels,
        activeDisplayId: displayId,
      });
      emit({ kind: "displays", displayGeneration: 1, displays: panels, activeDisplayId: "42" });
      emit({
        kind: "size",
        displayGeneration: 1,
        activeDisplayId: "42",
        sourceWidth: 1920,
        sourceHeight: 1080,
        width: 1280,
        height: 720,
      });
      expect(session().activeDisplayId).toBe(displayId);
      expect(session().switchingDisplay).toBe(true);
      expect(await screen.findByText("正在切换显示器")).toBeInTheDocument();
      expect(session().sourceResolution?.width).not.toBe(1920);
      act(() => paint());
      if (!flags.mobile) {
        expect(slot("display-select")).toHaveTextContent("显示器 2");
        emit({ kind: "control", controller: false, grantEpoch: 2 });
        expect(slot("display-select")).toBeDisabled();
      }
      emit({ kind: "display", locked: false, displayGeneration: 3, unicodeInput: "ready" });
      emit({ kind: "displays", displayGeneration: 3, displays: [], activeDisplayId: "all" });
      expect(session().switchingDisplay).toBe(false);
      act(() => paint());
      expect(slot("display-select")).toBeNull();
      if (flags.mobile) {
        fireEvent.click(slot("mobile-more-trigger"));
        expect(slot("mobile-displays")).toBeNull();
      }
    },
  );
  it("hides display controls until an eligible display list exists", async () => {
    await login();
    expect(slot("display-select")).toBeNull();
    emit({ kind: "displays", displayGeneration: 1, displays: panels, activeDisplayId: "42" });
    expect(slot("display-select")).toBeEnabled();
    emit({ kind: "display", locked: true, displayGeneration: 2, unicodeInput: "unavailable" });
    act(() => paint());
    expect(slot("display-select")).toBeDisabled();
  });
  it.each([false, true])(
    "keeps nine shortcuts on phones and six in the PC menu without dead Force Quit (mobile=%s)",
    async (mobile) => {
      flags.mobile = mobile;
      await login();
      fireEvent.click(slot(mobile ? "mobile-shortcuts-trigger" : "shortcuts-trigger"));
      const shortcuts = within(slot(mobile ? "mobile-shortcuts-sheet" : "shortcuts-popover"));
      const expectKeys = ["⌘ Tab", "⌘ Space", "⌃ ↑", "Esc", "⌘ W", "⌃ ⌘ Q"];
      for (const key of expectKeys) expect(shortcuts.getByText(key)).toBeTruthy();
      expect(shortcuts.queryByText("⌘ ⌥ Esc")).toBeNull();
      for (const key of ["⌘ C", "⌘ V", "⌘ A"])
        expect(Boolean(shortcuts.queryByText(key))).toBe(mobile);
      if (!mobile) expect(shortcuts.queryByText("常用编辑")).toBeNull();
      fireEvent.click(shortcuts.getByText(mobile ? "⌘ C" : "⌘ W"));
      expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffeb, mobile ? 99 : 119] });
    },
  );
  it("uses Super for Command in the ⌃ ⌘ Q lock shortcut", async () => {
    await login();
    fireEvent.click(slot("shortcuts-trigger"));
    fireEvent.click(within(slot("shortcuts-popover")).getByText("⌃ ⌘ Q"));
    expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffe3, 0xffeb, 113] });
  });
  it("keeps mobile sticky Command and Option distinct and clears them after one key", async () => {
    flags.mobile = true;
    await login();
    fireEvent.click(slot("keyboard-trigger"));
    fireEvent.click(slot("mod-cmd"));
    fireEvent.click(slot("mod-alt"));
    const esc = within(slot("mobile-keyboard")).getByText("Esc");
    fireEvent.click(esc);
    fireEvent.click(esc);
    expect(inputs()).toEqual([
      { kind: "shortcut", keys: [0xffe9, 0xffeb, 0xff1b] },
      { kind: "shortcut", keys: [0xff1b] },
    ]);
  });
  it("exposes Shift on macOS phones and dispatches Ctrl+Cmd+Shift chords even under Chinese IME or iOS double-space", async () => {
    flags.mobile = true;
    await login();
    fireEvent.click(slot("keyboard-trigger"));
    const proxy = slot("keyboard-proxy");

    // 1) Ctrl + Cmd + Shift + 4 -> shifted macOS keysym '$' (36)
    fireEvent.click(slot("mod-ctrl"));
    fireEvent.click(slot("mod-cmd"));
    fireEvent.click(slot("mod-shift"));
    expect(slot("mod-shift")).toHaveAttribute("aria-pressed", "true");
    fireEvent.input(proxy, { target: { value: " 4" } });
    expect(slot("mod-shift")).toHaveAttribute("aria-pressed", "false");

    // 2) Ctrl + Cmd + Shift + p while Chinese Pinyin IME starts composition -> immediate 'P' (80), keyboard stays open
    fireEvent.click(slot("mod-ctrl"));
    fireEvent.click(slot("mod-cmd"));
    fireEvent.click(slot("mod-shift"));
    fireEvent.compositionStart(proxy);
    fireEvent.input(proxy, { isComposing: true, data: "p", target: { value: " p" } });
    fireEvent.compositionEnd(proxy, { data: "p" });
    expect(slot("mobile-keyboard")).toBeTruthy();

    // 3) Cmd + Chinese fullwidth comma '，' -> Cmd + ',' (44), and Ctrl + Cmd + Shift + iOS ". " -> Space (32)
    fireEvent.click(slot("mod-cmd"));
    fireEvent.input(proxy, { target: { value: " ，" } });
    fireEvent.click(slot("mod-ctrl"));
    fireEvent.click(slot("mod-cmd"));
    fireEvent.click(slot("mod-shift"));
    fireEvent.input(proxy, { target: { value: ". " } });

    expect(inputs()).toEqual([
      { kind: "shortcut", keys: [0xffe3, 0xffe1, 0xffeb, 36] },
      { kind: "shortcut", keys: [0xffe3, 0xffe1, 0xffeb, 80] },
      { kind: "shortcut", keys: [0xffeb, 44] },
      { kind: "shortcut", keys: [0xffe3, 0xffe1, 0xffeb, 32] },
    ]);
  });
  it("keeps the clipboard switch accessible in both desktop toolbars", async () => {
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
  it.each([false, true])(
    "keeps keyboard focus and the current edit across Relay to direct handoff (mobile=%s)",
    async (mobile) => {
      flags.mobile = mobile;
      page();
      await waitForPicture();
      act(() => paint("relay"));
      if (mobile) fireEvent.click(slot("keyboard-trigger"));
      else await act(async () => fireEvent.click(slot("clipboard-sync")));
      const proxy = slot("keyboard-proxy");
      act(() => proxy.focus());
      fireEvent.compositionStart(proxy);
      act(() => paint("p2p"));
      expect(slot("keyboard-proxy")).toBe(proxy);
      expect(document.activeElement).toBe(proxy);
      expect(slot("reconnecting-overlay")).toBeNull();
      if (!mobile) expect(slot("clipboard-sync")).toHaveAttribute("aria-checked", "true");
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
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      await login();
      if (sync) await act(async () => fireEvent.click(slot("clipboard-sync")));
      const proxy = slot("keyboard-proxy");
      const symbols = new Map([
        ["Meta", 0xffeb],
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
      const downs = [...modifiers.map((key) => symbols.get(key)), event.key.charCodeAt(0)].map(
        (keysym) => ({
          kind: "key",
          keysym,
          down: true,
        }),
      );
      const up = { kind: "key", keysym: event.key.charCodeAt(0), down: false };
      expect(inputs()).toEqual(event.metaKey ? [...downs, up] : downs);
      fireEvent.keyUp(proxy, event);
      expect(inputs()).toEqual([...downs, up]);
      expect(inputs().at(-1)).toEqual({
        kind: "key",
        keysym: event.key.charCodeAt(0),
        down: false,
      });
    },
  );
  it("resolves physical Command chords under an IME and pairs missing macOS keyups", async () => {
    await login();
    const proxy = slot("keyboard-proxy");
    const shortcut = { key: "Process", keyCode: 229, metaKey: true, isComposing: true };
    fireEvent.compositionStart(proxy);
    expect(fireEvent.keyDown(proxy, { ...shortcut, code: "KeyA" })).toBe(true);
    fireEvent.compositionEnd(proxy, { data: "" });
    expect(inputs()).toHaveLength(0);
    for (const code of [
      "KeyA",
      "KeyC",
      "KeyF",
      "KeyS",
      "KeyZ",
      "KeyX",
      "KeyK",
      "KeyP",
      "Digit1",
      "BracketLeft",
      "F5",
    ]) {
      expect(fireEvent.keyDown(proxy, { ...shortcut, code })).toBe(false);
    }
    fireEvent.keyUp(proxy, { key: "a", code: "KeyA", metaKey: true });
    fireEvent.keyUp(proxy, { key: "Meta", code: "MetaRight" });
    const key = (keysym: number, down: boolean) => ({ kind: "key", keysym, down });
    expect(inputs()).toEqual([
      key(0xffeb, true),
      ...[97, 99, 102, 115, 122, 120, 107, 112, 49, 91, 0xffc2].flatMap((symbol) => [
        key(symbol, true),
        key(symbol, false),
      ]),
      key(0xffeb, false),
    ]);
  });
  it("reconciles missing modifiers without intercepting AltGraph or an active composition", async () => {
    await login();
    const proxy = slot("keyboard-proxy");
    expect(fireEvent.keyDown(proxy, { key: "Process", code: "KeyF", keyCode: 229 })).toBe(true);
    expect(
      fireEvent.keyDown(proxy, { key: "AltGraph", code: "AltRight", ctrlKey: true, altKey: true }),
    ).toBe(true);
    expect(
      fireEvent.keyDown(proxy, {
        key: "。",
        code: "Period",
        ctrlKey: true,
        altKey: true,
        shiftKey: true,
      }),
    ).toBe(false);
    fireEvent.keyUp(proxy, { key: "Process", code: "Period" });
    fireEvent.keyDown(proxy, { key: "a", code: "KeyA" });
    expect(inputs()).toEqual([
      ...[0xffe3, 0xffe9, 0xffe1, 62].map((keysym) => ({ kind: "key", keysym, down: true })),
      ...[62, 0xffe3, 0xffe9, 0xffe1].map((keysym) => ({ kind: "key", keysym, down: false })),
      { kind: "key", keysym: 97, down: true },
    ]);
  });
  it("restores Command after native paste even while the user holds it down", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await login();
    await act(async () => fireEvent.click(slot("clipboard-sync")));
    const proxy = slot("keyboard-proxy");
    fireEvent.keyDown(proxy, { key: "Meta", code: "MetaLeft", metaKey: true });
    expect(
      fireEvent.keyDown(proxy, { key: "Process", keyCode: 229, code: "KeyV", metaKey: true }),
    ).toBe(true);
    paste(proxy, "local");
    fireEvent.keyDown(proxy, { key: "Process", keyCode: 229, code: "KeyA", metaKey: true });
    fireEvent.keyUp(proxy, { key: "Meta", code: "MetaLeft" });
    expect(inputs().slice(-5)).toEqual([
      { kind: "text", text: "local", clipboard: true, syncId: 1 },
      { kind: "key", keysym: 0xffeb, down: true },
      { kind: "key", keysym: 97, down: true },
      { kind: "key", keysym: 97, down: false },
      { kind: "key", keysym: 0xffeb, down: false },
    ]);
  });
  it("returns focus after toolbar actions and menus but respects an independent local editor", async () => {
    await login();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const proxy = slot("keyboard-proxy");
    expect(document.activeElement).toBe(proxy);
    for (const name of [
      "scale-toggle",
      "clipboard-sync",
      "fullscreen-trigger",
      "fullscreen-pin",
      "exit-fullscreen",
    ]) {
      const button = slot(name);
      act(() => button.focus());
      await act(async () => fireEvent.click(button));
      expect(document.activeElement).toBe(proxy);
    }
    act(() => slot("quality-select").focus());
    fireEvent.click(slot("quality-select"));
    fireEvent.click((await screen.findAllByRole("option"))[0]);
    await waitFor(() => expect(document.activeElement).toBe(proxy));
    act(() => slot("shortcuts-trigger").focus());
    fireEvent.click(slot("shortcuts-trigger"));
    fireEvent.click(slot("shortcut-cmd-tab"));
    await waitFor(() => expect(document.activeElement).toBe(proxy));
    const editor = document.createElement("input");
    document.body.append(editor);
    try {
      act(() => editor.focus());
      act(() => reconnecting());
      act(() => paint());
      expect(document.activeElement).toBe(editor);
    } finally {
      editor.remove();
    }
  });

  describe("native Keyboard Lock", () => {
    const lock = vi.fn<(codes: string[]) => Promise<void>>();
    const unlock = vi.fn();
    let element: Element | null;
    beforeEach(() => {
      element = null;
      lock.mockReset().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "keyboard", { configurable: true, value: { lock, unlock } });
      Object.defineProperty(document, "fullscreenElement", {
        configurable: true,
        get: () => element,
      });
    });
    afterEach(() => {
      Reflect.deleteProperty(navigator, "keyboard");
      Reflect.deleteProperty(document, "fullscreenElement");
    });
    async function enter() {
      await login();
      fireEvent.click(slot("fullscreen-trigger"));
      expect(lock).not.toHaveBeenCalled();
      element = slot("page");
      await act(async () => fireEvent(document, new Event("fullscreenchange")));
      expect(lock).toHaveBeenCalledWith(["KeyW", "KeyT", "KeyN", "KeyR", "KeyL", "Escape"]);
    }
    it("forwards Escape only after native lock and releases on blur, exit and control revocation", async () => {
      await enter();
      const proxy = slot("keyboard-proxy");
      fireEvent.keyDown(proxy, { key: "Escape", code: "Escape" });
      fireEvent.keyUp(proxy, { key: "Escape", code: "Escape" });
      expect(inputs()).toEqual([
        { kind: "key", keysym: 0xff1b, down: true },
        { kind: "key", keysym: 0xff1b, down: false },
      ]);
      expect(slot("fullscreen-bar")).toBeTruthy();
      fireEvent(window, new Event("blur"));
      expect(unlock).toHaveBeenCalledTimes(1);
      await act(async () => fireEvent(window, new Event("focus")));
      expect(lock).toHaveBeenCalledTimes(2);
      element = null;
      fireEvent(document, new Event("fullscreenchange"));
      expect(unlock).toHaveBeenCalledTimes(2);
      expect(slot("fullscreen-bar")).toBeNull();
      element = slot("page");
      fireEvent.click(slot("fullscreen-trigger"));
      expect(lock).toHaveBeenCalledTimes(3);
      emit({ kind: "control", controller: false, grantEpoch: 2 });
      expect(unlock).toHaveBeenCalledTimes(3);
      expect(slot("keyboard-proxy")).toBeNull();
    });
    it("keeps native menus in the fullscreen tree and stops locking on hide", async () => {
      flags.resumable = true;
      await enter();
      fireEvent.click(slot("shortcuts-trigger"));
      expect(slot("page")).toContainElement(slot("shortcuts-popover"));
      fireEvent.click(slot("shortcut-cmd-tab"));
      await waitFor(() => expect(document.activeElement).toBe(slot("keyboard-proxy")));
      unlock.mockClear();
      visibilityChange("hidden");
      expect(unlock).toHaveBeenCalledOnce();
    });
    it.each(["denied", "unsupported", "late"])(
      "preserves the fullscreen exit fallback when lock is %s",
      async (mode) => {
        let settle = () => {};
        lock.mockImplementation(() => {
          if (mode === "unsupported") throw new Error("unavailable");
          if (mode === "denied") return Promise.reject(new Error("denied"));
          return new Promise<void>((resolve) => {
            settle = resolve;
          });
        });
        await enter();
        fireEvent.keyDown(slot("keyboard-proxy"), { key: "Escape", code: "Escape" });
        await act(async () => settle());
        expect(slot("fullscreen-bar")).toBeNull();
        expect(inputs()).toHaveLength(0);
        if (mode === "late") expect(unlock).toHaveBeenCalledOnce();
      },
    );
  });
  it("keeps Mac Command-C/V on the remote machine until the user explicitly enables sync", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await login();
    const proxy = slot("keyboard-proxy");
    fireEvent.keyDown(proxy, { key: "Meta", code: "MetaLeft" });
    fireEvent.keyDown(proxy, { key: "c", code: "KeyC", metaKey: true });
    fireEvent.keyUp(proxy, { key: "c", code: "KeyC", metaKey: true });
    expect(fireEvent.keyDown(proxy, { key: "v", code: "KeyV", metaKey: true })).toBe(false);
    expect(inputs().filter((i) => i.kind === "key" && i.down)).toEqual(
      [0xffeb, 99, 118].map((keysym) => ({ kind: "key", keysym, down: true })),
    );
    fireEvent.keyUp(proxy, { key: "v", code: "KeyV", metaKey: true });
    fireEvent.keyUp(proxy, { key: "Meta", code: "MetaLeft" });
    await act(async () => fireEvent.click(slot("clipboard-sync")));
    fireEvent.keyDown(proxy, { key: "Meta", code: "MetaLeft" });
    expect(fireEvent.keyDown(proxy, { key: "v", code: "KeyV", metaKey: true })).toBe(true);
    expect(inputs().at(-1)).toEqual({ kind: "key", keysym: 0xffeb, down: false });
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
    expect(quality).toHaveClass("grid-cols-4");
    const choices = within(quality).getAllByRole("button");
    expect(choices.map((b) => b.textContent)).toEqual(["自动", "高清", "均衡", "流畅"]);
    expect(choices[0]).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(quality).getByRole("button", { name: "流畅" }));
    expect(commands.at(-1)).toEqual({ kind: "quality", leaseId: "one", quality: "smooth" });
    await waitFor(() => expect(slot("mobile-more-sheet")).toBeNull());
    fireEvent.click(slot("mobile-more-trigger"));
    expect(within(slot("mobile-quality")).getByRole("button", { pressed: true })).toHaveTextContent(
      "流畅",
    );
    fireEvent.click(slot("open-gesture-guide"));
    const guide = within(slot("gesture-guide"));
    expect(guide.getByText("长按或双击按住再滑动")).toBeVisible();
    expect(guide.getByText("放大后长按再滑动")).toBeVisible();
    expect(guide.getAllByText("双指滑动")).toHaveLength(2);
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
    expect(within(slot("mobile-quality")).getAllByRole("button")).toHaveLength(4);
  });

  it("requires a desktop login before accepting credentials and rechecks on demand", async () => {
    request.mockResolvedValueOnce({
      kind: "probe",
      platform: "darwin",
      authMethods: ["system_password"],
      state: "desktop_login_required",
      username: "dev",
    });
    page();
    expect(await screen.findByRole("heading", { name: "开发机尚未登录桌面" })).toBeTruthy();
    expect(slot("setup")).toHaveTextContent("请先在 Mac 上登录系统账户，再连接远程桌面。");
    expect(slot("setup-back")).toBeNull();
    expect(screen.queryByPlaceholderText("输入登录密码")).toBeNull();
    expect(commands).toEqual([{ kind: "probe" }]);
    fireEvent.click(slot("recheck"));
    await screen.findByPlaceholderText("输入登录密码");
    expect(commands).toEqual([{ kind: "probe" }, { kind: "probe" }]);
  });
  it("returns to the guide if the Mac logs out between the probe and authentication", async () => {
    page();
    const input = await screen.findByPlaceholderText("输入登录密码");
    await waitFor(() => expect(input).toBeEnabled());
    request.mockResolvedValueOnce({ kind: "error", code: "desktop_login_required" });
    fireEvent.change(input, { target: { value: "test" } });
    fireEvent.click(slot("auth-submit"));
    await screen.findByText("开发机尚未登录桌面");
    expect(slot("setup-back")).toBeNull();
    expect(screen.queryByPlaceholderText("输入登录密码")).toBeNull();
    expect(useRemoteDesktopStore.getState().byProxyId.mac?.authError).toBe(
      "开发机尚未登录桌面，请先在 Mac 上登录账户",
    );
  });
  it("uses the real setup response, rechecks and never activates a query preset", async () => {
    request.mockResolvedValueOnce({
      kind: "probe",
      platform: "darwin",
      authMethods: ["system_password"],
      state: "missing_tools",
      username: "dev",
    });
    page();
    expect(await screen.findByText("xcode-select --install", { selector: "pre" })).toBeTruthy();
    expect(slot("setup")).toHaveTextContent("请在开发机终端执行：");
    expect(slot("setup")).not.toHaveTextContent("辅助功能");
    expect(slot("setup-back")).toBeNull();
    fireEvent.click(slot("recheck"));
    expect(slot("recheck")).toBeDisabled();
    expect(slot("recheck")).toHaveTextContent("正在检测...");
    await screen.findByPlaceholderText("输入登录密码");
    expect(toast.success).toHaveBeenCalledWith("已检测到屏幕共享服务就绪");
    expect(commands.map((c) => c.kind)).toEqual(["probe", "probe"]);
    fireEvent.click(slot("open-guide"));
    const guide = within(slot("setup"));
    expect(guide.getByRole("heading")).toHaveTextContent("开发机未开启屏幕共享");
    const steps = within(guide.getByRole("list")).getAllByRole("listitem");
    expect(steps).toHaveLength(2);
    expect(steps[0]).toHaveTextContent(/打开\s*系统设置\s*通用\s*共享/);
    expect(steps[0].querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(2);
    expect(steps[1]).toHaveTextContent("开启 屏幕共享，并允许账户 testuser 访问");
    expect(steps[1].querySelector("code")).toHaveTextContent("testuser");
    expect(slot("setup")).not.toHaveTextContent("辅助功能");
    expect(slot("setup-back")).toHaveTextContent("返回登录");
    fireEvent.click(slot("setup-back"));
    expect(slot("auth-submit")).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([
    "insecure",
    "setup_required",
    "platform_unsupported",
    "unsupported",
    "unsupported_server",
    "compile_failed",
    "transport",
  ] as const)("never invites a password submission after a %s probe failure", async (code) => {
    request.mockResolvedValueOnce({ kind: "error", code });
    page();
    await waitFor(() => expect(slot("recheck")).toBeTruthy());
    expect(slot("setup-back")).toBeNull();
    expect(slot("password-input")).toBeNull();
    if (code === "setup_required") {
      expect(within(slot("setup")).getAllByRole("listitem")).toHaveLength(2);
      expect(slot("setup")).toHaveTextContent("并允许当前账户访问");
      expect(slot("setup").querySelector("code")).toBeNull();
    } else {
      expect(slot("setup").querySelectorAll("p")).toHaveLength(1);
      expect(slot("setup").querySelector("ol, pre")).toBeNull();
    }
    expect(commands).toEqual([{ kind: "probe" }]);
  });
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
    expect(JSON.stringify(useRemoteDesktopStore.getState())).not.toContain("local-draft");
    expect(useRemoteDesktopStore.getState().byProxyId.mac?.username).toBe("changed-user");
    expect(useRemoteDesktopStore.getState().byProxyId.mac?.status).toBe("auth");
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
    expect(useRemoteDesktopStore.getState().byProxyId.mac?.status).toBe("auth");
  });
  it("does not read local paste data in privacy mode, and never replays cancelled compositions", async () => {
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
    expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffeb, 118] });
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
  it("keeps clipboard opt-in local to the displayed grant, and never pastes stale local text over a new remote copy", async () => {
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
      expectDesktopNotice(slot("copy-notice"), "复制", "收起复制提示");
      expect(slot("copy-notice").textContent).not.toContain("fake-new-copy");
      paste(proxy, "old");
      expect(inputs().at(-1)).toEqual({ kind: "shortcut", keys: [0xffeb, 118] });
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
    flags.resumable = true;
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
    expect(commands.filter((c) => c.kind === "background")).toHaveLength(1);
    expect(commands.filter((c) => c.kind === "foreground")).toHaveLength(0);
    expect(slot("page").dataset.status).toBe("paused");
    expect(slot("canvas")).toBeNull();
    expect(useRemoteDesktopStore.getState().byProxyId.mac?.clipboardSync).toBe(false);
    visibilityChange("visible");
    emit({ kind: "held", revision: 1 });
    await act(async () => finishPause({ kind: "ok" }));
    expect(commands.filter((c) => c.kind === "foreground")).toHaveLength(1);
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
    flags.resumable = true;
    await login();
    visibilityChange("hidden");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + (2 + 15) * 60 * 1000 + 1);
    visibilityChange("visible");
    await waitFor(() => expect(slot("page").dataset.status).toBe("auth"));
    expect(commands.some((a) => a.kind === "foreground")).toBe(false);
    expect(slot("canvas")).toBeNull();
  });
  it("releases all desktop keys on blur without suspending the active picture", async () => {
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
    expect(commands.some((a) => a.kind === "background")).toBe(false);
    expect(inputs().filter((i) => i.kind === "text")).toHaveLength(0);
  });
  describe("mobile desktop gestures", () => {
    const at = (clientX: number, clientY: number) => ({ clientX, clientY });
    const two = (x: number, y: number, gap = 35) => [at(x - gap / 2, y), at(x + gap / 2, y)];
    const start = (...touches: ReturnType<typeof at>[]) =>
      fireEvent.touchStart(slot("gesture-surface"), { touches });
    const move = (...touches: ReturnType<typeof at>[]) =>
      fireEvent.touchMove(slot("gesture-surface"), { touches });
    const end = (...changedTouches: ReturnType<typeof at>[]) =>
      fireEvent.touchEnd(slot("gesture-surface"), { touches: [], changedTouches });
    const cancel = () => fireEvent.touchCancel(slot("gesture-surface"), { touches: [] });
    const point = (buttons: number, x = 0.5, y = 0.5) => ({ kind: "pointer", x, y, buttons });
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    async function mobile(direct = false, precise = true) {
      flags.mobile = true;
      flags.precise = precise;
      await login();
      if (direct) fireEvent.click(slot("mode-toggle"));
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
      const bounds = new DOMRect(20, 50, 320, 200);
      vi.spyOn(slot("mobile-viewport"), "getBoundingClientRect").mockReturnValue(bounds);
      Object.defineProperty(slot("mobile-viewport"), "clientWidth", { value: 320 });
      return vi.spyOn(slot("canvas"), "getBoundingClientRect").mockReturnValue(bounds);
    }
    function zoom() {
      start(...two(180, 150, 60));
      move(...two(180, 150, 120));
      end();
      expect(slot("zoom-badge")).toHaveTextContent("2.0×");
      expect(inputs()).toEqual([]);
    }
    afterEach(() => vi.useRealTimers());
    it("holds the trackpad cursor for a drag, then releases on cancellation", async () => {
      await mobile();
      const vibrate = vi.fn(() => {
        throw new Error("haptics disabled");
      });
      vi.stubGlobal("navigator", { vibrate });
      start(at(40, 80));
      await advance(519);
      expect(inputs()).toEqual([]);
      await advance(1);
      expect(vibrate).toHaveBeenCalledWith(10);
      expect(slot("mobile-cursor")).toHaveAttribute("data-pressed", "true");
      move(at(60, 80));
      cancel();
      end();
      const x = 0.5 + (20 * 2.35) / 320;
      expect(inputs()).toEqual([point(1), point(1, x), point(0, x)]);
      expect(slot("mobile-cursor")).toHaveAttribute("data-pressed", "false");
    });
    it("clicks once on a stationary hold, then moves without pressing on a normal swipe", async () => {
      await mobile();
      start(at(60, 100));
      await advance(520);
      end();
      expect(inputs()).toEqual([point(1), point(0)]);
      start(at(60, 100));
      move(at(80, 100));
      await advance(600);
      end();
      expect(inputs().slice(2)).toEqual([point(0, 0.5 + (20 * 2.35) / 320)]);
    });
    it("does not turn a brief pause-then-slide, slow aiming slide, or distant post-tap swipe into a drag", async () => {
      await mobile();
      // 1) Touch, pause 360ms (< 520ms) while locating cursor, then slide -> pure cursor move
      start(at(60, 100));
      await advance(360);
      expect(slot("mobile-cursor")).toHaveAttribute("data-pressed", "false");
      move(at(80, 100));
      await advance(300);
      end();
      const x1 = 0.5 + (20 * 2.35) / 320;
      expect(inputs()).toEqual([point(0, x1)]);

      // 2) Slow aiming slide crossing 6px before 520ms cancels hold-to-drag immediately
      start(at(80, 100));
      await advance(220);
      move(at(86, 100));
      await advance(400);
      expect(slot("mobile-cursor")).toHaveAttribute("data-pressed", "false");
      end();
      const x2 = x1 + (6 * 1.65) / 320;
      expect(inputs()).toEqual([point(0, x1), point(0, x2)]);

      // 3) Tap to click, then 120ms later touch 36px away and slide -> pure cursor move, not tapDrag
      start(at(80, 100));
      end();
      await advance(120);
      start(at(116, 100));
      move(at(136, 100));
      end();
      const x3 = x2 + (20 * 2.35) / 320;
      expect(inputs()).toEqual([
        point(0, x1),
        point(0, x2),
        point(1, x2),
        point(0, x2),
        point(0, x3),
      ]);
    });
    it("does not drift the cursor on thumb roll during a tap and keeps the SVG arrow tip anchored at (0, 0)", async () => {
      await mobile();
      const cursor = slot("mobile-cursor");
      expect(cursor.getAttribute("viewBox")).toBe("-2 -2 20 24");
      expect(cursor.style.left).toBe("50%");
      expect(cursor.style.top).toBe("50%");
      expect(cursor.style.transformOrigin).toBe("2px 2px");
      expect(cursor.style.transform).toBe("translate(-2px, -2px) scale(1)");

      // Capacitive thumb roll (< 6px) across touchmove and touchend must click dead-on at 0.5, 0.5
      start(at(150, 120));
      move(at(153, 122));
      end(at(154, 123));
      expect(inputs()).toEqual([point(1, 0.5, 0.5), point(0, 0.5, 0.5)]);
      expect(cursor.style.left).toBe("50%");
      expect(cursor.style.top).toBe("50%");

      // Pinch-zooming 2x counter-scales the cursor around its (2px, 2px) tip hotspot so tip stays exact
      start(...two(180, 150, 60));
      move(...two(180, 150, 120));
      end();
      expect(slot("zoom-badge")).toHaveTextContent("2.0×");
      expect(cursor.style.transformOrigin).toBe("2px 2px");
      expect(cursor.style.transform).toBe("translate(-2px, -2px) scale(0.5)");
    });
    it("keeps the second tap still until it presses, then drags by the full distance", async () => {
      await mobile();
      start(at(80, 100));
      end();
      await advance(215);
      start(at(81, 101));
      move(at(85, 101));
      expect(inputs()).toEqual([point(1), point(0)]);
      move(at(91, 101));
      end();
      const x = 0.5 + (10 * 1.65) / 320;
      expect(inputs()).toEqual([point(1), point(0), point(1), point(1, x), point(0, x)]);
    });
    it("keeps an ordinary double click at the original cursor", async () => {
      await mobile();
      start(at(160, 70));
      end();
      start(at(161, 71));
      move(at(164, 70));
      end();
      await advance(500);
      expect(inputs()).toEqual([point(1), point(0), point(1), point(0)]);
    });
    it("drags directly at 1x, including the touchend coordinate beyond the canvas", async () => {
      await mobile(true);
      start(at(100, 100));
      move(at(106, 100));
      expect(inputs()).toEqual([]);
      move(at(180, 150));
      move(at(260, 200));
      end(at(370, 255));
      await advance(600);
      expect(inputs()).toEqual([point(1, 0.25, 0.25), point(1), point(1, 1, 1), point(0, 1, 1)]);
      start(at(5, 100));
      move(at(260, 100));
      end();
      expect(inputs()).toHaveLength(4);
    });
    it("keeps direct taps and a stationary 1x long press distinct from a drag", async () => {
      await mobile(true);
      start(at(180, 150));
      end();
      start(at(100, 100));
      await advance(460);
      move(at(200, 100));
      end();
      expect(inputs()).toEqual([point(1), point(0), point(4, 0.25, 0.25), point(0, 0.25, 0.25)]);
    });
    it("releases a direct drag on cancellation and ignores the trailing lift", async () => {
      await mobile(true);
      start(at(100, 100));
      move(at(180, 150));
      cancel();
      end(at(260, 200));
      await advance(500);
      expect(inputs()).toEqual([point(1, 0.25, 0.25), point(1), point(0)]);
      expect(slot("mobile-cursor")).toHaveAttribute("data-pressed", "false");
    });
    it("releases a held button on a mode switch even after a completed click", async () => {
      await mobile();
      start(at(100, 100));
      end();
      start(at(100, 100));
      await advance(520);
      fireEvent.click(slot("mode-toggle"));
      end();
      await advance(500);
      expect(inputs()).toEqual([point(1), point(0), point(1), { kind: "release" }]);
    });
    it("targets the center for a direct two-finger scroll in the letterbox", async () => {
      await mobile(true);
      start(...two(120, 30));
      move(...two(120, 14, 40));
      end();
      expect(inputs()).toEqual([{ kind: "scroll", x: 0.5, y: 0.5, buttons: 0, dx: 0, dy: 16 }]);
    });
    it("pans a zoomed direct view, but holds to drag in the transformed canvas", async () => {
      const bounds = await mobile(true);
      zoom();
      start(at(100, 110));
      move(at(140, 120));
      await advance(500);
      end();
      expect(inputs()).toEqual([]);
      expect(slot("canvas").parentElement!.style.transform).toContain("translate3d(40px, 10px");
      bounds.mockReturnValue(new DOMRect(-100, -40, 640, 400));
      start(at(60, 60));
      await advance(520);
      expect(slot("mobile-cursor")).toHaveAttribute("data-pressed", "true");
      move(at(220, 160));
      end();
      expect(inputs()).toEqual([point(1, 0.25, 0.25), point(1), point(0)]);
      expect(slot("canvas").parentElement!.style.transform).toContain("translate3d(40px, 10px");
    });
    it("cancels a held drag on the second finger and cannot click again on lift", async () => {
      await mobile();
      start(at(160, 150));
      await advance(520);
      start(...two(180, 150, 40));
      end();
      expect(inputs()).toEqual([point(1), point(0)]);
    });
    it("recovers into two-finger scroll on staggered touchdown and supports anchored wide pinch-out", async () => {
      await mobile(true);
      start(at(120, 150));
      move(at(120, 138));
      await advance(25);
      start(...two(120, 138, 36));
      move(...two(120, 110, 39));
      end();
      expect(inputs()).toEqual([
        point(1, 0.3125, 0.5),
        point(1, 0.3125, 0.44),
        point(0, 0.3125, 0.44),
        { kind: "scroll", x: 0.3125, y: 0.3, buttons: 0, dx: 0, dy: 28 },
      ]);
      start(...two(180, 150, 60));
      move(...two(180, 150, 120));
      end();
      expect(slot("zoom-badge")).toHaveTextContent("2.0×");
      const zoomedCount = inputs().length;
      fireEvent.touchStart(slot("gesture-surface"), {
        touches: [at(100, 150), at(260, 150)],
      });
      fireEvent.touchMove(slot("gesture-surface"), {
        touches: [at(100, 150), at(238, 150)],
      });
      end();
      expect(inputs()).toHaveLength(zoomedCount);
      expect(slot("zoom-badge")).toHaveTextContent("1.7×");
    });
    it("cancels pending holds on blur and a touch-mode change", async () => {
      await mobile();
      start(at(180, 150));
      fireEvent(window, new Event("blur"));
      await advance(450);
      end();
      start(at(180, 150));
      fireEvent.click(slot("mode-toggle"));
      await advance(500);
      end();
      expect(inputs()).toEqual([{ kind: "release" }]);
    });
    describe.each([false, true])("direct=%s", (direct) => {
      it("cancels the single hold on a two-finger tap and sends one right click", async () => {
        await mobile(direct);
        start(at(80, 100));
        await advance(220);
        start(...two(100, 100, 40));
        await advance(140);
        fireEvent.touchEnd(slot("gesture-surface"), { touches: [at(80, 100)] });
        end();
        const pos = direct ? 0.25 : 0.5;
        expect(inputs()).toEqual([point(4, pos, pos), point(0, pos, pos)]);
      });
      it.each([false, true])(
        "scrolls in both natural directions with finger jitter (zoomed=%s)",
        async (zoomed) => {
          await mobile(direct);
          if (zoomed) zoom();
          start(...two(132, 124));
          move(...two(128, 121, 30));
          expect(inputs()).toEqual([]);
          move(...two(100, 100, 40));
          await advance(20);
          move(...two(180, 150, 30));
          end();
          const first = direct ? 0.25 : 0.5;
          expect(inputs()).toEqual([
            { kind: "scroll", x: first, y: first, buttons: 0, dx: 32, dy: 24 },
            { kind: "scroll", x: 0.5, y: 0.5, buttons: 0, dx: -80, dy: -50 },
          ]);
          if (zoomed) expect(slot("zoom-badge")).toHaveTextContent("2.0×");
          else expect(slot("zoom-badge")).toBeNull();
        },
      );
      it("converts the first natural swipe to wheel steps when precision is unavailable", async () => {
        await mobile(direct, false);
        start(...two(180, 90));
        move(...two(180, 84, 39));
        move(...two(180, 62, 30));
        end();
        expect(inputs()).toEqual([expect.objectContaining({ kind: "pointer", wheel: 2 })]);
      });
      it("pinches without emitting scroll and permits a zoomed two-finger right click", async () => {
        await mobile(direct);
        zoom();
        start(...two(180, 150));
        end();
        expect(inputs()).toEqual([point(4), point(0)]);
      });
    });
  });
  describe.each([false, true])("desktop wheel delivery (precise=%s)", (precise) => {
    beforeEach(async () => {
      flags.precise = precise;
      await login();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      vi.spyOn(slot("canvas"), "getBoundingClientRect").mockReturnValue(
        new DOMRect(100, 30, 640, 400),
      );
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const wheel = (dy: number, buttons = 0) =>
      fireEvent.wheel(slot("canvas"), { clientX: 420, clientY: 230, deltaY: dy, buttons });
    function directChannel() {
      const channel = Object.assign(new EventTarget(), {
        readyState: "open",
        send: vi.fn<(data: string) => void>(),
        close: vi.fn(),
      });
      attachInput(channel as unknown as RTCDataChannel);
      return channel;
    }
    it("reads the browser's units first and sends only the granted wire format", () => {
      let modeRead = false;
      const event = new WheelEvent("wheel", { cancelable: true, clientX: 420, clientY: 230 });
      Object.defineProperties(event, {
        deltaMode: {
          get: () => {
            modeRead = true;
            return 1;
          },
        },
        deltaY: { get: () => (modeRead ? 3 : 96) },
        deltaX: { get: () => (modeRead ? -3 : -96) },
      });
      expect(fireEvent(slot("canvas"), event)).toBe(false);
      expect(inputs()).toEqual([
        precise
          ? { kind: "scroll", x: 0.5, y: 0.5, buttons: 0, dx: -96, dy: 96 }
          : { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 4, wheelX: -4 },
      ]);
    });
    it.each([
      [2, 4],
      [4, 2],
    ] as const)(
      "keeps DOM button %i in standard RFB order (%i) before the native boundary",
      (buttons, mask) => {
        wheel(28, buttons);
        const position = { x: 0.5, y: 0.5, buttons: mask };
        expect(inputs()).toEqual([
          { kind: "pointer", ...position },
          precise
            ? { kind: "scroll", ...position, dx: 0, dy: 28 }
            : { kind: "pointer", ...position, wheel: 2 },
        ]);
      },
    );
    it.each(["display", "control"] as const)(
      "clears the queued tail on a %s change",
      async (kind) => {
        wheel(960);
        if (kind === "display")
          emit({ kind, displayGeneration: 2, locked: false, unicodeInput: "ready" });
        else emit({ kind, controller: false, grantEpoch: 2 });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(inputs().filter((i) => i.kind === "pointer" || i.kind === "scroll")).toEqual([
          precise
            ? { kind: "scroll", x: 0.5, y: 0.5, buttons: 0, dx: 0, dy: 480 }
            : { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 24 },
        ]);
      },
    );
    it("expires a wheel waiting behind text without skipping text or key-up", async () => {
      const channel = directChannel();
      const keyboard = slot("keyboard-proxy");
      fireEvent.keyDown(keyboard, { key: "a", code: "KeyA" });
      compose(keyboard, "字");
      wheel(28);
      fireEvent.keyUp(keyboard, { key: "a", code: "KeyA" });
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(channel.send).toHaveBeenCalledOnce();
      expect(inputs()).toHaveLength(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
        channel.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              scope,
              leaseId: "one",
              inputSeq: 1,
              grantEpoch: 1,
              success: true,
            }),
          }),
        );
      });
      expect(inputs()).toEqual([
        { kind: "text", text: "字", clipboard: false },
        { kind: "key", keysym: 97, down: false },
      ]);
      expect(warn).not.toHaveBeenCalled();
    });
    it.each([100, 850])(
      "filters only expired wheel samples on direct fallback after %ims",
      async (ms) => {
        const channel = directChannel();
        wheel(28, 1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(16);
        });
        wheel(28, 0);
        const keyboard = slot("keyboard-proxy");
        fireEvent.keyDown(keyboard, { key: "a", code: "KeyA" });
        fireEvent.keyUp(keyboard, { key: "a", code: "KeyA" });
        await act(() => vi.advanceTimersByTimeAsync(0));
        expect(channel.send).toHaveBeenCalledTimes(6);
        expect(inputs()).toHaveLength(0);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(ms - 16);
          if (ms < 850) channel.dispatchEvent(new Event("close"));
        });
        const direct = channel.send.mock.calls.map(([data]) => JSON.parse(data));
        expect(direct[1].input).toMatchObject(
          precise ? { kind: "scroll", dx: 0, dy: 28 } : { kind: "pointer", wheel: 2 },
        );
        const relayed = commands.filter((a) => a.kind === "input");
        expect(relayed.map((a) => a.inputSeq)).toEqual(
          ms === 100 ? [1, 2, 3, 4, 5, 6] : [1, 3, 5, 6],
        );
        relayed.forEach(({ kind: _kind, leaseId: _lease, ...event }) =>
          expect(event).toEqual(direct[event.inputSeq - 1]),
        );
        expect(warn).not.toHaveBeenCalled();
      },
    );
  });
  describe("desktop pointer edges", () => {
    beforeEach(async () => {
      await login();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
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
      { kind: "key", keysym: 0xffeb, down: true },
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
  it.each([{ preciseScroll: true as const }, { platform: "win32" as const }])(
    "closes the lease if a decrypted claim changes native capabilities %j",
    async (change) => {
      await login();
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
      request.mockResolvedValueOnce({ ...grant, grantEpoch: 3, ...change });
      fireEvent.click(slot("claim-control"));
      await waitFor(() => expect(slot("page").dataset.status).toBe("auth"));
      expect(commands).toContainEqual({ kind: "disconnect", leaseId: "one" });
      expect(slot("canvas")).toBeNull();
    },
  );
  it("hints without reading a mobile paste when sync is off, even after using direct IME input", async () => {
    flags.mobile = true;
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
  it("accepts one mobile paste when sync is on and refuses clipboard access after locking", async () => {
    flags.mobile = true;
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
      expectDesktopNotice(notice, "去开启", "收起辅助功能提示");
      if (!mobile) {
        fireEvent.click(slot("fullscreen-trigger"));
        expect(slot("page")).toContainElement(notice);
        expect(notice).toHaveClass("top-14");
        expect(notice).not.toHaveClass("top-4");
        fireEvent.click(slot("exit-fullscreen"));
        expect(notice).toHaveClass("top-4");
      }
      expect(notice).toHaveTextContent("开启 Mac 辅助功能权限后可直接输入中文");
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
      expect(slot("unicode-notice")).toHaveTextContent(
        "请在系统设置列表中开启「DEV Anywhere Aux」",
      );
      emit({ kind: "unicode_input", displayGeneration: 2, unicodeInput: "ready" });
      expect(toast.info).not.toHaveBeenCalled();
      expect(slot("unicode-notice")).not.toBeNull();
      emit({ kind: "unicode_input", displayGeneration: 1, unicodeInput: "ready" });
      expect(slot("unicode-notice")).toBeNull();
      emit({ kind: "unicode_input", displayGeneration: 1, unicodeInput: "ready" });
      expect(toast.info).toHaveBeenCalledExactlyOnceWith("已开启中文输入权限");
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
      flags.resumable = true;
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
  it("keeps ASCII typing available when native Unicode input is unavailable", async () => {
    flags.unicodeInput = "unavailable";
    await login();
    const proxy = slot("keyboard-proxy");
    compose(proxy, "abc");
    compose(proxy, "文字");
    expect(warn).toHaveBeenCalledWith("开发机暂不支持直接输入中文");
    expect(inputs()).toEqual([{ kind: "text", text: "abc", clipboard: false }]);
    expect(commands.at(-1)).toMatchObject({ kind: "input", displayGeneration: 1 });
    expect(syncs()).toHaveLength(0);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("remembers only explicit switches per proxy and restores once after each new live grant", async () => {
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
    flags.resumable = true;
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
      expect(commands.at(-1)?.kind).toBe(resumable ? "background" : "disconnect");
      act(() => window.dispatchEvent(new Event("pageshow")));
      await waitFor(() =>
        expect(commands.some((a) => a.kind === (resumable ? "foreground" : "probe"))).toBe(true),
      );
      if (!resumable) expect(commands.filter((c) => c.kind === "probe")).toHaveLength(2);
    },
  );
});
