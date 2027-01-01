import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { uploadFile, toastError, toastInfo, toastLoading, toastSuccess, sendRawSpy, wakeLockState } =
  vi.hoisted(() => ({
    uploadFile: vi.fn(),
    toastError: vi.fn(),
    toastInfo: vi.fn(),
    toastLoading: vi.fn(() => "loading-id"),
    toastSuccess: vi.fn(),
    sendRawSpy: vi.fn(),
    wakeLockState: {
      active: false,
      pending: false,
      supported: true,
      unavailableReason: null as "insecure-context" | "unsupported" | null,
      toggle: vi.fn(async () => undefined),
    },
  }));

const { updateSessionModel, compactSession, encryption } = vi.hoisted(() => ({
  updateSessionModel: vi.fn(),
  compactSession: vi.fn(),
  encryption: { active: true },
}));

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    uploadFile,
    updateSessionModel,
    compactSession,
    get e2eeActive() {
      return encryption.active;
    },
  },
  wsManagerRef: null,
}));

vi.mock("@/components/toast", () => ({
  toast: {
    error: toastError,
    info: toastInfo,
    loading: toastLoading,
    success: toastSuccess,
    dismiss: vi.fn(),
  },
}));

vi.mock("@/lib/ansi-keys", () => ({
  sendRemoteInputRaw: sendRawSpy,
}));

