import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useParams } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "@dev-anywhere/shared";

const { sendRawSpy } = vi.hoisted(() => ({
  sendRawSpy: vi.fn(),
}));

vi.mock("@/components/shell/sidebar", () => ({
  Sidebar: () => <aside data-testid="sidebar" />,
}));

vi.mock("@/components/shell/settings-dialog", () => ({
  SettingsDialog: () => null,
}));

vi.mock("@/components/brand/mobile-brand-hero", () => ({
  MobileBrandHero: () => null,
}));

vi.mock("@/components/diagnostics/latency-monitor", () => ({
  LatencyMonitor: () => null,
}));

vi.mock("@/components/toast", () => ({
  Toaster: () => null,
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock("@/lib/ansi-keys", () => ({
  sendRemoteInputRaw: sendRawSpy,
}));

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    requestRemoteFileUrl: async (_sessionId: string, path: string) => ({
      success: true,
      path,
      url: "/demo.mp4",
    }),
  },
}));

import { AppShell } from "./app-shell";
import { usePreviewStore } from "@/stores/preview-store";
import { MediaPreviewProvider, useMediaPreview } from "@/components/chat/media-preview";
import { useAppStore } from "@/stores/app-store";
import { sessionPreferenceKey, useSessionStore } from "@/stores/session-store";
import { browserSession } from "@/test/device-auth";
import { clearLastChatRoute, writeLastChatRoute } from "@/lib/route-restore";

function makePtySession(sessionId: string, provider: "claude" | "codex" = "claude"): SessionInfo {
  return {
    sessionId,
    kind: "agent",
    mode: "pty",
    provider,
    state: "idle",
    ptyOwner: "local-terminal",
    cwd: "/tmp/project",
    lastActive: 1,
  };
}

function setSessionState(sessionId: string, state: SessionInfo["state"]): void {
  useSessionStore.setState((store) => ({
    sessions: store.sessions.map((session) =>
      session.sessionId === sessionId ? { ...session, state } : session,
    ),
  }));
}

function OpenMovie() {
  const { openMediaPreview } = useMediaPreview();
  return <button onClick={() => openMediaPreview("/demo.mp4")}>打开视频</button>;
}

function ChatRoute() {
  const { id } = useParams();
  return (
    <div data-testid="chat-route">
      <MediaPreviewProvider sessionId={id!}>
        <OpenMovie />
      </MediaPreviewProvider>
    </div>
  );
}

