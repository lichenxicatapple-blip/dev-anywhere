import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import type { TerminalShellOption } from "@dev-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  removeOfflineProxy,
  listProxies,
  clearBoundProxy,
  selectProxy,
  getPreviewScope,
  sendControl,
  requestProxyInfo,
  requestAgentStatuses,
  requestSessionHistory,
  requestWebPreviewList,
  requestDevicePreviewList,
  requestDesktop,
  onMessage,
  relayState,
  navigateMock,
  toastError,
  toastInfo,
  toastSuccess,
  toastWarning,
} = vi.hoisted(() => {
  const relayState = {
    previewScope: null as { proxyId: string; bindingId: string } | null,
  };
  return {
    removeOfflineProxy: vi.fn(),
    listProxies: vi.fn(),
    clearBoundProxy: vi.fn(),
    selectProxy: vi.fn(),
    getPreviewScope: vi.fn(() => relayState.previewScope),
    sendControl: vi.fn(),
    requestProxyInfo: vi.fn(),
    requestAgentStatuses: vi.fn(),
    requestSessionHistory: vi.fn(),
    requestWebPreviewList: vi.fn(),
    requestDevicePreviewList: vi.fn(),
    requestDesktop: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    relayState,
    navigateMock: vi.fn(),
    toastError: vi.fn(),
    toastInfo: vi.fn(),
    toastSuccess: vi.fn(),
    toastWarning: vi.fn(),
  };
});

vi.mock("react-router", async () => {
  const actual = await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useNavigate: () => {
      const realNavigate = actual.useNavigate();
      return (...args: unknown[]) => {
        navigateMock(...args);
        return (realNavigate as (...a: unknown[]) => unknown)(...args);
      };
    },
  };
});

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    removeOfflineProxy,
    listProxies,
    clearBoundProxy,
    selectProxy,
    getPreviewScope,
    sendControl,
    requestProxyInfo,
    requestAgentStatuses,
    requestSessionHistory,
    requestWebPreviewList,
    requestDevicePreviewList,
    requestDesktop,
    onMessage,
  },
}));

vi.mock("@/components/toast", () => ({
  toast: {
    error: toastError,
    info: toastInfo,
    success: toastSuccess,
    warning: toastWarning,
  },
}));

import { openRelatedSession } from "@/services/proxy-navigation";
import { useAppStore } from "@/stores/app-store";
import { previewController } from "@/services/preview-controller";
import { useFileStore } from "@/stores/file-store";
import { useDevicePreviewStore } from "@/stores/device-preview-store";
import { usePreviewStore } from "@/stores/preview-store";
import { useRemoteDesktopStore } from "@/stores/remote-desktop-store";
import { RemoteDesktopBinding } from "@/components/remote-desktop/remote-desktop-binding";
import { RemoteDesktopPage } from "@/pages/remote-desktop";
import { ProxySwitcher } from "./proxy-switcher";

const proxies = [
  { proxyId: "proxy-online", name: "工作站", version: "0.9.0", online: true, sessions: [] },
  { proxyId: "proxy-offline", name: "旧 Mac", version: "0.9.0", online: false, sessions: [] },
];

function proxyInfo(homePath: string, terminalShells?: TerminalShellOption[]) {
  return {
    homePath,
    agentCli: {},
    ...(terminalShells ? { terminalShells } : {}),
  };
}

function renderSwitcher(layout: "page" | "dropdown") {
  return render(
    <MemoryRouter>
      <ProxySwitcher layout={layout} />
    </MemoryRouter>,
  );
}

function pointerDown(element: HTMLElement): void {
  fireEvent(
    element,
    new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      ctrlKey: false,
    }),
  );
}

function dispatchTouchPointer(
  element: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  point: [number, number],
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: point[0],
    clientY: point[1],
  });
  Object.defineProperties(event, {
    pointerId: { value: 1 },
    pointerType: { value: "touch" },
  });
  fireEvent(element, event);
}