// 路由 / 媒体查询 / store 等的桩
vi.mock("react-router", () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock("@/hooks/use-media-query", () => ({
  useMediaQuery: () => false,
}));
vi.mock("@/hooks/use-screen-wake-lock", () => ({
  useScreenWakeLockScope: () => wakeLockState,
}));
import { useSessionControlsStore } from "@/stores/session-controls-store";
import { createChatMessageHandler } from "@/services/chat-dispatcher";
import { ChatHeader } from "./chat-header";
import { TooltipProvider } from "@/components/ui/tooltip";
import { sessionPreferenceKey, useSessionStore } from "@/stores/session-store";
import { useAppStore } from "@/stores/app-store";
import { useChatStore } from "@/stores/chat-store";
import { EMPTY_SOURCE_CONTROL, useSourceControlStore } from "@/stores/source-control-store";
import { useFileStore } from "@/stores/file-store";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";

describe("ChatHeader PTY upload menu", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    encryption.active = true;
    useSourceControlStore.setState(useSourceControlStore.getInitialState(), true);
    useAppStore.setState({ sidebarCollapsed: false });
    useFileStore.setState({ homePath: "/Users/dev" });
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    useSessionControlsStore.getState().clear();
    updateSessionModel.mockReset();
    compactSession.mockReset();
    uploadFile.mockReset();
    uploadFile.mockResolvedValue({
      sessionId: "s1",
      success: true,
      path: ".dev-anywhere/uploads/s1/notes.txt",
    });
    toastError.mockReset();
    toastSuccess.mockReset();
    toastInfo.mockReset();
    toastLoading.mockReset();
    toastLoading.mockReturnValue("loading-id");
    sendRawSpy.mockReset();
    Object.assign(wakeLockState, {
      active: false,
      pending: false,
      supported: true,
      unavailableReason: null,
    });
    wakeLockState.toggle.mockClear();
    useVoicePilotStore.getState().resetAll();
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "pty",
          provider: "claude",
          state: "idle",
          ptyOwner: "local-terminal",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
      ptyTitles: {},
      ptyGeometryBySessionId: { s1: { cols: 80, rows: 24 } },
      ptyAutoYesBySessionKey: {},
    });
    useAppStore.setState({
      ptyFontSize: 14,
      chatContentFontSize: 14,
      selectedProxyId: "proxy-1",
      connected: true,
      proxyOnline: true,
    });
  });

  // Radix DropdownMenu 用 Portal + pointer events, jsdom 下交互复杂。这里跳过菜单 UI,
  // 直接触发 hidden input 的 change—— input 仍由 ChatHeader 渲染出来 (PTY 模式), 测的是
  // 菜单选完文件后的核心 handler: uploadFile 调用 + "@<path> " 写终端。
  function getUploadInput(container: HTMLElement): HTMLInputElement {
    const input = container.querySelector(
      'input[data-slot="chat-menu-upload-file-input"]',
    ) as HTMLInputElement | null;
    if (!input) throw new Error("hidden upload input not rendered");
    return input;
  }

  it("hides Git on an online, unpaired development connection", () => {
    encryption.active = false;
    const { container } = render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="pty" />);
    expect(container.querySelector('[data-slot="source-control-trigger"]')).toBeNull();
    expect(screen.getByRole("button", { name: "会话操作" })).toBeEnabled();
  });

  it("centers the title between symmetric controls and keeps the Git badge quiet until probed", () => {
    const { container } = render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="json" />);
    const rail = container.querySelector('[data-slot="chat-header-rail"]')!;
    const trigger = screen.getByRole("button", { name: "源代码管理" });
    expect(trigger).toHaveAttribute("data-slot", "source-control-trigger");
    expect(trigger.nextElementSibling).toBe(screen.getByRole("button", { name: "会话操作" }));
    expect(rail).toHaveClass(
      "grid-cols-[2.75rem_minmax(0,1fr)_2.75rem_2.75rem]",
      "md:grid-cols-[5.5rem_minmax(0,1fr)_2.75rem_2.75rem]",
    );
    expect(trigger.textContent).toBe("");
    function status(available: boolean, totalChangedCount: number) {
      act(() =>
        useSourceControlStore.setState({
          bySessionId: {
            s1: {
              ...EMPTY_SOURCE_CONTROL,
              pending: { status: Symbol() },
              status: {
                type: "source_control_status_response",
                requestId: "r",
                sessionId: "s1",
                available,
                totalChangedCount,
                commits: [],
                staged: [],
                unstaged: [],
              },
            },
          },
        }),
      );
    }
    status(true, 0);
    expect(trigger.textContent).toBe("");
    expect(trigger).toHaveAccessibleName("源代码管理");
    status(true, 12);
    expect(trigger.textContent).toBe("12");
    expect(trigger).toHaveAccessibleName("源代码管理，12 个更改");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    status(false, 3);
    expect(screen.queryByRole("button", { name: /^源代码管理/ })).toBeNull();
    expect(rail).toHaveClass("grid-cols-[2.75rem_minmax(0,1fr)_2.75rem]");
  });

  it.each(["json", "pty"] as const)(
    "uses the existing left slot to reopen a collapsed desktop sidebar in %s",
    (mode) => {
      useAppStore.setState({ sidebarCollapsed: true });
      const { container } = render(
        <TooltipProvider>
          <ChatHeader onFind={() => {}} sessionId="s1" mode={mode} />
        </TooltipProvider>,
      );
      const rail = container.querySelector('[data-slot="chat-header-rail"]')!;
      const expand = screen.getByLabelText("展开侧边栏");
      const title = container.querySelector('[data-slot="chat-session-title"]');
      expect(rail.children[0]).toContainElement(expand);
      expect(rail.children[1]).toBe(title);
      expect(expand).toHaveClass("hidden", "md:inline-flex");
      expect(screen.getByLabelText("返回会话列表")).toHaveClass("md:hidden");
      fireEvent.click(expand);
      expect(useAppStore.getState().sidebarCollapsed).toBe(false);
      expect(screen.queryByLabelText("展开侧边栏")).toBeNull();
      expect(rail.children[1]).toBe(title);
    },
  );

  it("offers Voice Pilot for a JSON agent when the optional route mode is omitted", async () => {
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          provider: "claude",
          state: "idle",
          cwd: "/tmp",
          lastActive: 1,
          mode: "json",
        },
      ],
    });
    render(<ChatHeader onFind={() => {}} sessionId="s1" />);
    fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
    expect(
      await screen.findByRole("menuitemcheckbox", { name: "自动开启 Voice Pilot" }),
    ).toBeVisible();
  });

  it.each([false, true])("renders and toggles Always yes when enabled=%s", async (enabled) => {
    const key = sessionPreferenceKey("proxy-1", "s1");
    if (!key) throw new Error("missing PTY auto yes key");
    useSessionStore.getState().setPtyAutoYes(key, enabled);
    render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);

    const menuTrigger = screen.getByRole("button", { name: "会话操作" });
    fireEvent.keyDown(menuTrigger, { key: "Enter" });

    const item = await screen.findByRole("menuitemcheckbox", { name: "Always yes" });
    expect(screen.queryByText("自动开启 Voice Pilot")).toBeNull();
    expect(item).toHaveAttribute("aria-checked", String(enabled));
    expect(item.querySelectorAll(".lucide-check")).toHaveLength(enabled ? 1 : 0);
    fireEvent.click(item);

    expect(useSessionStore.getState().ptyAutoYesBySessionKey[key]).toBe(enabled ? undefined : true);
  });

  it("hides Always yes for Codex even with an existing grant", async () => {
    const key = sessionPreferenceKey("proxy-1", "s1")!;
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.kind === "agent" ? { ...session, provider: "codex" } : session,
      ),
      ptyAutoYesBySessionKey: { [key]: true },
    }));
    render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);
    fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
    await screen.findByRole("menuitem", { name: "重命名" });
    expect(screen.queryByRole("menuitemcheckbox", { name: /Always yes/ })).toBeNull();
  });

  it.each(["agent", "terminal"] as const)("offers manual fit for a hosted %s PTY", async (kind) => {
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind,
          mode: "pty",
          provider: "claude",
          cwd: "/tmp/project",
          ptyOwner: "proxy-hosted",
          state: "idle",
          lastActive: 1,
        },
      ],
    });
    useAppStore.setState({ connected: true, proxyOnline: true });
    const fit = vi.fn();
    render(<ChatHeader sessionId="s1" mode="pty" onFind={() => {}} onResizeTerminal={fit} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "增加列" }));
    fireEvent.click(screen.getByRole("button", { name: "增加列" }));
    fireEvent.click(screen.getByRole("button", { name: "增加行" }));
    fireEvent.click(screen.getByRole("button", { name: "减少列" }));
    fireEvent.click(screen.getByRole("button", { name: "减少行" }));
    expect(fit.mock.calls).toEqual([
      ["increase-cols"],
      ["increase-cols"],
      ["increase-rows"],
      ["decrease-cols"],
      ["decrease-rows"],
    ]);
    expect(screen.getByRole("textbox", { name: "设置列数" })).toHaveValue("80");
    expect(screen.getByRole("textbox", { name: "设置行数" })).toHaveValue("24");
    fit.mockClear();
    fireEvent.click(await screen.findByRole("menuitem", { name: "按窗口调整终端尺寸" }));
    expect(fit).toHaveBeenCalledExactlyOnceWith("fit");
  });

  it("explains local terminal sizing instead of offering manual fit", async () => {
    render(<ChatHeader sessionId="s1" mode="pty" onFind={() => {}} onResizeTerminal={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
    await screen.findByRole("menuitem", { name: "重命名" });
    expect(screen.getByText("终端尺寸")).toBeVisible();
    expect(screen.getByRole("note")).toHaveTextContent(
      "本会话为本地终端会话，请在开发机上调整窗口大小。",
    );
    expect(screen.queryByRole("menuitem", { name: "按窗口调整终端尺寸" })).toBeNull();
    expect(screen.queryByRole("group", { name: "列数" })).toBeNull();
    expect(screen.queryByRole("group", { name: "行数" })).toBeNull();
  });

  it("prevents a fit command while the developer machine is offline", async () => {
    useSessionStore.setState({
      sessions: [
        { ...useSessionStore.getState().sessions[0]!, mode: "pty", ptyOwner: "proxy-hosted" },
      ],
    });
    useAppStore.setState({ connected: true, proxyOnline: false });
    const fit = vi.fn();
    render(<ChatHeader sessionId="s1" mode="pty" onFind={() => {}} onResizeTerminal={fit} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
    const item = await screen.findByRole("menuitem", { name: "按窗口调整终端尺寸" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    for (const name of ["增加列", "增加行", "减少列", "减少行"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(screen.getByRole("textbox", { name: "设置列数" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "设置行数" })).toBeDisabled();
    expect(fit).not.toHaveBeenCalled();
  });

  it.each([
    [{ cols: 2, rows: 1 }, ["减少列", "减少行"], ["增加列", "增加行"]],
    [{ cols: 500, rows: 200 }, ["增加列", "增加行"], ["减少列", "减少行"]],
    [undefined, ["增加列", "增加行", "减少列", "减少行"], []],
  ] as const)(
    "disables unavailable size adjustments for %s",
    async (geometry, disabled, enabled) => {
      useSessionStore.setState({
        sessions: [
          { ...useSessionStore.getState().sessions[0]!, mode: "pty", ptyOwner: "proxy-hosted" },
        ],
        ptyGeometryBySessionId: geometry ? { s1: geometry } : {},
      });
      useAppStore.setState({ connected: true, proxyOnline: true });
      render(<ChatHeader sessionId="s1" mode="pty" onFind={() => {}} onResizeTerminal={vi.fn()} />);
      fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
      await screen.findByRole("group", { name: "列数" });
      for (const name of disabled) expect(screen.getByRole("button", { name })).toBeDisabled();
      for (const name of enabled) expect(screen.getByRole("button", { name })).toBeEnabled();
    },
  );

  it("uploads picked file and writes the @<path> token into the terminal", async () => {
    const { container } = render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);

    const input = getUploadInput(container);
    const file = new File([new Uint8Array([0x41, 0x42, 0x43])], "notes.txt", {
      type: "text/plain",
    });
    Object.defineProperty(input, "files", { value: [file] });
    fireEvent.change(input);

    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));
    expect(uploadFile).toHaveBeenCalledWith(
      "s1",
      file,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await waitFor(() =>
      expect(sendRawSpy).toHaveBeenCalledWith("s1", "@.dev-anywhere/uploads/s1/notes.txt "),
    );
    expect(toastSuccess).toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("shows error toast and does not write to terminal when upload fails", async () => {
    uploadFile.mockResolvedValueOnce({
      sessionId: "s1",
      success: false,
      error: "磁盘满了",
    });

    const { container } = render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);
    const input = getUploadInput(container);
    const file = new File([new Uint8Array([1])], "x.bin", { type: "application/octet-stream" });
    Object.defineProperty(input, "files", { value: [file] });
    fireEvent.change(input);

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(sendRawSpy).not.toHaveBeenCalled();
  });

  it("does not render the hidden file input in JSON mode", () => {
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });
    const { container } = render(<ChatHeader onFind={() => {}} sessionId="s1" mode="json" />);
    expect(container.querySelector('input[data-slot="chat-menu-upload-file-input"]')).toBeNull();
  });

  it("keeps a user-renamed PTY title instead of OSC terminal titles", () => {
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "pty",
          provider: "claude",
          state: "idle",
          name: "Release checklist",
          nameLocked: true,
          cwd: "/Users/dev/project",
          ptyOwner: "local-terminal",
          lastActive: 1,
        },
      ],
      ptyTitles: { s1: "✻ Working" },
    });

    const { container } = render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);

    expect(container.querySelector('[data-slot="chat-session-title"]')?.textContent).toBe(
      "Release checklist",
    );
  });

  it("shows pure terminal cwd until the user renames it", () => {
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "term-1",
          kind: "terminal",
          mode: "pty",
          provider: "claude",
          state: "idle",
          name: "Terminal",
          cwd: "/Users/dev/MyApps/dev-anywhere",
          ptyOwner: "proxy-hosted",
          lastActive: 1,
        },
      ],
      ptyTitles: { "term-1": "Claude Code" },
    });

    const { container } = render(<ChatHeader onFind={() => {}} sessionId="term-1" mode="pty" />);

    expect(container.querySelector('[data-slot="chat-session-title"]')?.textContent).toBe(
      "~/MyApps/dev-anywhere",
    );
  });

  it("keeps a user-renamed pure terminal title over cwd", () => {
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "term-1",
          kind: "terminal",
          mode: "pty",
          provider: "claude",
          state: "idle",
          name: "Release shell",
          nameLocked: true,
          cwd: "/Users/dev/MyApps/dev-anywhere",
          ptyOwner: "proxy-hosted",
          lastActive: 1,
        },
      ],
      ptyTitles: { "term-1": "Claude Code" },
    });

    const { container } = render(<ChatHeader onFind={() => {}} sessionId="term-1" mode="pty" />);

    expect(container.querySelector('[data-slot="chat-session-title"]')?.textContent).toBe(
      "Release shell",
    );
  });

  it("keeps the overflow menu visually consistent with icons and grouped controls", async () => {
    render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);

    const menuTrigger = screen.getByRole("button", { name: "会话操作" });
    menuTrigger.focus();
    fireEvent.keyDown(menuTrigger, { key: "Enter" });

    const menu = await waitFor(() => {
      const element = document.querySelector('[data-slot="chat-overflow-menu"]');
      if (!(element instanceof HTMLElement)) {
        throw new Error("chat overflow menu was not rendered");
      }
      return element;
    });
    const menuItemNames = [
      "在会话中查找",
      "重命名",
      "发送快捷键",
      "上传照片或视频",
      "上传文件",
      "恢复默认",
    ];

    for (const name of menuItemNames) {
      const item = screen.getByRole("menuitem", { name });
      expect(item.querySelector('[data-slot="chat-menu-icon"]')).not.toBeNull();
    }

    const wakeLockItem = screen.getByRole("menuitemcheckbox", { name: "屏幕常亮" });
    expect(wakeLockItem.querySelector('[data-slot="chat-menu-icon"]')).not.toBeNull();
    expect(screen.queryByRole("menuitemcheckbox", { name: "输入方式" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "发送 Ctrl+O" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "发送 Ctrl+R" })).toBeNull();
    expect(menu?.querySelector('[data-slot="chat-menu-font-row"]')).not.toBeNull();
    expect(
      menu?.querySelector('[data-slot="chat-menu-font-row"] [data-slot="chat-menu-icon"]'),
    ).not.toBeNull();
    expect(menu?.querySelector('[data-slot="chat-menu-font-stepper"]')).not.toBeNull();
    expect(screen.getByText("字号")).not.toBeNull();
    expect(screen.queryByText("终端字号")).toBeNull();
    expect(screen.queryByText("聊天字号")).toBeNull();
    expect(screen.queryByText("显示")).toBeNull();

    await openShortcutsMenu();
    expect(screen.getByText("^O").closest('[data-slot="chat-menu-icon"]')).not.toBeNull();
    expect(screen.getByText("^R").closest('[data-slot="chat-menu-icon"]')).not.toBeNull();
  });

  async function openShortcutsMenu() {
    const trigger = await screen.findByRole("menuitem", { name: "发送快捷键" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    await waitFor(() =>
      expect(document.querySelector('[data-slot="chat-menu-shortcuts"]')).not.toBeNull(),
    );
  }

  function renderHeaderWithPtyFocus(
    options: {
      mode?: "pty" | "json";
      inputSessionId?: string;
      active?: boolean;
    } = {},
  ) {
    const { mode = "pty", inputSessionId = "s1", active = true } = options;
    render(
      <>
        <ChatHeader
          sessionId="s1"
          mode={mode}
          onFind={() => {
            requestAnimationFrame(() => screen.getByLabelText("测试查找").focus());
          }}
        />
        <input aria-label="测试查找" />
        <div
          data-slot="pty-keepalive-entry"
          data-session-id={inputSessionId}
          data-active={String(active)}
        >
          <div data-slot="pty-host">
            <textarea aria-label="Terminal input" className="xterm-helper-textarea" />
          </div>
        </div>
      </>,
    );
    return {
      input: screen.getByLabelText("Terminal input"),
      trigger: screen.getByRole("button", { name: "会话操作" }),
    };
  }

  async function openMenuWithPointer(trigger: HTMLElement) {
    // jsdom has no native PointerEvent; a MouseEvent with the pointerdown type supplies the
    // button/ctrlKey fields Radix uses while exercising React's real capture/bubble handlers.
    fireEvent(trigger, new MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    return screen.findByRole("menu");
  }

  it("returns Escape dismissal to the current PTY input after opening the menu with a pointer", async () => {
    const { input, trigger } = renderHeaderWithPtyFocus();
    input.focus();
    const menu = await openMenuWithPointer(trigger);
    fireEvent.keyDown(menu, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(input).toHaveFocus());
    expect(sendRawSpy).not.toHaveBeenCalled();
  });

  it("keeps keyboard navigation focus on the menu trigger after Escape", async () => {
    const { input, trigger } = renderHeaderWithPtyFocus();
    input.focus();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("menu"), { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it.each(["json", "other-session", "inactive"] as const)(
    "does not restore PTY focus from an unrelated %s input",
    async (scenario) => {
      if (scenario === "json") {
        useSessionStore.setState({
          sessions: [
            {
              sessionId: "s1",
              kind: "agent",
              mode: "json",
              provider: "claude",
              state: "idle",
              cwd: "/tmp/project",
              lastActive: 1,
            },
          ],
        });
      }
      const { input, trigger } = renderHeaderWithPtyFocus({
        mode: scenario === "json" ? "json" : "pty",
        inputSessionId: scenario === "other-session" ? "other-session" : "s1",
        active: scenario !== "inactive",
      });
      input.focus();
      fireEvent.keyDown(await openMenuWithPointer(trigger), { key: "Escape" });

      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await waitFor(() => expect(trigger).toHaveFocus());
    },
  );

  it.each(["在会话中查找", "重命名"])(
    "does not restore PTY focus when selecting %s",
    async (action) => {
      const { input, trigger } = renderHeaderWithPtyFocus();
      input.focus();
      await openMenuWithPointer(trigger);
      fireEvent.click(screen.getByRole("menuitem", { name: action }));

      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      const destination = await screen.findByLabelText(
        action === "重命名" ? "会话标题" : "测试查找",
      );
      await waitFor(() => expect(destination).toHaveFocus());
      expect(input).not.toHaveFocus();
    },
  );

  it("leaves focus on an outside control that dismisses the PTY menu", async () => {
    const { input, trigger } = renderHeaderWithPtyFocus();
    input.focus();
    await openMenuWithPointer(trigger);
    const outside = screen.getByLabelText("测试查找");
    fireEvent(outside, new MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    outside.focus();

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(outside).toHaveFocus());
  });

  it.each([
    { label: "agent", kind: "agent" as const },
    { label: "Bash", kind: "terminal" as const, shellFamily: "bash" as const },
    { label: "unidentified Shell", kind: "terminal" as const },
  ])(
    "sends Ctrl+R to $label PTY sessions from the shared overflow menu",
    async ({ kind, ...context }) => {
      useSessionStore.setState({
        sessions: [
          {
            sessionId: "s1",
            kind,
            mode: "pty",
            provider: "claude",
            state: "idle",
            ptyOwner: "proxy-hosted",
            cwd: "/tmp/project",
            lastActive: 1,
            ...("shellFamily" in context ? { shellFamily: context.shellFamily } : {}),
          },
        ],
      });
      render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);

      fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
      await openShortcutsMenu();
      const item = await screen.findByRole("menuitem", { name: "发送 Ctrl+R" });
      expect(item).not.toHaveAttribute("aria-disabled", "true");
      if (kind === "terminal") {
        item.focus();
        fireEvent.keyDown(item, { key: "Enter" });
      } else {
        fireEvent.click(item);
      }

      expect(sendRawSpy).toHaveBeenCalledExactlyOnceWith("s1", "\x12");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      sendRawSpy.mockClear();
      fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
      await openShortcutsMenu();
      if (kind === "terminal") {
        expect(screen.queryByRole("menuitem", { name: "发送 Ctrl+O" })).toBeNull();
      } else {
        fireEvent.click(await screen.findByRole("menuitem", { name: "发送 Ctrl+O" }));
        expect(sendRawSpy).toHaveBeenCalledExactlyOnceWith("s1", "\x0f");
      }
    },
  );

  it.each(["disconnected", "proxy-offline", "session-error"])(
    "does not send Ctrl+R when %s",
    async (status) => {
      if (status === "disconnected") useAppStore.setState({ connected: false });
      if (status === "proxy-offline") useAppStore.setState({ proxyOnline: false });
      if (status === "session-error") {
        useSessionStore.setState({
          sessions: useSessionStore.getState().sessions.map((session) => ({
            ...session,
            state: "error",
          })),
        });
      }
      render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);

      fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
      await openShortcutsMenu();
      const item = await screen.findByRole("menuitem", { name: "发送 Ctrl+R" });
      expect(item).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(item);
      expect(sendRawSpy).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "sends Antigravity shortcuts with mobile controls visible %s",
    async (mobileControlsVisible) => {
      useSessionStore.setState({
        sessions: useSessionStore
          .getState()
          .sessions.map((session) =>
            session.kind === "agent" ? { ...session, provider: "antigravity" } : session,
          ),
      });
      const { input, trigger } = renderHeaderWithPtyFocus();
      if (mobileControlsVisible) {
        const controls = document.createElement("div");
        controls.dataset.slot = "pty-mobile-controls";
        input.closest('[data-slot="pty-keepalive-entry"]')?.append(controls);
      }
      input.focus();
      await openMenuWithPointer(trigger);
      await openShortcutsMenu();

      const review = screen.queryByRole("menuitem", { name: "审查产物 Ctrl+R" });
      if (mobileControlsVisible) {
        expect(review).toBeNull();
        expect(screen.queryByRole("menuitem", { name: "清空 Esc ×2" })).toBeNull();
        fireEvent.click(screen.getByRole("menuitem", { name: "清屏 Ctrl+L" }));
        expect(sendRawSpy).toHaveBeenCalledExactlyOnceWith("s1", "\x0c");
      } else {
        expect(screen.getByRole("menuitem", { name: "工具详情 Ctrl+O" })).toBeVisible();
        expect(screen.getByRole("menuitem", { name: "清空 Esc ×2" })).toBeVisible();
        fireEvent.click(review!);
        expect(sendRawSpy).toHaveBeenCalledExactlyOnceWith("s1", "\x12");
      }
    },
  );

  it("does not offer Ctrl+R for JSON chat sessions", async () => {
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });
    render(<ChatHeader onFind={() => {}} sessionId="s1" mode="json" />);

    fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
    await screen.findByRole("menu");
    expect(screen.queryByRole("menuitem", { name: "发送快捷键" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "发送 Ctrl+R" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "发送 Ctrl+O" })).toBeNull();
  });

  function configureCodexQuestionSession(
    ptyOwner: "local-terminal" | "proxy-hosted" = "local-terminal",
    state: "working" | "error" = "working",
  ) {
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "pty",
          provider: "codex",
          state,
          ptyOwner,
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
      ptyAutoYesBySessionKey: { [sessionPreferenceKey("proxy-1", "s1")!]: true },
    });
  }

  it.each(["local-terminal", "proxy-hosted"] as const)(
    "sends Codex shortcuts while %s is working and Always yes is hidden",
    async (ptyOwner) => {
      configureCodexQuestionSession(ptyOwner);
      render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);

      for (const [name, data] of [
        ["查看记录 Ctrl+T", "\x14"],
        ["搜索历史 Ctrl+R", "\x12"],
        ["主/侧切换 Ctrl+/", "\x1b[47;5u"],
        ["提高推理 Shift+↑", "\x1b[1;2A"],
        ["降低推理 Shift+↓", "\x1b[1;2B"],
        ["问题/队列 Shift+←", "\x1b[1;2D"],
        ["返回输入 Shift+→", "\x1b[1;2C"],
        ["跳过问题 Ctrl+]", "\x1d"],
      ]) {
        sendRawSpy.mockClear();
        fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
        await openShortcutsMenu();
        const item = await screen.findByRole("menuitem", { name });
        expect(item).not.toHaveAttribute("aria-disabled", "true");
        expect(item.querySelector('[data-slot="chat-menu-icon"] .lucide-keyboard')).not.toBeNull();
        if (ptyOwner === "local-terminal") fireEvent.click(item);
        else {
          item.focus();
          fireEvent.keyDown(item, { key: "Enter" });
        }
        expect(sendRawSpy).toHaveBeenCalledExactlyOnceWith("s1", data);
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      }
    },
  );

  it("hides Codex menu actions already accessible from the visible mobile controls", async () => {
    configureCodexQuestionSession();
    const { input, trigger } = renderHeaderWithPtyFocus();
    const controls = document.createElement("div");
    controls.dataset.slot = "pty-mobile-controls";
    input.closest('[data-slot="pty-keepalive-entry"]')?.append(controls);
    input.focus();
    await openMenuWithPointer(trigger);
    await openShortcutsMenu();

    for (const name of ["查看记录 Ctrl+T", "搜索历史 Ctrl+R"]) {
      expect(screen.queryByRole("menuitem", { name })).toBeNull();
    }
    expect(screen.getByRole("menuitem", { name: "主/侧切换 Ctrl+/" })).toBeVisible();
  });

  it.each(["claude", "kimi", "terminal", "codex-json"] as const)(
    "does not offer Codex-specific shortcuts for %s sessions",
    async (kind) => {
      useSessionStore.setState({
        sessions: [
          kind === "codex-json"
            ? {
                sessionId: "s1",
                kind: "agent",
                mode: "json",
                provider: "codex",
                state: "working",
                cwd: "/tmp/project",
                lastActive: 1,
              }
            : kind === "terminal"
              ? {
                  sessionId: "s1",
                  kind: "terminal",
                  mode: "pty",
                  provider: "claude",
                  state: "working",
                  ptyOwner: "proxy-hosted",
                  cwd: "/tmp/project",
                  lastActive: 1,
                }
              : {
                  sessionId: "s1",
                  kind: "agent",
                  mode: "pty",
                  provider: kind,
                  state: "working",
                  ptyOwner: "local-terminal",
                  cwd: "/tmp/project",
                  lastActive: 1,
                },
        ],
      });
      render(
        <ChatHeader
          onFind={() => {}}
          sessionId="s1"
          mode={kind === "codex-json" ? "json" : "pty"}
        />,
      );
      fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
      await screen.findByRole("menu");
      if (kind !== "codex-json") await openShortcutsMenu();
      for (const name of [
        "问题/队列 Shift+←",
        "返回输入 Shift+→",
        "跳过问题 Ctrl+]",
        "提高推理 Shift+↑",
        "降低推理 Shift+↓",
        "主/侧切换 Ctrl+/",
      ]) {
        expect(screen.queryByRole("menuitem", { name })).toBeNull();
      }
    },
  );

  it.each(["disconnected", "proxy-offline", "session-error"] as const)(
    "does not send Codex-specific shortcuts when %s",
    async (status) => {
      configureCodexQuestionSession(
        "local-terminal",
        status === "session-error" ? "error" : "working",
      );
      if (status === "disconnected") useAppStore.setState({ connected: false });
      if (status === "proxy-offline") useAppStore.setState({ proxyOnline: false });
      render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);
      fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
      await openShortcutsMenu();

      for (const name of [
        "问题/队列 Shift+←",
        "返回输入 Shift+→",
        "跳过问题 Ctrl+]",
        "提高推理 Shift+↑",
        "降低推理 Shift+↓",
        "主/侧切换 Ctrl+/",
      ]) {
        const item = screen.getByRole("menuitem", { name });
        expect(item).toHaveAttribute("aria-disabled", "true");
        fireEvent.click(item);
      }
      expect(sendRawSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["insecure-context", "屏幕常亮（需要 HTTPS）"],
    ["unsupported", "屏幕常亮（浏览器不支持）"],
  ] as const)("explains why screen wake lock is unavailable: %s", async (reason, label) => {
    wakeLockState.supported = false;
    wakeLockState.unavailableReason = reason;
    render(<ChatHeader onFind={() => {}} sessionId="s1" mode="pty" />);

    const menuTrigger = screen.getByRole("button", { name: "会话操作" });
    menuTrigger.focus();
    fireEvent.keyDown(menuTrigger, { key: "Enter" });

    const item = await screen.findByRole("menuitemcheckbox", { name: label });
    expect(item.getAttribute("aria-disabled")).toBe("true");
  });

  it("opens session search from the overflow menu", async () => {
    const onFind = vi.fn();
    render(<ChatHeader onFind={onFind} sessionId="s1" mode="json" />);

    fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "在会话中查找" }));

    expect(onFind).toHaveBeenCalledTimes(1);
  });

  function setJsonSession() {
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });
  }

  const modelControls = {
    models: [
      { id: "a", label: "Astra", reasoningEfforts: [{ value: "high", label: "High" }] },
      {
        id: "b",
        label: "Beta",
        reasoningEfforts: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
        ],
        defaultReasoningEffort: "medium",
      },
      { id: "c", label: "Gamma" },
    ],
    currentModelId: "a",
    currentReasoningEffort: "high",
    canCompact: true,
  };

  async function openMenu() {
    fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });
    await screen.findByRole("menu");
  }

  it.each(["pointer", "keyboard"])("opens the slider with the %s focus style", async (mode) => {
    setJsonSession();
    useSessionControlsStore.getState().setControls("s1", {
      ...modelControls,
      currentModelId: "b",
      currentReasoningEffort: "medium",
    });
    render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="json" />);
    await openMenu();
    const item = screen.getByRole("menuitem", { name: /模型.*Beta/ });
    if (mode === "keyboard") fireEvent.keyDown(item, { key: "Enter" });
    else fireEvent.click(item, { detail: 1 });
    const slider = await screen.findByRole("slider", { name: "思考强度" });
    expect(slider).toHaveFocus();
    if (mode === "keyboard") expect(slider).toHaveClass("focus:ring-2");
    else expect(slider).not.toHaveClass("focus:ring-2");
  });

  it("applies each selection immediately and shows localized model summaries", async () => {
    setJsonSession();
    useSessionControlsStore.getState().setControls("s1", modelControls);
    updateSessionModel.mockImplementation(async (_id, currentModelId, currentReasoningEffort) => ({
      ...modelControls,
      currentModelId,
      currentReasoningEffort,
    }));
    render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="json" />);
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /模型.*Astra.*高/ }));
    await screen.findByRole("dialog", { name: "选择模型" });
    expect(screen.queryByRole("slider")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Beta" }));
    expect(updateSessionModel).toHaveBeenCalledExactlyOnceWith("s1", "b", "medium");
    const slider = await screen.findByRole("slider", { name: "思考强度" });
    expect(slider).toHaveAttribute("aria-valuetext", "中");
    await waitFor(() => expect(slider).toHaveAttribute("aria-disabled", "false"));
    await act(async () => fireEvent.keyDown(slider, { key: "ArrowLeft" }));
    expect(updateSessionModel).toHaveBeenLastCalledWith("s1", "b", "low");
    expect(slider).toHaveAttribute("aria-valuetext", "低");
    fireEvent.keyDown(slider, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openMenu();
    expect(screen.getByRole("menuitem", { name: /模型.*Beta.*低/ })).toBeVisible();
  });

  it.each([false, true])(
    "switches plain models immediately and only rolls back its own preview (push: %s)",
    async (pushed) => {
      setJsonSession();
      const store = useSessionControlsStore.getState;
      store().setControls("s1", modelControls);
      let fail!: (error: Error) => void;
      updateSessionModel.mockImplementation(
        () =>
          new Promise((_, reject) => {
            fail = reject;
          }),
      );
      render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="json" />);
      await openMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: /模型.*Astra/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Gamma" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(updateSessionModel).toHaveBeenCalledExactlyOnceWith("s1", "c", undefined);
      expect(store().bySessionId.s1?.currentModelId).toBe("c");
      const latest = pushed
        ? { ...modelControls, currentModelId: "b", currentReasoningEffort: "low" }
        : modelControls;
      if (pushed) act(() => store().setControls("s1", latest));
      await act(async () => fail(new Error("切换失败")));
      expect(store().bySessionId.s1).toBe(latest);
      expect(toastError).toHaveBeenCalledExactlyOnceWith("切换失败");
    },
  );

  it("only exposes reported capabilities in JSON mode and shows Claude's resolved label", async () => {
    setJsonSession();
    const view = render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="json" />);
    await openMenu();
    expect(screen.queryByRole("menuitem", { name: /模型/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /压缩上下文/ })).toBeNull();
    act(() =>
      useSessionControlsStore.getState().setControls("s1", {
        models: [{ id: "default", label: "默认" }],
        currentModelId: "default",
        resolvedModelLabel: "claude-sonnet",
        canCompact: false,
      }),
    );
    expect(screen.getByRole("menuitem", { name: /模型.*默认.*claude-sonnet/ })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: /压缩上下文/ })).toBeNull();
    view.rerender(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="pty" />);
    expect(screen.queryByRole("menuitem", { name: /模型/ })).toBeNull();
  });

  it.each(["working", "offline", "disconnected"] as const)(
    "disables both controls while %s",
    async (state) => {
      setJsonSession();
      if (state === "working") useSessionStore.getState().updateSessionState("s1", "working");
      else
        useAppStore.setState(state === "offline" ? { proxyOnline: false } : { connected: false });
      useSessionControlsStore.getState().setControls("s1", modelControls);
      render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="json" />);
      await openMenu();
      expect(screen.getByRole("menuitem", { name: /模型/ })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(screen.getByRole("menuitem", { name: /压缩上下文/ })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
    },
  );

  it("enters compacting only on acknowledgement and returns to idle on turn_result", async () => {
    setJsonSession();
    useSessionControlsStore.getState().setControls("s1", { models: [], canCompact: true });
    render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="json" />);
    await openMenu();
    expect(screen.queryByRole("menuitem", { name: /模型/ })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "压缩上下文" }));
    await waitFor(() =>
      expect(toastLoading).toHaveBeenCalledWith("正在压缩上下文...", { id: "compact-s1" }),
    );
    expect(compactSession).toHaveBeenCalledWith("s1");
    expect(useSessionStore.getState().sessions[0].state).toBe("compacting");
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "正在压缩上下文…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    act(() =>
      createChatMessageHandler(null)({
        type: "turn_result",
        sessionId: "s1",
        success: true,
        isError: false,
      }),
    );
    expect(useSessionStore.getState().sessions[0].state).toBe("idle");
    expect(toastSuccess).toHaveBeenCalledWith("上下文压缩完成", { id: "compact-s1" });
  });

  it("does not resurrect an already completed compact request on late acknowledgement", async () => {
    setJsonSession();
    useSessionControlsStore.getState().setControls("s1", modelControls);
    compactSession.mockImplementation(async () => {
      createChatMessageHandler(null)({
        type: "turn_result",
        sessionId: "s1",
        success: true,
        isError: false,
      });
    });
    render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="json" />);
    await openMenu();
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "压缩上下文" })));
    expect(compactSession).toHaveBeenCalledWith("s1");
    expect(toastLoading).not.toHaveBeenCalled();
    expect(useSessionStore.getState().sessions[0].state).toBe("idle");
  });

  it("shows only the terminal toast when a compact failure precedes the rejected request", async () => {
    setJsonSession();
    useChatStore.getState().clearSession("s1");
    useSessionControlsStore.getState().setControls("s1", modelControls);
    compactSession.mockImplementation(async () => {
      useSessionStore.getState().updateSessionState("s1", "compacting");
      createChatMessageHandler(null)({
        type: "turn_result",
        sessionId: "s1",
        success: false,
        isError: true,
        compactStartFailed: true,
        result: "上下文压缩失败：unsupported",
      });
      throw new Error("unsupported");
    });
    render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode="json" />);
    await openMenu();
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "压缩上下文" })));
    expect(toastError).toHaveBeenCalledExactlyOnceWith("上下文压缩失败：unsupported", {
      id: "compact-s1",
    });
    expect(useChatStore.getState().bySessionId.s1.messages).toEqual([]);
    expect(toastLoading).not.toHaveBeenCalled();
    expect(useSessionStore.getState().sessions[0].state).toBe("idle");
  });

  it("shows screen wake lock as controlled while Voice Pilot is running", async () => {
    setJsonSession();
    useVoicePilotStore.getState().patch("s1", { enabled: true });
    render(<ChatHeader onFind={() => {}} sessionId="s1" mode="json" />);

    const menuTrigger = screen.getByRole("button", { name: "会话操作" });
    fireEvent.keyDown(menuTrigger, { key: "Enter" });

    const wakeLockItem = await screen.findByRole("menuitemcheckbox", {
      name: "屏幕常亮（Voice Pilot 控制）",
    });
    expect(wakeLockItem.getAttribute("aria-checked")).toBe("true");
    expect(wakeLockItem.getAttribute("aria-disabled")).toBe("true");
  });

  it.each(["json", "pty"] as const)("omits Voice Pilot from the %s session menu", async (mode) => {
    if (mode === "json") setJsonSession();
    render(<ChatHeader onFind={vi.fn()} sessionId="s1" mode={mode} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), { key: "Enter" });

    await screen.findByRole("menu");
    expect(screen.queryByRole("menuitem", { name: "Voice Pilot" })).toBeNull();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Voice Pilot" })).toBeNull();
  });

  it("keeps the page interactive while the overflow menu is open so mobile outside taps can dismiss it", async () => {
    render(<ChatHeader onFind={() => {}} sessionId="s1" mode="json" />);

    const menuTrigger = screen.getByRole("button", { name: "会话操作" });
    fireEvent.keyDown(menuTrigger, { key: "Enter" });

    await waitFor(() => {
      expect(document.querySelector('[data-slot="chat-overflow-menu"]')).not.toBeNull();
    });

    expect(document.body.style.pointerEvents).not.toBe("none");
  });
});
