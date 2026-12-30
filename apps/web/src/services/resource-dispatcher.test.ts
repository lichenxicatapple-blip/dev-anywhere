import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewController } from "./preview-controller";
import type { CommandEntry } from "@dev-anywhere/shared";
import { useCommandStore } from "@/stores/command-store";
import { useAppStore } from "@/stores/app-store";
import { useFileStore } from "@/stores/file-store";
import { useSessionControlsStore } from "@/stores/session-controls-store";
import { applySessionResources, dispatchResourceMessage } from "./resource-dispatcher";

const unavailableAgentCli = {
  claude: { available: false },
  codex: { available: false },
  kimi: { available: false },
  cursor: { available: false },
  antigravity: { available: false, notReported: true },
  grok: { available: false, notReported: true },
};

function command(name: string): CommandEntry {
  return { name, description: name, source: "test" };
}

describe("resource-dispatcher", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    useSessionControlsStore.getState().clear();
    useCommandStore.setState(useCommandStore.getInitialState(), true);
    useFileStore.setState(useFileStore.getInitialState(), true);
    useAppStore.setState(useAppStore.getInitialState(), true);
  });

  it("updates machine info from a current proxy push and clears omitted shell capabilities", () => {
    useAppStore.setState({ selectedProxyId: "windows", connected: true, proxyOnline: true });
    vi.spyOn(previewController, "getActiveScope").mockReturnValue({
      proxyId: "windows",
      bindingId: "b1",
    });
    dispatchResourceMessage({
      type: "proxy_info",
      homePath: "C:/Users/dev",
      agentCli: unavailableAgentCli,
      terminalShells: [{ id: "cmd", label: "CMD" }],
    });
    expect(useFileStore.getState().homePath).toBe("C:/Users/dev");
    expect(useFileStore.getState().agentCli).toEqual(unavailableAgentCli);
    expect(useAppStore.getState().terminalShells).toEqual([{ id: "cmd", label: "CMD" }]);
    dispatchResourceMessage({
      type: "proxy_info",
      homePath: "/home/dev",
      agentCli: unavailableAgentCli,
    });
    expect(useAppStore.getState().terminalShells).toBeNull();
  });

  it("leaves requested machine snapshots to binding-scoped callers", () => {
    useAppStore.setState({ selectedProxyId: "linux", proxyOnline: true });
    const currentAgentCli = {
      ...unavailableAgentCli,
      codex: { available: true, command: "/usr/local/bin/codex" },
    };
    useFileStore.setState({ homePath: "/home/dev", agentCli: currentAgentCli });
    dispatchResourceMessage({
      type: "proxy_info",
      requestId: "old-windows-request",
      homePath: "C:/Users/dev",
      agentCli: unavailableAgentCli,
      terminalShells: [{ id: "cmd", label: "CMD" }],
    });
    expect(useFileStore.getState().homePath).toBe("/home/dev");
    expect(useFileStore.getState().agentCli).toEqual(currentAgentCli);
    expect(useAppStore.getState().terminalShells).toBeNull();
  });

  it.each([
    { selectedProxyId: null, proxyOnline: false, proxySwitchTarget: null },
    { selectedProxyId: "linux", proxyOnline: false, proxySwitchTarget: null },
    {
      selectedProxyId: "linux",
      connected: true,
      proxyOnline: true,
      proxySwitchTarget: { proxyId: "windows", name: "Windows" },
    },
  ])("ignores machine pushes without an active stable binding: %j", (binding) => {
    useAppStore.setState(binding);
    const currentFileState = useFileStore.getState();
    dispatchResourceMessage({
      type: "proxy_info",
      homePath: "C:/Users/dev",
      agentCli: unavailableAgentCli,
      terminalShells: [{ id: "cmd", label: "CMD" }],
    });
    expect(useFileStore.getState().homePath).toBe(currentFileState.homePath);
    expect(useFileStore.getState().agentCli).toBe(currentFileState.agentCli);
    expect(useAppStore.getState().terminalShells).toBeNull();
  });

  it("caches a scoped push without exposing it in another active session", () => {
    useCommandStore.getState().setActiveSession("s1");
    useCommandStore.getState().setSessionCommands("s1", [command("/s1")]);

    dispatchResourceMessage({
      type: "command_list_push",
      sessionId: "s2",
      commands: [command("/s2")],
    });

    expect(useCommandStore.getState().commands.map((entry) => entry.name)).toEqual(["/s1"]);
    expect(useCommandStore.getState().commandsBySessionId.s2[0].name).toBe("/s2");
  });

  it("applies scoped model snapshots and live updates independently of other sessions", () => {
    const controls = { models: [{ id: "a", label: "A" }], canCompact: true };
    const snapshot = {
      sessionId: "s1",
      commands: [command("/help"), command("/review")],
      groups: [],
    };
    applySessionResources({ ...snapshot, controls });
    expect(useCommandStore.getState().commandsBySessionId.s1).toEqual([command("/review")]);
    dispatchResourceMessage({
      type: "session_controls_push",
      sessionId: "s2",
      controls: { models: [], canCompact: false },
    });
    dispatchResourceMessage({
      type: "session_controls_push",
      sessionId: "s1",
      controls: { ...controls, currentModelId: "a" },
    });
    expect(useSessionControlsStore.getState().bySessionId).toEqual({
      s1: { ...controls, currentModelId: "a" },
      s2: { models: [], canCompact: false },
    });
    dispatchResourceMessage({
      type: "session_resources_response",
      requestId: "unmatched",
      ...snapshot,
    });
    expect(useSessionControlsStore.getState().bySessionId.s1?.currentModelId).toBe("a");
    applySessionResources(snapshot);
    expect(useSessionControlsStore.getState().bySessionId.s1).toBeUndefined();
  });

  it("updates the visible list when a scoped push belongs to the active session", () => {
    useCommandStore.getState().setActiveSession("s1");

    dispatchResourceMessage({
      type: "command_list_push",
      sessionId: "s1",
      commands: [command("/active")],
    });

    expect(useCommandStore.getState().commands.map((entry) => entry.name)).toEqual(["/active"]);
  });

  it("leaves requested directory responses to the requesting loader", () => {
    dispatchResourceMessage({
      type: "dir_list_response",
      requestId: "normal-list",
      path: "/workspace",
      includeHidden: false,
      entries: [{ name: "src", isDir: true }],
    });
    dispatchResourceMessage({
      type: "dir_list_response",
      requestId: "hidden-list",
      path: "/workspace",
      includeHidden: true,
      entries: [
        { name: ".git", isDir: true },
        { name: "src", isDir: true },
      ],
    });

    const state = useFileStore.getState();
    expect(state.tree.has("/workspace")).toBe(false);
    expect(state.treeWithHidden.has("/workspace")).toBe(false);
  });

  it("writes file-tree snapshots only to the normal cache", () => {
    useFileStore.getState().setDirEntries("/workspace", [{ name: ".env", isDir: false }], true);

    dispatchResourceMessage({
      type: "file_tree_push",
      groups: [{ path: "/workspace", entries: [{ name: "src", isDir: true }] }],
    });

    const state = useFileStore.getState();
    expect(state.tree.get("/workspace")).toEqual([{ name: "src", isDir: true }]);
    expect(state.treeWithHidden.get("/workspace")).toEqual([{ name: ".env", isDir: false }]);
  });
});
