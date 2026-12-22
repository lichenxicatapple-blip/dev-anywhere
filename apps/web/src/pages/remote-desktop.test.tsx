import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { it, describe, expect, beforeEach, afterEach, vi } from "vitest";
import type { RemoteDesktopAction, RemoteDesktopResult } from "@dev-anywhere/shared";
import type { InboundMessage } from "@/services/relay-client";
import { useAppStore } from "@/stores/app-store";
import { useRemoteDesktopStore } from "@/stores/remote-desktop-store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { RemoteDesktopBinding } from "@/components/remote-desktop/remote-desktop-binding";
import { RemoteDesktopSection } from "@/components/remote-desktop/remote-desktop-row";
import { RemoteDesktopPage } from "./remote-desktop";

const { commands, request, handlers, flags, paint, reconnecting, stop, warn } = vi.hoisted(() => ({
  commands: [] as RemoteDesktopAction[],
  handlers: new Set<(message: InboundMessage) => void>(),
  request: vi.fn<(action: RemoteDesktopAction) => Promise<RemoteDesktopResult>>(),
  flags: { mobile: false, landscape: false, utf8: true, resumable: false },
  paint: vi.fn<(source?: "p2p" | "relay") => void>(),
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
      paint.mockImplementation((source = "p2p") => options.paint(source, 1280, 800));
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
      return { ...grant, utf8: flags.utf8, resumable: flags.resumable };
    return { kind: "ok" };
  });
});
afterEach(() => {
  cleanup();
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
    fireEvent.click(slot("quality-select"));
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "自动随网络调节",
      "高清画面更清晰",
      "流畅更省流量",
    ]);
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
    expect(choices.map((b) => b.textContent)).toEqual(["自动", "高清", "流畅"]);
    expect(choices[0]).toHaveAttribute("aria-pressed", "true");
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
    expect(slot("setup-back")).toBeNull();
    fireEvent.click(slot("recheck"));
    await screen.findByPlaceholderText("输入登录密码");
    expect(commands.map((c) => c.kind)).toEqual(["probe", "probe"]);
    fireEvent.click(slot("open-guide"));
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
    fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft" });
    fireEvent.blur(canvas);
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
  it("asks once per lease, preserves the mobile keyboard and sends each IME commit and multiline paste once", async () => {
    flags.mobile = true;
    await login();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(slot("keyboard-trigger"));
    const proxy = slot("keyboard-proxy");
    expect(document.activeElement).toBe(proxy);
    compose(proxy, "中文");
    expect(screen.getByRole("alertdialog").textContent).toContain("覆盖 Mac 当前剪贴板");
    expect(inputs()).toEqual([]);
    expect(document.activeElement).toBe(proxy);
    const allow = screen.getByRole("button", { name: "允许" });
    expect(fireEvent.pointerDown(allow)).toBe(false);
    fireEvent.click(allow);
    await waitFor(() => expect(inputs()).toHaveLength(1));
    expect(document.activeElement).toBe(proxy);
    expect(slot("mobile-keyboard")).toBeTruthy();
    compose(proxy, "继续");
    paste(proxy, "one\ntwo");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    expect(inputs()).toEqual([
      { kind: "text", text: "中文", clipboard: true },
      { kind: "text", text: "继续", clipboard: true },
      { kind: "text", text: "one\ntwo", clipboard: true },
    ]);
    expect(document.body.textContent).not.toContain("one\ntwo");
    visibilityChange("hidden");
    expect(commands.at(-1)?.kind).toBe("disconnect");
    visibilityChange("visible");
    await submitLogin();
    paste(slot("keyboard-proxy"), "unapproved");
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(document.body.textContent).not.toContain("unapproved");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(inputs()).toHaveLength(3);
  });
  it("does not prompt for direct typing, refuses a canceled paste and cancels pending consent on control loss", async () => {
    flags.mobile = true;
    await login();
    const proxy = slot("keyboard-proxy");
    fireEvent.input(proxy, { target: { value: " hello" } });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(inputs()).toEqual([{ kind: "text", text: "hello", clipboard: false }]);
    paste(proxy, "unapproved");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    paste(proxy, "pending");
    const allow = screen.getByRole("button", { name: "允许" });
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
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(allow);
    expect(inputs()).toHaveLength(1);
  });
  it("shares consent between the desktop text popover and paste without disclosing the text in the prompt", async () => {
    await login();
    fireEvent.click(slot("text-trigger"));
    fireEvent.change(await screen.findByPlaceholderText("输入或粘贴文本..."), {
      target: { value: "第一行\n第二行" },
    });
    fireEvent.click(slot("text-submit"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).not.toContain("第一行");
    const sent = () => inputs().filter((input) => input.kind === "text");
    expect(sent()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    paste(slot("canvas"), "second paste");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent()).toEqual([
      { kind: "text", text: "第一行\n第二行", clipboard: true },
      { kind: "text", text: "second paste", clipboard: true },
    ]);
  });
  it("releases held input while awaiting consent; Escape drops the paste", async () => {
    await login();
    const canvas = slot("canvas");
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 400));
    fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft" });
    fireEvent(canvas, new MouseEvent("pointerdown", { bubbles: true, buttons: 1 }));
    paste(canvas, "pending");
    expect(inputs()).toContainEqual({ kind: "release" });
    fireEvent(canvas, new MouseEvent("pointerup", { bubbles: true, buttons: 0 }));
    expect(inputs().at(-1)).toMatchObject({ kind: "pointer", buttons: 0 });
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(inputs().some((input) => input.kind === "text")).toBe(false);
  });
  it("confirms inside the fullscreen subtree and never submits a stale paste after lock", async () => {
    await login();
    const pageEl = slot("page");
    const descriptor = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: pageEl });
    try {
      paste(slot("canvas"), "fixture-paste");
      const prompt = screen.getByRole("alertdialog");
      expect(pageEl.contains(prompt)).toBe(true);
      expect(prompt.textContent).not.toContain("fixture-paste");
      expect(document.activeElement?.textContent).toBe("取消");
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
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(slot("auth-error").textContent).toContain("锁屏");
      expect(inputs().some((input) => input.kind === "text")).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(document, "fullscreenElement", descriptor);
      else Reflect.deleteProperty(document, "fullscreenElement");
    }
  });
  it("reports unsupported Unicode without replacing bytes or reading the system clipboard", async () => {
    flags.mobile = true;
    flags.utf8 = false;
    await login();
    fireEvent.input(slot("keyboard-proxy"), { target: { value: " 中文" } });
    expect(inputs()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Latin-1"));
  });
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
