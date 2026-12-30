import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  sendControl,
  onMessage,
  createSession,
  createDirectory,
  requestDirectoryList,
  requestProxyInfo,
  updateAgentCliPath,
  toastError,
  toastSuccess,
  navigateMock,
} = vi.hoisted(() => ({
  sendControl: vi.fn(),
  onMessage: vi.fn(),
  createSession: vi.fn(),
  createDirectory: vi.fn(),
  requestDirectoryList: vi.fn(),
  requestProxyInfo: vi.fn(),
  updateAgentCliPath: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  navigateMock: vi.fn(),
}));

vi.mock("react-router", async () => {
  const actual = await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useNavigate: () => navigateMock,
  };
});

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    sendControl,
    onMessage,
    createSession,
    createDirectory,
    requestDirectoryList,
    requestProxyInfo,
    updateAgentCliPath,
  },
  wsManagerRef: null,
}));

vi.mock("@/components/toast", () => ({
  toast: {
    error: toastError,
    success: toastSuccess,
  },
}));

import { useFileStore } from "@/stores/file-store";
import { useSessionStore } from "@/stores/session-store";
import { useAppStore } from "@/stores/app-store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CreateSessionDialog } from "./create-session-dialog";

const availableAgentCli = {
  claude: {
    available: true,
    command: "/usr/local/bin/claude",
    suggestions: ["/usr/local/bin/claude", "/home/dev/.local/bin/claude"],
  },
  codex: { available: true, command: "/usr/local/bin/codex" },
  kimi: {
    available: true,
    command: "/usr/local/bin/kimi",
    suggestions: ["/usr/local/bin/kimi", "/home/dev/.local/bin/kimi"],
  },
  cursor: {
    available: true,
    command: "/usr/local/bin/agent",
    suggestions: ["/usr/local/bin/agent", "/home/dev/.local/bin/agent"],
  },
  antigravity: { available: false, notReported: true },
  grok: { available: true, command: "/home/dev/.local/bin/grok" },
};

const sessionCreatePermissionCases = [
  ["Claude", "pty", "claude", "严格审批", "default"],
  ["Claude", "pty", "claude", "自动判定", "auto"],
  ["Claude", "pty", "claude", "自动接受编辑", "acceptEdits"],
  ["Claude", "pty", "claude", "只读规划", "plan"],
  ["Claude", "pty", "claude", "跳过全部审批", "bypassPermissions"],
  ["Claude", "json", "claude", "严格审批", "default"],
  ["Claude", "json", "claude", "自动判定", "auto"],
  ["Claude", "json", "claude", "自动接受编辑", "acceptEdits"],
  ["Claude", "json", "claude", "只读规划", "plan"],
  ["Claude", "json", "claude", "跳过全部审批", "bypassPermissions"],
  ["Codex", "pty", "codex", "按需审批", "auto"],
  ["Codex", "pty", "codex", "跳过全部审批", "bypassPermissions"],
  ["Codex", "json", "codex", "按需审批", "auto"],
  ["Codex", "json", "codex", "跳过全部审批", "bypassPermissions"],
  ["Kimi Code", "pty", "kimi", "手工审批", "default"],
  ["Kimi Code", "pty", "kimi", "自动审批", "auto"],
  ["Kimi Code", "pty", "kimi", "只读规划", "plan"],
  ["Kimi Code", "pty", "kimi", "全自动", "bypassPermissions"],
  ["Kimi Code", "json", "kimi", "手工审批", "default"],
  ["Kimi Code", "json", "kimi", "自动审批", "auto"],
  ["Kimi Code", "json", "kimi", "只读规划", "plan"],
  ["Kimi Code", "json", "kimi", "全自动", "bypassPermissions"],
  ["Cursor", "pty", "cursor", "命令审批", "default"],
  ["Cursor", "pty", "cursor", "智能自动", "auto"],
  ["Cursor", "pty", "cursor", "只读规划", "plan"],
  ["Cursor", "pty", "cursor", "跳过全部审批", "bypassPermissions"],
  ["Cursor", "json", "cursor", "命令审批", "default"],
  ["Cursor", "json", "cursor", "只读规划", "plan"],
  ["Cursor", "json", "cursor", "跳过全部审批", "bypassPermissions"],
  ["Grok Build", "pty", "grok", "计划模式", "plan"],
  ["Grok Build", "json", "grok", "按需审批", "default"],
  ["Grok Build", "json", "grok", "自动批准工具", "bypassPermissions"],
] as const;

type TestViewport = "desktop" | "mobile";
let testViewport: TestViewport = "desktop";

function testMatchMedia(query: string): MediaQueryList {
  const matches =
    query === "(min-width: 768px)"
      ? testViewport === "desktop"
      : query === "(pointer: coarse), (hover: none)"
        ? testViewport === "mobile"
        : false;
  return {
    matches,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  } as MediaQueryList;
}

function dialogElement(open = true, onOpenChange: (open: boolean) => void = vi.fn()) {
  return (
    <MemoryRouter>
      <TooltipProvider>
        <CreateSessionDialog open={open} onOpenChange={onOpenChange} />
      </TooltipProvider>
    </MemoryRouter>
  );
}

