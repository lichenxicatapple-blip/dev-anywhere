import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteSubagent, SessionInfo } from "@dev-anywhere/shared";
import { useAppStore } from "@/stores/app-store";
import { useSessionStore } from "@/stores/session-store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SubagentLink } from "@/components/chat/subagent-link";
import { SessionList } from "./session-list";

const { sendControl, openRelatedSession, scope } = vi.hoisted(() => ({
  sendControl: vi.fn(() => true),
  openRelatedSession: vi.fn(),
  scope: { proxyId: "alpha", bindingId: "current" },
}));
vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: { getPreviewScope: () => scope, sendControl },
}));
vi.mock("@/services/proxy-navigation", () => ({ openRelatedSession }));
vi.mock("./history-list", () => ({ HistoryList: () => null }));
vi.mock("./create-session-dialog", () => ({ CreateSessionDialog: () => null }));
vi.mock("@/components/preview/create-frontend-preview-dialog", () => ({
  CreateFrontendPreviewDialog: () => null,
}));
vi.mock("@/components/preview/preview-list", () => ({ PreviewList: () => null }));

const parent: SessionInfo = {
  kind: "agent",
  mode: "pty",
  ptyOwner: "local-terminal",
  sessionId: "root",
  state: "working",
  name: "Root",
  provider: "codex",
  cwd: "/dev",
  lastActive: 100,
};
const local: SessionInfo = {
  kind: "agent",
  mode: "json",
  sessionId: "local",
  state: "waiting_approval",
  name: "Local",
  provider: "claude",
  cwd: "/dev",
  lastActive: 100,
  parentSessionId: "root",
  parentName: "Root",
  parentMode: "pty",
  parentProxyId: "alpha",
  approvalSince: 21,
};
const remote: RemoteSubagent = {
  proxyId: "beta",
  proxyName: "Beta",
  sessionId: "child",
  relationId: "link",
  parentSessionId: "root",
  provider: "kimi",
  name: "Child",
  state: "waiting_approval",
  proxyOnline: true,
  closing: false,
  approvalSince: 10,
};
beforeEach(() => {
  vi.clearAllMocks();
  scope.bindingId = "current";
  useAppStore.setState({
    selectedProxyId: "alpha",
    proxyOnline: true,
    connected: true,
    sidebarCollapsed: true,
    proxyListLoaded: true,
    proxySwitchTarget: null,
  });
  useSessionStore.setState(useSessionStore.getInitialState(), true);
  useSessionStore.getState().setSessions([parent, local], [], {
    bindingId: "current",
    revision: 1,
    remoteSubagents: [remote],
    subagentRevision: 2,
  });
});
afterEach(() => cleanup());

function renderList() {
  render(
    <MemoryRouter>
      <TooltipProvider>
        <SessionList layout="page" />
      </TooltipProvider>
    </MemoryRouter>,
  );
}

describe("subagent links and termination", () => {
  it("opens the oldest reachable approval and returns directly to a PTY parent", () => {
    const view = render(
      <MemoryRouter>
        <SubagentLink session={parent} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText("2 个子会话待审批"));
    expect(openRelatedSession).toHaveBeenLastCalledWith(
      expect.any(Function),
      "beta",
      "child",
      "json",
      "Beta",
    );
    act(() => useSessionStore.setState({ remoteSubagents: [{ ...remote, proxyOnline: false }] }));
    fireEvent.click(screen.getByText("子会话待审批"));
    expect(openRelatedSession).toHaveBeenLastCalledWith(
      expect.any(Function),
      "alpha",
      "local",
      "json",
      undefined,
    );
    act(() => useAppStore.setState({ selectedProxyId: "beta" }));
    view.rerender(
      <MemoryRouter>
        <SubagentLink session={local} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText("↳ Root"));
    expect(openRelatedSession).toHaveBeenLastCalledWith(
      expect.any(Function),
      "alpha",
      "root",
      "pty",
    );
  });

  it.each([true, false])(
    "only confirms remote termination on the captured binding (current=%s)",
    async (current) => {
      renderList();
      const row = screen.getByText("Beta").closest("li")!;
      fireEvent.click(within(row).getByRole("button", { name: /Child/ }));
      expect(openRelatedSession).toHaveBeenCalledWith(
        expect.any(Function),
        "beta",
        "child",
        "json",
        "Beta",
      );
      fireEvent(
        within(row).getByRole("button", { name: "会话操作" }),
        new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
      );
      fireEvent.click(await screen.findByRole("menuitem", { name: "终止会话" }));
      if (!current) scope.bindingId = "replacement";
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: "终止会话" }),
      );
      if (current)
        expect(sendControl).toHaveBeenCalledWith({
          type: "subagent_close",
          relationId: "link",
          parentSessionId: "root",
          bindingId: "current",
        });
      else expect(sendControl).not.toHaveBeenCalled();
      expect(row).toBeInTheDocument();
      expect(useSessionStore.getState().remoteSubagents).toEqual([remote]);
      act(() => useSessionStore.setState({ remoteSubagents: [{ ...remote, closing: true }] }));
      expect(within(row).getByText("正在终止")).toBeTruthy();
      act(() => useSessionStore.setState({ remoteSubagents: [] }));
      expect(row).not.toBeInTheDocument();
    },
  );

  it("opens foreign child sessions in a new tab from desktop sidebar while keeping mobile in-app", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    openRelatedSession.mockClear();
    try {
      const view = render(
        <MemoryRouter>
          <TooltipProvider>
            <SessionList layout="sidebar" />
          </TooltipProvider>
        </MemoryRouter>,
      );
      const desktopRow = screen.getByText("Beta").closest("li")!;
      fireEvent.click(within(desktopRow).getByRole("button", { name: /Child/ }));
      expect(openSpy).toHaveBeenCalledWith(
        "#/chat/child?mode=json&proxy=beta",
        "_blank",
        "noopener,noreferrer",
      );
      expect(openRelatedSession).not.toHaveBeenCalled();

      view.unmount();
      renderList();
      const mobileRow = screen.getByText("Beta").closest("li")!;
      fireEvent.click(within(mobileRow).getByRole("button", { name: /Child/ }));
      expect(openRelatedSession).toHaveBeenCalledWith(
        expect.any(Function),
        "beta",
        "child",
        "json",
        "Beta",
      );
    } finally {
      openSpy.mockRestore();
    }
  });
});