function renderAppShell(initialEntry: string) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: <AppShell />,
        children: [
          { path: "chat/:id", element: <ChatRoute /> },
          {
            path: "preview/device/:id",
            element: <div data-testid="device-preview-route" />,
          },
          { path: "sessions", element: <div data-testid="sessions-route" /> },
        ],
      },
    ],
    { initialEntries: [initialEntry] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

describe("AppShell device admission", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
    sessionStorage.clear();
    clearLastChatRoute();
    useAppStore.setState({ relayAuth: null });
  });

  it.each(["/#/pair/first?h=hash", "/#/preview/web/proxy-1/site"])(
    "keeps a late last-chat restore from replacing %s",
    (link) => {
      sessionStorage.clear();
      writeLastChatRoute("/chat/last");
      window.history.replaceState(null, "", link);
      const router = renderAppShell("/");
      expect(router.state.location.pathname).toBe("/");
      expect(screen.queryByTestId("chat-route")).toBeNull();
    },
  );

  it("hides the active chat on revocation and restores the route after login", () => {
    useAppStore.setState({ relayAuth: browserSession });
    const router = renderAppShell("/chat/s1?mode=json");
    expect(screen.getByTestId("chat-route")).toBeVisible();
    act(() =>
      useAppStore.setState({
        relayAuth: { authMode: "login", issue: "missing_client_token", revoked: true },
      }),
    );
    expect(screen.queryByTestId("chat-route")).toBeNull();
    expect(screen.queryByTestId("sidebar")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("此浏览器已被移除");
    expect(screen.getByLabelText("Relay Token")).toHaveAttribute("type", "password");
    expect(screen.getByRole("button", { name: "登录" })).toBeDisabled();
    act(() =>
      useAppStore.setState({ relayAuth: { authMode: "login", issue: "invalid_client_token" } }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Relay Token 无效");
    act(() => useAppStore.setState({ relayAuth: browserSession }));
    expect(screen.getByTestId("chat-route")).toBeVisible();
    expect(router.state.location.pathname).toBe("/chat/s1");
    expect(router.state.location.search).toBe("?mode=json");
  });

  it("explains unsupported device authentication without prompting for a password over HTTP", () => {
    useAppStore.setState({ relayAuth: { authMode: "unsupported", required: true } });
    renderAppShell("/sessions");
    expect(screen.getByRole("status")).toHaveTextContent("HTTPS");
    expect(screen.queryByLabelText("Relay Token")).toBeNull();
    expect(screen.queryByTestId("sessions-route")).toBeNull();
    act(() => useAppStore.setState({ relayAuth: { authMode: "unsupported", required: false } }));
    expect(screen.getByTestId("sessions-route")).toBeVisible();
  });
});

describe("AppShell PTY Always yes controller", () => {
  afterEach(() => {
    cleanup();
    usePreviewStore.getState().clear();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    sessionStorage.clear();
    sendRawSpy.mockReset();
    const autoYesKey = sessionPreferenceKey("proxy-1", "s1");
    if (!autoYesKey) throw new Error("missing auto yes key");
    useAppStore.setState({
      connected: true,
      proxyOnline: true,
      selectedProxyId: "proxy-1",
      selectedProxyName: "Local Mac",
      proxies: [],
      proxyListLoaded: true,
      pendingToast: null,
      relayAuth: null,
      relayConnectionIssue: null,
    });
    useSessionStore.setState({
      sessions: [makePtySession("s1"), makePtySession("s2")],
      sessionListLoaded: true,
      ptyStateBySessionId: {},
      agentStatusBySessionId: {},
      ptyAutoYesBySessionKey: { [autoYesKey]: true },
    });
  });

  it("retains a pinned player across chat and list routes until the authoritative binding ends", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    const scope = { proxyId: "proxy-1", bindingId: "one" };
    usePreviewStore.getState().activateScope(scope);
    const router = renderAppShell("/chat/s1?mode=json");
    fireEvent.click(screen.getByText("打开视频"));
    const player = await screen.findByLabelText("视频播放器");
    fireEvent.click(screen.getByLabelText("固定预览窗口"));
    await act(async () => router.navigate("/sessions"));
    expect(screen.getByLabelText("视频播放器")).toBe(player);
    await act(async () => router.navigate("/chat/s2?mode=pty"));
    expect(screen.getByLabelText("视频播放器")).toBe(player);
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    const route = screen.getByTestId("chat-route");
    act(() => usePreviewStore.getState().activateScope({ ...scope, bindingId: "two" }));
    expect(player).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-route")).toBe(route);
    fireEvent.click(screen.getByText("打开视频"));
    await screen.findByLabelText("视频播放器");
    fireEvent.click(screen.getByLabelText("固定预览窗口"));
    act(() => useAppStore.getState().setProxyOnline(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByText("打开视频"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("continues auto-entering enabled non-Codex PTY approvals after navigating away", async () => {
    const router = renderAppShell("/chat/s1?mode=pty");

    await router.navigate("/chat/s2?mode=pty");
    setSessionState("s1", "waiting_approval");
    useSessionStore.getState().setPtyState("s1", {
      state: "approval_wait",
      seq: 1,
      tool: "Write",
    });

    await waitFor(() => expect(sendRawSpy).toHaveBeenCalledWith("s1", "\r"));
  });

  it("does not auto-enter background Codex PTYs even with a persisted Always yes preference", async () => {
    useSessionStore.setState({ sessions: [makePtySession("s1", "codex"), makePtySession("s2")] });
    renderAppShell("/chat/s2?mode=pty");
    act(() => {
      setSessionState("s1", "waiting_approval");
      useSessionStore.getState().setPtyState("s1", {
        state: "approval_wait",
        seq: 1,
        title: "Action Required",
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendRawSpy).not.toHaveBeenCalled();
  });

  it("does not inherit PTY auto-enter in another session", async () => {
    renderAppShell("/chat/s1?mode=pty");

    setSessionState("s2", "waiting_approval");
    useSessionStore.getState().setPtyState("s2", {
      state: "approval_wait",
      seq: 1,
      tool: "Write",
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendRawSpy).not.toHaveBeenCalled();
  });

  it("does not inherit PTY auto-enter in another proxy scope", async () => {
    renderAppShell("/chat/s1?mode=pty");

    useAppStore.setState({
      selectedProxyId: "proxy-2",
      selectedProxyName: "Other Mac",
    });
    setSessionState("s1", "waiting_approval");
    useSessionStore.getState().setPtyState("s1", {
      state: "approval_wait",
      seq: 1,
      tool: "Write",
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendRawSpy).not.toHaveBeenCalled();
  });

  it("does not auto-enter stale PTY approval state after the server marks the session idle", async () => {
    renderAppShell("/chat/s2?mode=pty");

    useSessionStore.getState().setPtyState("s1", {
      state: "approval_wait",
      seq: 1,
      tool: "Write",
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendRawSpy).not.toHaveBeenCalled();
  });

  it("shows a semantic unavailable state and restores the route in place", async () => {
    useAppStore.setState({ connected: false, relayConnectionIssue: "unreachable" });
    renderAppShell("/sessions");

    const unavailable = document.querySelector(
      '[data-slot="relay-connection-state"][data-state="unavailable"]',
    );
    expect(unavailable).toBeVisible();
    expect(screen.getByTestId("sessions-route")).toBeInTheDocument();
    expect(document.querySelector('[data-slot="app-shell"]')).toHaveAttribute("inert");

    act(() => useAppStore.getState().setRelayConnectionIssue(null));

    await waitFor(() => expect(screen.getByTestId("sessions-route")).toBeVisible());
    expect(document.querySelector('[data-slot="relay-connection-state"]')).toBeNull();
    expect(document.querySelector('[data-slot="app-shell"]')).not.toHaveAttribute("inert");
  });

  it("keeps the switcher accessible while a surviving connection lists another online machine", () => {
    useAppStore.setState({
      connected: false,
      proxyOnline: false,
      relayConnectionIssue: "unreachable",
      proxies: [{ proxyId: "peer", name: "Peer", version: "1", online: true, sessions: [] }],
    });
    renderAppShell("/sessions");
    const shell = document.querySelector('[data-slot="app-shell"]');
    expect(shell).not.toHaveAttribute("inert");
    expect(screen.getByTestId("sidebar")).toBeVisible();
    expect(document.querySelector('[data-slot="relay-connection-state"]')).toBeNull();
    act(() => useAppStore.getState().setProxySwitchTarget({ proxyId: "peer", name: "Peer" }));
    expect(shell).toHaveAttribute("inert");
    act(() => {
      useAppStore.getState().setProxySwitchTarget(null);
      useAppStore.getState().invalidateProxyList();
    });
    expect(shell).toHaveAttribute("inert");
  });

  it("does not claim to retry after the relay permanently disconnects this client", () => {
    useAppStore.setState({ connected: false, relayConnectionIssue: "disconnected" });
    renderAppShell("/sessions");

    expect(screen.getByText("连接已断开")).toBeVisible();
    expect(document.querySelector('[data-slot="relay-connection-state"] svg')).toBeNull();
  });

  it("reports encryption failures separately from version skew", () => {
    useAppStore.setState({ connected: false, relayConnectionIssue: "e2ee_failed" });
    renderAppShell("/sessions");
    expect(screen.getByText(/端到端加密验证失败，已断开连接/)).toBeVisible();
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeVisible();
    expect(screen.queryByText(/版本不一致/)).toBeNull();
  });

  it("asks the user to refresh when the page is behind the Relay", () => {
    useAppStore.setState({ connected: false, relayConnectionIssue: "page_outdated" });
    renderAppShell("/sessions");

    expect(screen.getByText("当前页面版本较旧，请刷新后重试")).toBeVisible();
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeVisible();
    expect(document.querySelector('[data-slot="relay-connection-state"] svg')).toBeNull();
    expect(screen.queryByText(/正在继续尝试|网络恢复后|自动.*(?:返回|恢复)/)).toBeNull();
  });

  it("explains that the service must update without promising an automatic retry", () => {
    useAppStore.setState({ connected: false, relayConnectionIssue: "service_outdated" });
    renderAppShell("/sessions");

    expect(screen.getByText("服务端版本较旧，请更新服务后重试")).toBeVisible();
    expect(screen.getByRole("button", { name: "重新检测" })).toBeVisible();
    expect(document.querySelector('[data-slot="relay-connection-state"] svg')).toBeNull();
    expect(screen.queryByText(/正在继续尝试|网络恢复后|自动.*(?:返回|恢复)/)).toBeNull();
  });

  it.each([
    ["chat", "/chat/s1?mode=pty", "chat-route"],
    ["device preview", "/preview/device/device-1", "device-preview-route"],
  ])(
    "uses the permanent relay disconnect state on an open %s route without promising a retry",
    (_routeName, entry, routeTestId) => {
      useAppStore.setState({ connected: false, relayConnectionIssue: "disconnected" });
      renderAppShell(entry);

      expect(screen.getByTestId(routeTestId)).toBeInTheDocument();
      expect(screen.getByText("连接已断开")).toBeVisible();
      expect(screen.queryByText(/正在继续尝试|网络恢复后|自动.*(?:返回|恢复)/)).toBeNull();
      expect(document.querySelector('[data-slot="app-shell"]')).toHaveAttribute("inert");
    },
  );
});