function renderDialog() {
  return render(dialogElement());
}

function ControlledDialog() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button onClick={() => setOpen(true)}>重新打开</button>
      {dialogElement(open, setOpen)}
    </>
  );
}

function renderCodexDraft() {
  // Radix Presence keeps a live computed style from mount through animationend.
  const getStyle = window.getComputedStyle;
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const style = getStyle(element, pseudo);
    if (element.matches('[data-slot="create-session-dialog"]')) {
      Object.defineProperty(style, "animationName", {
        get: () => (element.getAttribute("data-state") === "closed" ? "exit" : "none"),
      });
    }
    return style;
  });
  useFileStore.setState({
    homePath: "/home/dev",
    agentCli: {
      ...availableAgentCli,
      claude: { available: false, error: "claude not found in PATH" },
    },
  });
  render(
    <StrictMode>
      <ControlledDialog />
    </StrictMode>,
  );
  selectAgentCli("Codex");
  fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/srv/project" } });
  return screen.getByRole("dialog");
}

function reopenAfterExit(dialog: HTMLElement) {
  fireEvent(dialog, Object.assign(new Event("animationend"), { animationName: "exit" }));
  expect(dialog).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重新打开" }));
  expect(screen.getByRole("dialog", { name: "新建会话" })).toBeInTheDocument();
}

function openBypassConfirmation() {
  fireEvent.click(screen.getByRole("combobox", { name: "权限模式" }));
  fireEvent.click(screen.getByRole("option", { name: "跳过全部审批" }));
  fireEvent.click(screen.getByRole("button", { name: "创建" }));
}

function selectAgentCli(
  label: "Claude Code" | "Codex" | "Kimi Code" | "Cursor" | "Grok Build",
): void {
  fireEvent.click(screen.getByRole("combobox", { name: "Agent CLI" }));
  fireEvent.click(screen.getByRole("option", { name: label }));
}