function revealOfflineMobileRow(): void {
  const foreground = document.querySelector<HTMLElement>(
    '[data-slot="proxy-item"][data-proxy-id="proxy-offline"] [data-slot="proxy-swipe-foreground"]',
  );
  if (!foreground) throw new Error("offline proxy swipe foreground not found");
  dispatchTouchPointer(foreground, "pointerdown", [120, 20]);
  dispatchTouchPointer(foreground, "pointermove", [40, 22]);
  dispatchTouchPointer(foreground, "pointerup", [40, 22]);
}

describe("ProxySwitcher offline removal", () => {
  beforeEach(() => {
    removeOfflineProxy.mockReset();
    removeOfflineProxy.mockResolvedValue({
      proxyId: "proxy-offline",
      success: true,
    });
    listProxies.mockReset();
    clearBoundProxy.mockReset();
    selectProxy.mockReset();
    let bindingSequence = 0;
    selectProxy.mockImplementation(async (proxyId: string) => {
      const bindingId = `binding-${++bindingSequence}`;
      relayState.previewScope = { proxyId, bindingId };
      return { success: true, proxyId, bindingId };
    });
    getPreviewScope.mockClear();
    sendControl.mockReset();
    requestProxyInfo.mockReset();
    requestProxyInfo.mockResolvedValue(proxyInfo("/current"));
    requestAgentStatuses.mockReset();
    requestAgentStatuses.mockResolvedValue([]);
    requestSessionHistory.mockReset();
    requestSessionHistory.mockResolvedValue([]);
    requestWebPreviewList.mockReset();
    requestWebPreviewList.mockResolvedValue({ epoch: "web-current", revision: 0, previews: [] });
    requestDevicePreviewList.mockReset();
    requestDevicePreviewList.mockResolvedValue({
      epoch: "device-current",
      revision: 0,
      previews: [],
    });
    relayState.previewScope = null;
    previewController.dispose();
    useRemoteDesktopStore.setState({ byProxyId: {} });
    requestDesktop.mockReset();
    onMessage.mockClear();
    navigateMock.mockReset();
    toastError.mockReset();
    toastInfo.mockReset();
    toastSuccess.mockReset();
    toastWarning.mockReset();
    useAppStore.setState({
      proxies,
      proxyListLoaded: true,
      selectedProxyId: "proxy-online",
      selectedProxyName: "工作站",
      proxyOnline: true,
      proxySwitchTarget: null,
      relayAuth: null,
    });
  });

  afterEach(async () => {
    cleanup();
    window.history.replaceState(null, "", "/");
    previewController.dispose();
    sessionStorage.clear();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it.each(["/#/pair/new-machine?h=secret", "/#/preview/web/proxy-1/site"])(
    "keeps %s when a mobile proxy selection finishes late",
    async (link) => {
      renderSwitcher("page");
      fireEvent.click(screen.getByRole("button", { name: /工作站/ }));
      window.history.replaceState(null, "", link);
      await waitFor(() => expect(useAppStore.getState().proxySwitchTarget).toBeNull());
      expect(selectProxy).toHaveBeenCalledOnce();
      expect(navigateMock).not.toHaveBeenCalled();
    },
  );

  it("keeps a private preview link when a proxy removal finishes late", async () => {
    useAppStore.setState({ selectedProxyId: "proxy-offline", proxyOnline: false });
    renderSwitcher("page");
    revealOfflineMobileRow();
    fireEvent.click(screen.getByRole("button", { name: "移除 旧 Mac" }));
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    window.history.replaceState(null, "", "/#/preview/web/proxy-1/site");
    await waitFor(() => expect(useAppStore.getState().selectedProxyId).toBeNull());
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it.each(["page", "dropdown"] as const)(
    "shows reported OS separately from names in the %s selector",
    async (layout) => {
      const described = proxies.map((proxy, index) => ({
        ...proxy,
        osName: index === 0 ? "Windows" : "macOS",
      }));
      useAppStore.setState({ proxies: described });
      renderSwitcher(layout);
      if (layout === "dropdown") {
        const trigger = document.querySelector<HTMLElement>(
          '[data-slot="proxy-switcher-trigger"]',
        )!;
        expect(trigger.querySelector('[data-slot="proxy-name"]')?.textContent).toBe(
          described[0]!.name,
        );
        expect(trigger.querySelector('[data-slot="proxy-os"]')?.textContent).toBe(
          described[0]!.osName,
        );
        fireEvent.click(trigger);
      }
      for (const proxy of described) {
        const row = document.querySelector(
          `[data-slot="proxy-item"][data-proxy-id="${proxy.proxyId}"]`,
        )!;
        expect(row.querySelector('[data-slot="proxy-name"]')?.textContent).toBe(proxy.name);
        expect(row.querySelector('[data-slot="proxy-os"]')?.textContent).toBe(proxy.osName);
      }
    },
  );

  it("binds once, then navigates straight to a child or its PTY parent", async () => {
    const first = openRelatedSession(navigateMock, "child-proxy", "child", "json", "Remote");
    expect(useAppStore.getState().proxySwitchTarget?.proxyId).toBe("child-proxy");
    void openRelatedSession(navigateMock, "other", "wrong", "json");
    expect(navigateMock).not.toHaveBeenCalled();
    await first;
    expect(selectProxy).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith("/chat/child?mode=json&proxy=child-proxy");
    expect(sendControl).toHaveBeenCalledWith({ type: "session_list_request" });
    await openRelatedSession(navigateMock, "proxy-online", "parent", "pty");
    expect(navigateMock).toHaveBeenLastCalledWith("/chat/parent?mode=pty&proxy=proxy-online");
    expect(navigateMock).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().proxySwitchTarget).toBeNull();
  });

  it("rejects a stale binding before mounting a foreign chat", async () => {
    selectProxy.mockResolvedValueOnce({ success: true, proxyId: "other", bindingId: "stale" });
    await openRelatedSession(navigateMock, "other", "child", "json");
    expect(clearBoundProxy).toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().selectedProxyId).toBe("proxy-online");
    expect(useAppStore.getState().proxySwitchTarget).toBeNull();
  });

  it("does not invent an OS subtitle when a proxy has not reported one", () => {
    renderSwitcher("page");
    expect(document.querySelector('[data-slot="proxy-os"]')).toBeNull();
  });

  it("keeps removal hidden until an offline mobile row is swiped", () => {
    renderSwitcher("page");

    expect(screen.queryByRole("button", { name: "显示移除 旧 Mac 操作" })).toBeNull();
    expect(screen.queryByRole("button", { name: "移除 旧 Mac" })).toBeNull();
    expect(
      document.querySelector('[data-slot="proxy-item"][data-proxy-id="proxy-online"]'),
    ).toHaveAttribute("data-online", "true");
    const offlineRow = document.querySelector(
      '[data-slot="proxy-item"][data-proxy-id="proxy-offline"]',
    );
    expect(offlineRow).toHaveAttribute("data-online", "false");
    expect(offlineRow).not.toHaveAttribute("data-revealed");
  });

  it("confirms the reconnect semantics before removing an offline mobile row", async () => {
    renderSwitcher("page");
    revealOfflineMobileRow();
    fireEvent.click(screen.getByRole("button", { name: "移除 旧 Mac" }));

    expect(screen.getByRole("heading", { name: "移除离线开发机？" })).toBeVisible();
    expect(screen.getByText(/不会阻止它再次连接/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "移除" }));

    await waitFor(() => expect(removeOfflineProxy).toHaveBeenCalledWith("proxy-offline"));
    expect(toastSuccess).toHaveBeenCalledWith("已移除 旧 Mac");
  });

  it("shows a desktop overflow menu only for the offline row", async () => {
    renderSwitcher("dropdown");
    fireEvent.click(screen.getByRole("button", { name: "当前连接：工作站" }));

    const offlineMenu = await screen.findByRole("button", { name: "旧 Mac 操作" });
    expect(screen.queryByRole("button", { name: "工作站 操作" })).toBeNull();

    pointerDown(offlineMenu);
    fireEvent.click(offlineMenu);
    const removeItem = await screen.findByText("移除开发机");
    fireEvent.click(removeItem);

    expect(await screen.findByRole("heading", { name: "移除离线开发机？" })).toBeVisible();
  });

  it("refuses a stale confirmation when the device has already come back online", async () => {
    renderSwitcher("page");
    revealOfflineMobileRow();
    fireEvent.click(screen.getByRole("button", { name: "移除 旧 Mac" }));
    useAppStore.setState({
      proxies: proxies.map((proxy) =>
        proxy.proxyId === "proxy-offline" ? { ...proxy, online: true } : proxy,
      ),
    });

    fireEvent.click(screen.getByRole("button", { name: "移除" }));

    expect(removeOfflineProxy).not.toHaveBeenCalled();
    expect(toastWarning).toHaveBeenCalledWith("这台开发机已重新上线，未移除");
  });

  it("activates each successful binding and rejects proxy info from the superseded binding", async () => {
    let resolveFirstInfo!: (value: ReturnType<typeof proxyInfo>) => void;
    let resolveFirstWeb!: (value: { epoch: string; revision: number; previews: never[] }) => void;
    let resolveFirstDevice!: (value: {
      epoch: string;
      revision: number;
      previews: never[];
    }) => void;
    requestProxyInfo
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof proxyInfo>>((resolve) => {
            resolveFirstInfo = resolve;
          }),
      )
      .mockResolvedValueOnce(proxyInfo("/new-binding"));
    requestWebPreviewList
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstWeb = resolve;
          }),
      )
      .mockResolvedValueOnce({ epoch: "web-new", revision: 1, previews: [] });
    requestDevicePreviewList
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstDevice = resolve;
          }),
      )
      .mockResolvedValueOnce({ epoch: "device-new", revision: 1, previews: [] });
    renderSwitcher("page");

    fireEvent.click(screen.getByRole("button", { name: /工作站/ }));
    await waitFor(() => expect(selectProxy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useAppStore.getState().proxySwitchTarget).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /工作站/ }));
    await waitFor(() => expect(selectProxy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useFileStore.getState().homePath).toBe("/new-binding"));
    await waitFor(() => {
      expect(usePreviewStore.getState().authoritative).toMatchObject({
        scope: { proxyId: "proxy-online", bindingId: "binding-2" },
        epoch: "web-new",
      });
      expect(useDevicePreviewStore.getState().authoritative).toMatchObject({
        scope: { proxyId: "proxy-online", bindingId: "binding-2" },
        epoch: "device-new",
      });
    });
    expect(previewController.getActiveScope()).toEqual({
      proxyId: "proxy-online",
      bindingId: "binding-2",
    });

    resolveFirstInfo(proxyInfo("/stale-binding", [{ id: "cmd", label: "CMD" }]));
    resolveFirstWeb({ epoch: "web-stale", revision: 99, previews: [] });
    resolveFirstDevice({ epoch: "device-stale", revision: 99, previews: [] });
    await Promise.resolve();
    await Promise.resolve();
    await waitFor(() => {
      expect(useFileStore.getState().homePath).toBe("/new-binding");
      expect(useAppStore.getState().terminalShells).toBeNull();
      expect(usePreviewStore.getState().authoritative?.epoch).toBe("web-new");
      expect(useDevicePreviewStore.getState().authoritative?.epoch).toBe("device-new");
    });
  });

  it("loads both authoritative preview lists even when proxy info fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    requestProxyInfo.mockRejectedValue(new Error("proxy info timeout"));
    renderSwitcher("page");

    fireEvent.click(screen.getByRole("button", { name: /工作站/ }));

    await waitFor(() => {
      expect(requestWebPreviewList).toHaveBeenCalledTimes(1);
      expect(requestDevicePreviewList).toHaveBeenCalledTimes(1);
    });
    expect(requestWebPreviewList).toHaveBeenCalledWith(
      { proxyId: "proxy-online", bindingId: "binding-1" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(requestDevicePreviewList).toHaveBeenCalledWith(
      { proxyId: "proxy-online", bindingId: "binding-1" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await waitFor(() => expect(errorSpy).toHaveBeenCalled());
    errorSpy.mockRestore();
  });

  it("leaves /remote-desktop on machine switch without creating a phantom desktop session on the target machine", async () => {
    const twoOnline = [
      { proxyId: "proxy-office", name: "办公室 Mac", version: "0.9.0", online: true, sessions: [] },
      { proxyId: "proxy-mini", name: "Mac mini", version: "0.9.0", online: true, sessions: [] },
    ];
    relayState.previewScope = { proxyId: "proxy-office", bindingId: "binding-office" };
    previewController.activate(
      {
        getPreviewScope,
        inspectStaticWebPreview: vi.fn(),
        requestWebPreviewCapability: vi.fn(),
        createWebPreview: vi.fn(),
        requestWebPreviewList,
        renameWebPreview: vi.fn(),
        reconnectWebPreview: vi.fn(),
        closeWebPreview: vi.fn(),
        requestDevicePreviewCapability: vi.fn(),
        requestDevicePreviewTargets: vi.fn(),
        requestDevicePreviewStream: vi.fn(),
        sendDevicePreviewInput: vi.fn(),
        claimDevicePreviewControl: vi.fn(),
        createDevicePreview: vi.fn(),
        requestDevicePreviewList,
        renameDevicePreview: vi.fn(),
        reconnectDevicePreview: vi.fn(),
        closeDevicePreview: vi.fn(),
        shutdownDevicePreview: vi.fn(),
      },
      relayState.previewScope,
    );
    useAppStore.setState({
      proxies: twoOnline,
      selectedProxyId: "proxy-office",
      selectedProxyName: "办公室 Mac",
      connected: true,
      proxyOnline: true,
    });
    requestDesktop.mockImplementation(async (scope: { proxyId: string }) => ({
      kind: "probe" as const,
      platform: "darwin" as const,
      username: "chenxi",
      state: scope.proxyId === "proxy-office" ? ("setup_required" as const) : ("ready" as const),
      authMethods: ["system_password" as const],
    }));

    function BoundShell() {
      const selectedProxyId = useAppStore((s) => s.selectedProxyId);
      const previewScope = usePreviewStore((s) => s.authoritative?.scope);
      const scope = previewScope?.proxyId === selectedProxyId ? (previewScope ?? null) : null;
      return (
        <RemoteDesktopBinding scope={scope}>
          <ProxySwitcher layout="dropdown" />
          <Routes>
            <Route path="/remote-desktop" element={<RemoteDesktopPage />} />
            <Route path="/sessions" element={<div data-testid="sessions-route">会话列表</div>} />
          </Routes>
        </RemoteDesktopBinding>
      );
    }

    render(
      <MemoryRouter initialEntries={["/remote-desktop"]}>
        <BoundShell />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(useRemoteDesktopStore.getState().byProxyId["proxy-office"]?.status).toBe(
        "setup_required",
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "当前连接：办公室 Mac" }));
    fireEvent.click(
      document.querySelector<HTMLElement>('[data-slot="proxy-item"][data-proxy-id="proxy-mini"]')!,
    );

    await waitFor(() => expect(screen.getByTestId("sessions-route")).toBeVisible());
    expect(navigateMock).toHaveBeenCalledWith("/sessions");
    expect(useRemoteDesktopStore.getState().byProxyId["proxy-mini"]).toBeUndefined();
    expect(useRemoteDesktopStore.getState().byProxyId["proxy-office"]?.status).toBe(
      "setup_required",
    );
    expect(requestDesktop.mock.calls.some(([scope]) => scope.proxyId === "proxy-mini")).toBe(false);
  });

  it("cleans up any stored remote desktop entry when an offline proxy is explicitly removed", async () => {
    useRemoteDesktopStore.getState().open("proxy-offline");
    useRemoteDesktopStore.getState().update("proxy-offline", { status: "auth" });
    renderSwitcher("page");
    revealOfflineMobileRow();
    fireEvent.click(screen.getByRole("button", { name: "移除 旧 Mac" }));
    fireEvent.click(screen.getByRole("button", { name: "移除" }));

    await waitFor(() => expect(removeOfflineProxy).toHaveBeenCalledWith("proxy-offline"));
    expect(useRemoteDesktopStore.getState().byProxyId["proxy-offline"]).toBeUndefined();
  });
});