describe("CreateSessionDialog", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    testViewport = "desktop";
    vi.spyOn(window, "matchMedia").mockImplementation(testMatchMedia);
    sendControl.mockClear();
    onMessage.mockReset();
    onMessage.mockReturnValue(vi.fn());
    createSession.mockReset();
    createDirectory.mockReset();
    requestDirectoryList.mockReset();
    requestDirectoryList.mockImplementation(
      async (path: string, options?: { includeHidden?: boolean }) => ({
        path,
        entries: [],
        includeHidden: options?.includeHidden ?? false,
      }),
    );
    requestProxyInfo.mockReset();
    requestProxyInfo.mockResolvedValue({ homePath: "/home/dev", agentCli: availableAgentCli });
    updateAgentCliPath.mockReset();
    toastError.mockClear();
    toastSuccess.mockClear();
    navigateMock.mockClear();
    useAppStore.setState({ selectedProxyId: "proxy-1", relayUrl: "ws://relay.test" });
    useFileStore.setState({
      tree: new Map(),
      treeWithHidden: new Map([["/home/dev/.local/bin", [{ name: "claude", isDir: false }]]]),
      cwd: "",
      homePath: "",
      agentCli: null,
    });
    useSessionStore.setState({
      sessions: [],
      sessionListLoaded: false,
      historySessions: [],
      ptyTitles: {},
      ptyStateBySessionId: {},
      agentStatusBySessionId: {},
    });
  });

  it("shows Agent CLI providers as name-only dropdown options", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("combobox", { name: "Agent CLI" }));

    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Claude Code",
      "Codex",
      "Kimi Code",
      "Cursor",
      "Antigravity",
      "Grok Build",
    ]);
  });

  it("keeps initial focus inside the dialog without focusing a form field", async () => {
    const { getByRole } = renderDialog();

    const dialog = getByRole("dialog");
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(document.activeElement).not.toBe(getByRole("textbox", { name: "工作目录" }));
  });

  it("requests proxy_info when opened without a cached homePath", async () => {
    renderDialog();

    await waitFor(() => {
      expect(requestProxyInfo).toHaveBeenCalled();
      expect(useFileStore.getState().homePath).toBe("/home/dev");
      expect(useFileStore.getState().agentCli).toEqual(availableAgentCli);
    });
  });

  it("uses homePath as the default working directory when it is already cached", async () => {
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByLabelText } = renderDialog();

    await waitFor(() => {
      expect((getByLabelText("工作目录") as HTMLInputElement).value).toBe("/home/dev");
    });
  });

  it.each([
    ["C:/Users/dev", "/Users/dev", "C:/Users/dev"],
    ["/Users/dev", "C:/Users/dev", "/Users/dev"],
    ["/home/dev", "/home/dev", "/home/dev/project-on-first-machine"],
  ])(
    "resets an abandoned draft when switching from %s to %s",
    async (firstHome, nextHome, draft) => {
      useFileStore.setState({ homePath: firstHome, agentCli: availableAgentCli });
      const { rerender } = renderDialog();
      await waitFor(() => expect(screen.getByLabelText("工作目录")).toHaveValue(firstHome));
      fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: draft } });
      fireEvent.change(screen.getByLabelText("CLI 路径"), {
        target: { value: `${firstHome}/custom/claude` },
      });
      rerender(dialogElement(false));

      act(() => {
        useFileStore.getState().prepareForProxySwitch();
        useAppStore.getState().setProxy("proxy-2", "Second machine");
        useFileStore.setState({ homePath: nextHome, agentCli: availableAgentCli });
      });
      rerender(dialogElement());

      await waitFor(() => expect(screen.getByLabelText("工作目录")).toHaveValue(nextHome));
      expect(screen.getByLabelText("CLI 路径")).toHaveValue(availableAgentCli.claude.command);
      expect(screen.getByRole("button", { name: "创建" })).toBeEnabled();
      expect(createSession).not.toHaveBeenCalled();
    },
  );

  it("preserves a draft when reopening on the same machine", async () => {
    useFileStore.setState({ homePath: "/home/dev", agentCli: availableAgentCli });
    const { rerender } = renderDialog();
    fireEvent.change(screen.getByLabelText("工作目录"), {
      target: { value: "/home/dev/my-project" },
    });
    rerender(dialogElement(false));
    rerender(dialogElement());
    expect(screen.getByLabelText("工作目录")).toHaveValue("/home/dev/my-project");
  });

  it.each([
    ["desktop", true],
    ["desktop", false],
    ["mobile", true],
    ["mobile", false],
  ] as const)(
    "keeps the Codex view through %s exit (bypass: %s) and resets on reopen",
    async (viewport, bypass) => {
      testViewport = viewport;
      createSession.mockResolvedValueOnce({
        success: true,
        kind: "agent",
        sessionId: "created",
        mode: "pty",
        provider: "codex",
        ptyOwner: "proxy-hosted",
        cwd: "/srv/project",
        lastActive: 1,
      });
      const dialog = renderCodexDraft();
      if (bypass) openBypassConfirmation();
      fireEvent.click(screen.getByRole("button", { name: bypass ? "确认" : "创建" }));
      await waitFor(() =>
        expect(navigateMock).toHaveBeenCalledWith("/chat/created?mode=pty&proxy=proxy-1"),
      );

      expect(dialog).toBeInTheDocument();
      expect(dialog).toHaveAttribute("data-state", "closed");
      expect(dialog).not.toHaveTextContent("claude not found in PATH");
      expect(within(dialog).getByRole("button", { name: "创建中..." })).toBeDisabled();
      if (bypass) {
        expect(dialog).toHaveAccessibleName("跳过全部审批？");
        expect(dialog).toHaveTextContent("Codex 将不再请求工具审批。");
        expect(dialog).not.toHaveTextContent("Claude Code");
        expect(within(dialog).queryByLabelText("工作目录")).toBeNull();
      } else {
        expect(within(dialog).getByRole("combobox", { name: "Agent CLI" })).toHaveTextContent(
          /^Codex$/,
        );
        expect(within(dialog).getByLabelText("工作目录")).toHaveValue("/srv/project");
      }

      reopenAfterExit(dialog);
      expect(screen.getByRole("combobox", { name: "Agent CLI" })).toHaveTextContent("Claude Code");
      expect(screen.getByLabelText("工作目录")).toHaveValue("/home/dev");
      expect(screen.getByRole("combobox", { name: "权限模式" })).toHaveTextContent("严格审批");
      expect(screen.getByRole("button", { name: "创建" })).toBeDisabled();
    },
  );

  it("keeps a dismissed confirmation through exit and reopens the editable draft", () => {
    const dialog = renderCodexDraft();
    openBypassConfirmation();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute("data-state", "closed");
    expect(dialog).toHaveAccessibleName("跳过全部审批？");
    reopenAfterExit(dialog);
    expect(screen.getByRole("combobox", { name: "Agent CLI" })).toHaveTextContent("Codex");
    expect(screen.getByLabelText("工作目录")).toHaveValue("/srv/project");
    expect(screen.getByRole("combobox", { name: "权限模式" })).toHaveTextContent("跳过全部审批");
    expect(screen.getByRole("button", { name: "创建" })).toBeEnabled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it("returns to the editable Codex draft if confirmed creation fails", async () => {
    createSession.mockResolvedValueOnce({
      success: false,
      errorCode: "PATH_NOT_FOUND",
      error: "工作目录不存在或不可访问: /srv/project",
    });
    renderCodexDraft();
    openBypassConfirmation();
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect(await screen.findByText("工作目录不存在")).toBeInTheDocument();
    expect(screen.getByLabelText("工作目录")).toHaveValue("/srv/project");
    expect(screen.getByRole("button", { name: "创建" })).toBeEnabled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("resets a draft when the Relay changes even if the proxy ID is reused", async () => {
    useFileStore.setState({ homePath: "/home/dev", agentCli: availableAgentCli });
    const { rerender } = renderDialog();
    fireEvent.change(screen.getByLabelText("工作目录"), {
      target: { value: "/home/dev/old-relay-project" },
    });
    rerender(dialogElement(false));
    act(() => useAppStore.getState().setRelayUrl("ws://other-relay.test"));
    rerender(dialogElement());
    await waitFor(() => expect(screen.getByLabelText("工作目录")).toHaveValue("/home/dev"));
  });

  it("ignores old machine info arriving after switching away and back", async () => {
    let resolveInfo!: (info: { homePath: string; agentCli: typeof availableAgentCli }) => void;
    requestProxyInfo.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInfo = resolve;
      }),
    );
    const { rerender } = renderDialog();
    await waitFor(() => expect(requestProxyInfo).toHaveBeenCalledTimes(1));
    rerender(dialogElement(false));
    act(() => useAppStore.getState().setProxy("proxy-2", "Second machine"));
    act(() => {
      useAppStore.getState().setProxy("proxy-1", "First machine");
      useFileStore.setState({ homePath: "/current-home", agentCli: availableAgentCli });
    });
    rerender(dialogElement());
    await act(async () => resolveInfo({ homePath: "/stale-home", agentCli: availableAgentCli }));
    expect(useFileStore.getState().homePath).toBe("/current-home");
    expect(screen.getByLabelText("工作目录")).toHaveValue("/current-home");
  });

  it("does not overwrite the current machine's CLI paths with a late save response", async () => {
    let resolveSave!: (value: unknown) => void;
    updateAgentCliPath.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    useFileStore.setState({ homePath: "/home/dev", agentCli: availableAgentCli });
    const { rerender } = renderDialog();
    fireEvent.change(screen.getByLabelText("CLI 路径"), {
      target: { value: "/home/dev/custom/claude" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(updateAgentCliPath).toHaveBeenCalledTimes(1));
    rerender(dialogElement(false));
    act(() => {
      useAppStore.getState().setProxy("proxy-2", "Second machine");
      useFileStore.setState({ homePath: "/Users/dev", agentCli: availableAgentCli });
    });
    rerender(dialogElement());
    await act(async () =>
      resolveSave({
        provider: "claude",
        agentCli: {
          ...availableAgentCli,
          claude: { available: true, command: "/home/dev/custom/claude" },
        },
      }),
    );
    expect(useFileStore.getState().agentCli).toEqual(availableAgentCli);
    expect(screen.getByLabelText("CLI 路径")).toHaveValue(availableAgentCli.claude.command);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("does not add a late creation response to another machine's session list", async () => {
    let resolveCreate!: (value: unknown) => void;
    createSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    useFileStore.setState({ homePath: "/home/dev", agentCli: availableAgentCli });
    const { rerender } = renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    rerender(dialogElement(false));
    act(() => {
      useAppStore.getState().setProxy("proxy-2", "Second machine");
      useFileStore.setState({ homePath: "/Users/dev", agentCli: availableAgentCli });
    });
    rerender(dialogElement());
    await act(async () =>
      resolveCreate({
        type: "session_create_response",
        success: true,
        sessionId: "old-machine-session",
        cwd: "/home/dev",
        lastActive: 1,
        kind: "agent",
        mode: "pty",
        provider: "claude",
        ptyOwner: "proxy-hosted",
      }),
    );
    expect(useSessionStore.getState().sessions).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("工作目录")).toHaveValue("/Users/dev");
  });

  it("lets the user create a Codex chat session", async () => {
    createSession.mockResolvedValueOnce({
      type: "session_create_response",
      success: true,
      sessionId: "codex-json-1",
      cwd: "/home/dev",
      lastActive: 1,
      kind: "agent",
      mode: "json",
      provider: "codex",
    });
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByRole } = renderDialog();

    fireEvent.click(getByRole("button", { name: /聊天模式/ }));
    selectAgentCli("Codex");
    fireEvent.click(getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/home/dev",
          mode: "json",
          provider: "codex",
          permissionMode: "auto",
        }),
        expect.any(Number),
      );
    });
  });

  it("keeps chat mode selected when switching to Kimi", async () => {
    createSession.mockResolvedValueOnce({
      type: "session_create_response",
      success: true,
      sessionId: "kimi-json-1",
      cwd: "/home/dev",
      lastActive: 1,
      kind: "agent",
      mode: "json",
      provider: "kimi",
    });
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByRole } = renderDialog();

    fireEvent.click(getByRole("button", { name: /聊天模式/ }));
    selectAgentCli("Kimi Code");

    const chatMode = getByRole("button", { name: /聊天模式/ }) as HTMLButtonElement;
    expect(chatMode.disabled).toBe(false);
    expect(chatMode).toHaveAttribute("aria-pressed", "true");
    expect(getByRole("button", { name: /^终端模式/ })).toHaveAttribute("aria-pressed", "false");
    expect(getByRole("combobox", { name: "权限模式" })).toHaveTextContent("手工审批");

    fireEvent.click(getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/home/dev",
          mode: "json",
          provider: "kimi",
          permissionMode: "default",
        }),
        expect.any(Number),
      );
    });
  });

  it("submits a manually entered working directory without overriding the terminal theme", async () => {
    createSession.mockResolvedValueOnce({
      type: "session_create_response",
      success: true,
      sessionId: "claude-pty-1",
      cwd: "/srv/projects/dev-anywhere",
      lastActive: 1,
      kind: "agent",
      mode: "pty",
      provider: "claude",
      ptyOwner: "proxy-hosted",
    });
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByRole } = renderDialog();
    const cwdInput = getByRole("textbox", { name: "工作目录" });
    expect(cwdInput).toBeInstanceOf(HTMLInputElement);
    expect(cwdInput).toHaveAttribute("type", "text");
    expect(cwdInput).toHaveAttribute("data-path-control", "input");
    fireEvent.change(cwdInput, { target: { value: "/srv/projects/dev-anywhere" } });

    fireEvent.click(getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        {
          kind: "agent",
          cwd: "/srv/projects/dev-anywhere",
          name: undefined,
          mode: "pty",
          provider: "claude",
          permissionMode: "default",
        },
        expect.any(Number),
      );
    });
  });

  it.each(sessionCreatePermissionCases)(
    "sends %s %s provider %s permission %s as %s",
    async (providerLabel, mode, provider, permissionLabel, permissionMode) => {
      const caseLabel = `${providerLabel} ${mode} ${permissionLabel}`;
      createSession.mockResolvedValueOnce({
        type: "session_create_response",
        success: true,
        sessionId: `${provider}-${mode}-${permissionMode}`,
        cwd: "/home/dev",
        lastActive: 1,
        kind: "agent",
        mode,
        provider,
        ...(mode === "pty" ? { ptyOwner: "proxy-hosted" as const } : {}),
      });
      useFileStore.setState({
        tree: new Map(),
        cwd: "",
        homePath: "/home/dev",
        agentCli: availableAgentCli,
      });

      const { getByRole } = renderDialog();

      if (mode === "json") {
        fireEvent.click(getByRole("button", { name: /聊天模式/ }));
      }
      if (providerLabel !== "Claude") {
        selectAgentCli(providerLabel);
      }
      fireEvent.click(getByRole("combobox", { name: "权限模式" }));
      fireEvent.click(getByRole("option", { name: permissionLabel }));
      fireEvent.click(getByRole("button", { name: "创建" }));

      if (permissionMode === "bypassPermissions") {
        expect(createSession, caseLabel).not.toHaveBeenCalled();
        getByRole("heading", { name: provider === "grok" ? "自动批准工具？" : "跳过全部审批？" });
        fireEvent.click(getByRole("button", { name: "确认" }));
      }

      await waitFor(() => {
        expect(createSession, caseLabel).toHaveBeenCalledWith(
          expect.objectContaining({
            cwd: "/home/dev",
            mode,
            provider,
            permissionMode,
          }),
          expect.any(Number),
        );
      });
    },
  );

  it("offers 智能自动 for Cursor terminal sessions only and falls back when switching to chat", () => {
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByRole, queryByRole } = renderDialog();
    selectAgentCli("Cursor");
    fireEvent.click(getByRole("combobox", { name: "权限模式" }));
    fireEvent.click(getByRole("option", { name: "智能自动" }));
    expect(getByRole("combobox", { name: "权限模式" }).textContent).toBe("智能自动");

    fireEvent.click(getByRole("button", { name: /聊天模式/ }));
    expect(getByRole("combobox", { name: "权限模式" }).textContent).toBe("命令审批");
    fireEvent.click(getByRole("combobox", { name: "权限模式" }));
    expect(queryByRole("option", { name: "智能自动" })).toBeNull();
  });

  it("keeps chat mode available when Cursor is selected", async () => {
    createSession.mockResolvedValueOnce({
      type: "session_create_response",
      success: true,
      sessionId: "cursor-json-1",
      cwd: "/home/dev",
      lastActive: 1,
      kind: "agent",
      mode: "json",
      provider: "cursor",
    });
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByRole } = renderDialog();
    fireEvent.click(getByRole("button", { name: /聊天模式/ }));
    selectAgentCli("Cursor");

    expect(getByRole("button", { name: /聊天模式/ })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(getByRole("button", { name: "创建" }));
    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/home/dev",
          mode: "json",
          provider: "cursor",
        }),
        expect.any(Number),
      );
    });
  });

  it("requires a second destructive action before creating a bypass session", async () => {
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByRole, getByText } = renderDialog();

    fireEvent.click(getByRole("combobox", { name: "权限模式" }));
    fireEvent.click(getByRole("option", { name: "跳过全部审批" }));
    fireEvent.click(getByRole("button", { name: "创建" }));

    const confirmButton = getByRole("button", { name: "确认" });
    expect(createSession).not.toHaveBeenCalled();
    expect(confirmButton.getAttribute("data-variant")).toBe("destructive");
    expect(document.activeElement).not.toBe(confirmButton);
    getByText("Claude Code 将不再请求工具审批。");
    getByText(/Agent 可以直接执行命令/);

    fireEvent.click(getByRole("button", { name: "返回" }));

    expect(createSession).not.toHaveBeenCalled();
    getByRole("button", { name: "创建" });
    expect(getByRole("combobox", { name: "权限模式" })).toHaveTextContent("跳过全部审批");
  });

  it("unblocks the create button when session creation times out", async () => {
    createSession.mockRejectedValue(new Error("创建超时，请检查开发机连接后重试"));
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByRole } = renderDialog();
    const createButton = getByRole("button", { name: "创建" });

    fireEvent.click(createButton);
    expect((getByRole("button", { name: "创建中..." }) as HTMLButtonElement).disabled).toBe(true);

    await waitFor(() => {
      expect((getByRole("button", { name: "创建" }) as HTMLButtonElement).disabled).toBe(false);
    });
    expect(toastError).toHaveBeenCalledWith("创建超时，请检查开发机连接后重试");
  });

  it("does not create a missing working directory as a side effect of session creation", async () => {
    createSession.mockResolvedValueOnce({
      type: "session_create_response",
      success: false,
      errorCode: "PATH_NOT_FOUND",
      error: "工作目录不存在或不可访问: /home/dev/missing-project",
    });
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByLabelText, getByRole, getByText } = renderDialog();

    const cwdInput = getByLabelText("工作目录") as HTMLInputElement;
    await waitFor(() => {
      expect(cwdInput.value).toBe("/home/dev");
    });
    fireEvent.change(cwdInput, { target: { value: "/home/dev/missing-project" } });
    fireEvent.click(getByRole("button", { name: "创建" }));

    await waitFor(() => {
      getByText("工作目录不存在");
    });
    expect(toastError).toHaveBeenCalledWith("找不到这个工作目录");
    expect(createDirectory).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it("creates a directory from the directory picker without creating a session", async () => {
    createDirectory.mockResolvedValue({
      success: true,
      path: "/home/dev/new-project",
    });
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByLabelText } = renderDialog();

    const cwdInput = getByLabelText("工作目录") as HTMLInputElement;
    await waitFor(() => {
      expect(cwdInput.value).toBe("/home/dev");
    });
    fireEvent.focusIn(cwdInput);
    const picker = await waitFor(() => {
      const current = document.querySelector<HTMLElement>('[data-slot="file-path-picker"]');
      expect(current).toBeTruthy();
      return current as HTMLElement;
    });
    fireEvent.click(within(picker).getByRole("button", { name: "新建目录" }));
    const directoryName = picker.querySelector<HTMLInputElement>(
      '[data-slot="file-path-picker-create-directory-name"]',
    );
    if (!directoryName) throw new Error("directory name input did not open");
    fireEvent.change(directoryName, {
      target: { value: "new-project" },
    });
    fireEvent.click(within(picker).getByRole("button", { name: "创建目录" }));

    await waitFor(() => {
      expect(createDirectory).toHaveBeenCalledWith("/home/dev/new-project");
    });
    await waitFor(() => {
      expect(cwdInput.value).toBe("/home/dev/new-project/");
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(toastSuccess).toHaveBeenCalledWith("目录已创建");
  });

  it("does not open the directory picker from non-input focus in the working directory field", async () => {
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByLabelText, getByText } = renderDialog();

    const cwdInput = getByLabelText("工作目录") as HTMLInputElement;
    await waitFor(() => {
      expect(cwdInput.value).toBe("/home/dev");
    });
    fireEvent.focusIn(getByText("工作目录"));

    expect(document.querySelector('[data-slot="file-path-picker"]')).toBeNull();
  });

  it("lets a phone user browse to an absolute working directory and create the session", async () => {
    testViewport = "mobile";
    createSession.mockResolvedValueOnce({
      type: "session_create_response",
      success: true,
      sessionId: "mobile-workspace",
      cwd: "/home/dev/projects",
      lastActive: 1,
      kind: "agent",
      mode: "pty",
      provider: "claude",
      ptyOwner: "proxy-hosted",
    });
    useFileStore.setState({
      tree: new Map([
        ["/home/dev", [{ name: "projects", isDir: true }]],
        ["/home/dev/projects", []],
      ]),
      treeWithHidden: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { baseElement, getByRole } = renderDialog();
    const cwdInput = getByRole("textbox", { name: "工作目录" });
    await waitFor(() => expect(cwdInput).toHaveValue("/home/dev"));
    expect(cwdInput).not.toHaveFocus();

    fireEvent.click(getByRole("button", { name: "浏览工作目录" }));
    fireEvent.click(
      baseElement.querySelector('[data-slot="file-entry"][data-entry-name="projects"]')!,
    );
    expect(createSession).not.toHaveBeenCalled();
    fireEvent.click(baseElement.querySelector('[data-slot="select-current-directory"]')!);
    expect(cwdInput).toHaveValue("/home/dev/projects/");

    fireEvent.click(getByRole("button", { name: "创建" }));
    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/home/dev/projects/" }),
        expect.any(Number),
      );
    });
  });

  it("keeps CLI paths editable while browsing and saving on phones", async () => {
    testViewport = "mobile";
    updateAgentCliPath.mockResolvedValueOnce({
      provider: "claude",
      agentCli: {
        ...availableAgentCli,
        claude: {
          available: true,
          command: "/usr/local/bin/claude-custom",
          suggestions: availableAgentCli.claude.suggestions,
        },
      },
    });
    useFileStore.setState({
      tree: new Map(),
      treeWithHidden: new Map([["/usr/local/bin", [{ name: "claude-custom", isDir: false }]]]),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByRole } = renderDialog();
    const pathInput = getByRole("textbox", { name: "CLI 路径" });
    const pathButton = getByRole("button", { name: "浏览CLI 路径" });
    expect(pathInput).toHaveValue("/usr/local/bin/claude");
    expect(pathInput).not.toHaveFocus();

    expect(pathButton).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(pathButton);
    expect(pathButton).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(getByRole("button", { name: "claude-custom" }));
    expect(pathInput).toHaveValue("/usr/local/bin/claude-custom");
    fireEvent.click(getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(updateAgentCliPath).toHaveBeenCalledWith("claude", "/usr/local/bin/claude-custom");
    });
  });

  it("does not create with an unsaved CLI path and can discard the draft", async () => {
    useFileStore.setState({
      tree: new Map(),
      treeWithHidden: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByRole, queryByRole } = renderDialog();
    const pathInput = getByRole("textbox", { name: "CLI 路径" });
    const createButton = getByRole("button", { name: "创建" });

    expect(createButton).toBeEnabled();
    fireEvent.change(pathInput, { target: { value: "/opt/bin/claude" } });
    expect(createButton).toBeDisabled();

    const actions = document.querySelector<HTMLElement>('[data-slot="agent-cli-path-actions"]');
    if (!actions) throw new Error("Expected CLI path draft actions");
    fireEvent.click(within(actions).getByRole("button", { name: "取消" }));

    await waitFor(() => expect(pathInput).toHaveValue("/usr/local/bin/claude"));
    await waitFor(() => expect(createButton).toBeEnabled());
    expect(queryByRole("button", { name: "保存" })).not.toBeInTheDocument();
  });

  it("disables an unavailable Agent CLI before creating a session", async () => {
    requestProxyInfo.mockResolvedValueOnce({
      homePath: "/home/dev",
      agentCli: {
        claude: { available: false, error: "claude not found in PATH" },
        codex: { available: true, command: "/usr/local/bin/codex" },
        kimi: { available: true, command: "/usr/local/bin/kimi" },
        cursor: { available: true, command: "/usr/local/bin/agent" },
        antigravity: { available: false, notReported: true },
        grok: { available: false, notReported: true },
      },
    });

    const { getByRole, getByText } = renderDialog();

    await waitFor(() => getByText("claude not found in PATH"));
    const providerSelect = getByRole("combobox", { name: "Agent CLI" }) as HTMLButtonElement;
    // Missing CLI providers remain selectable so the path editor can be opened; only create is
    // blocked until the selected provider becomes available.
    expect(providerSelect.disabled).toBe(false);
    expect(providerSelect).not.toHaveAttribute("aria-disabled");
    expect((getByRole("button", { name: "创建" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("lets the user set a missing Agent CLI path from the dialog", async () => {
    requestProxyInfo.mockResolvedValueOnce({
      homePath: "/home/dev",
      agentCli: {
        claude: { available: false, error: "claude not found in PATH" },
        codex: { available: true, command: "/usr/local/bin/codex" },
        kimi: { available: true, command: "/usr/local/bin/kimi" },
        cursor: { available: true, command: "/usr/local/bin/agent" },
        antigravity: { available: false, notReported: true },
        grok: { available: false, notReported: true },
      },
    });
    updateAgentCliPath.mockResolvedValueOnce({
      provider: "claude",
      agentCli: {
        claude: {
          available: true,
          command: "/home/dev/.local/bin/claude",
          suggestions: ["/home/dev/.local/bin/claude"],
        },
        codex: { available: true, command: "/usr/local/bin/codex" },
      },
    });

    const { getByLabelText, getByRole, getByText, queryByRole } = renderDialog();

    await waitFor(() => getByText("claude not found in PATH"));
    const pathInput = getByLabelText("CLI 路径");
    expect(pathInput).toBeInstanceOf(HTMLInputElement);
    expect(pathInput).toHaveAttribute("type", "text");
    expect(pathInput).toHaveAttribute("data-path-control", "input");
    expect(queryByRole("button", { name: "指定路径" })).not.toBeInTheDocument();
    fireEvent.change(pathInput, {
      target: { value: "/home/dev/.local/bin/claude" },
    });
    fireEvent.click(getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(updateAgentCliPath).toHaveBeenCalledWith("claude", "/home/dev/.local/bin/claude");
    });
    expect(useFileStore.getState().agentCli?.claude.command).toBe("/home/dev/.local/bin/claude");
    expect(useFileStore.getState().agentCli?.claude.suggestions).toContain(
      "/home/dev/.local/bin/claude",
    );
    expect(toastSuccess).toHaveBeenCalledWith("Claude Code 路径已保存");
  });

  it("saves an Agent CLI path selected from the remote browser", async () => {
    updateAgentCliPath.mockResolvedValueOnce({
      provider: "claude",
      agentCli: {
        ...availableAgentCli,
        claude: {
          available: true,
          command: "/usr/local/bin/claude",
          suggestions: availableAgentCli.claude.suggestions,
        },
      },
    });
    useFileStore.setState({
      tree: new Map(),
      treeWithHidden: new Map([["/usr/local/bin", [{ name: "claude", isDir: false }]]]),
      cwd: "",
      homePath: "/home/dev",
      agentCli: {
        ...availableAgentCli,
        claude: {
          ...availableAgentCli.claude,
          command: "/usr/local/bin/claude-old",
        },
      },
    });

    const { getByLabelText, getByRole } = renderDialog();

    await waitFor(() => {
      getByLabelText("CLI 路径");
    });
    fireEvent.focus(getByLabelText("CLI 路径"));
    fireEvent.click(getByRole("button", { name: "claude" }));
    fireEvent.click(getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(updateAgentCliPath).toHaveBeenCalledWith("claude", "/usr/local/bin/claude");
    });
  });

  it("persists a user supplied title through session_create and locks it like rename", async () => {
    createSession.mockResolvedValueOnce({
      type: "session_create_response",
      success: true,
      sessionId: "new-sess-1",
      cwd: "/home/dev",
      lastActive: 1,
      kind: "agent",
      mode: "json",
      provider: "claude",
      name: "Release checklist",
      nameLocked: true,
    });
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { getByLabelText, getByRole } = renderDialog();

    fireEvent.change(getByLabelText("名称（可选）"), {
      target: { value: "  Release checklist  " },
    });
    fireEvent.click(getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Release checklist" }),
        expect.any(Number),
      );
    });
    expect(useSessionStore.getState().sessions).toContainEqual(
      expect.objectContaining({
        sessionId: "new-sess-1",
        name: "Release checklist",
        nameLocked: true,
      }),
    );
  });

  // 用户在 createSession 还没回应前关闭弹窗（按 Esc / 切到其他界面）。dialog 受控关闭后
  // submitSessionCreate 仍把 promise resolve 后的成功路径走完，最严重的副作用是 navigate
  // 强行把 user 带去 /chat/<sessionId>——已经放弃创建却被路由劫持。
  it("resets a late successful draft on reopen without navigating after dismissal", async () => {
    type CreateResolve = (value: unknown) => void;
    let resolveCreate: CreateResolve = () => {};
    createSession.mockReturnValue(
      new Promise<unknown>((resolve) => {
        resolveCreate = resolve as CreateResolve;
      }),
    );
    useFileStore.setState({
      tree: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: availableAgentCli,
    });

    const { rerender, getByRole } = renderDialog();
    fireEvent.change(screen.getByLabelText("名称（可选）"), { target: { value: "旧草稿" } });
    fireEvent.click(getByRole("button", { name: "创建" }));

    await waitFor(() => {
      expect(createSession).toHaveBeenCalledTimes(1);
    });

    // 用户关掉 dialog（受控 prop 翻 false，等价于 Esc / 父级关闭）
    rerender(dialogElement(false));

    // 此时后端才回应创建成功
    resolveCreate({
      type: "session_create_response",
      success: true,
      sessionId: "new-sess-1",
      cwd: "/home/dev",
      lastActive: 1,
      kind: "agent",
      mode: "json",
      provider: "claude",
    });

    await waitFor(() => {
      expect(useSessionStore.getState().sessions).toContainEqual(
        expect.objectContaining({ sessionId: "new-sess-1" }),
      );
    });

    expect(navigateMock).not.toHaveBeenCalled();
    rerender(dialogElement());
    expect(screen.getByLabelText("名称（可选）")).toHaveValue("");
    expect(getByRole("button", { name: "创建" })).toBeEnabled();
  });

  it("does not carry a pending reset into another machine's draft", async () => {
    useFileStore.setState({ homePath: "/home/dev", agentCli: availableAgentCli });
    createSession.mockResolvedValueOnce({
      success: true,
      kind: "agent",
      sessionId: "first",
      mode: "json",
      provider: "claude",
      cwd: "/home/dev",
      lastActive: 1,
    });
    render(<ControlledDialog />);
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(navigateMock).toHaveBeenCalled());
    act(() => {
      useAppStore.getState().setProxy("proxy-2", "Second machine");
      useFileStore.setState({ homePath: "/Users/dev", agentCli: availableAgentCli });
    });
    fireEvent.click(screen.getByRole("button", { name: "重新打开" }));
    fireEvent.change(screen.getByLabelText("工作目录"), { target: { value: "/Users/dev/new" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "重新打开" }));
    expect(screen.getByLabelText("工作目录")).toHaveValue("/Users/dev/new");
  });
});
