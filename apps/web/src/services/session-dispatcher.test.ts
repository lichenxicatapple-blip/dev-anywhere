import { beforeEach, describe, expect, it } from "vitest";
import type { MessageEnvelope, SessionExitInfo, SessionInfo } from "@dev-anywhere/shared";
import { useAppStore } from "@/stores/app-store";
import { usePreviewStore } from "@/stores/preview-store";
import { useChatStore } from "@/stores/chat-store";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { sessionPreferenceKey, useSessionStore } from "@/stores/session-store";
import { createSessionMessageHandler } from "./session-dispatcher";

function session(sessionId: string, state: SessionInfo["state"] = "idle"): SessionInfo {
  return {
    sessionId,
    kind: "agent",
    state,
    provider: "claude",
    mode: "json",
    cwd: "/tmp/project",
    lastActive: 1,
  };
}

function envelope(
  type: "session_list" | "session_status",
  payload: Record<string, unknown>,
  timestamp = 1,
): MessageEnvelope {
  return {
    type,
    ...(type === "session_status" ? { sessionId: String(payload.sessionId) } : {}),
    payload,
    seq: 1,
    timestamp,
    source: "proxy",
    version: "1.0",
  } as MessageEnvelope;
}

describe("session-dispatcher lifecycle reconciliation", () => {
  beforeEach(() => {
    useAppStore.setState({ selectedProxyId: "proxy-1" });
    useSessionStore.setState({
      sessions: [],
      recentExitsBySessionId: {},
      sessionListLoaded: false,
      codexActiveWriterConflict: null,
    });
    useChatStore.getState().clearAllSessions();
  });

  it("keeps remote children out of local session caches and orders summaries within a binding", () => {
    const preview = usePreviewStore.getState();
    const scope = { proxyId: "proxy-1", bindingId: "binding-a" };
    preview.activateScope(scope);
    const remote = {
      parentSessionId: "root",
      relationId: "r",
      sessionId: "child",
      proxyId: "other",
      proxyName: "Win",
      proxyOnline: true,
      closing: false,
      provider: "codex",
      state: "idle",
    };
    const handler = createSessionMessageHandler();
    const send = (revision: number, children: unknown[]) =>
      handler(
        envelope(
          "session_list",
          {
            sessions: revision === 2 ? [] : [session("root")],
            remoteSubagents: children,
            subagentRevision: revision,
          },
          250,
        ),
      );
    try {
      useChatStore.getState().setInputDraft("child", "wrong machine");
      send(3, [remote]);
      send(2, []);
      expect(useSessionStore.getState().sessions.map((s) => s.sessionId)).toEqual(["root"]);
      expect(useSessionStore.getState().remoteSubagents).toEqual([remote]);
      expect(useChatStore.getState().bySessionId.child).toBeUndefined();
      send(4, []);
      send(3, [remote]);
      expect(useSessionStore.getState().remoteSubagents).toEqual([]);
      preview.activateScope({ ...scope, bindingId: "binding-b" });
      send(1, [remote]);
      expect(useSessionStore.getState().remoteSubagents).toEqual([remote]);
      useSessionStore.getState().prepareForProxySwitch("Next");
      expect(useSessionStore.getState().remoteSubagents).toEqual([]);
    } finally {
      usePreviewStore.setState(usePreviewStore.getInitialState(), true);
    }
  });

  it("keeps newer layout snapshots in the same millisecond, resetting revisions and pending edits on rebind", () => {
    const preview = usePreviewStore.getState();
    const scope = { proxyId: "proxy-1", bindingId: "binding-a" };
    preview.activateScope(scope);
    try {
      const handle = createSessionMessageHandler();
      const layout = { pinnedSessionIds: ["s1"], order: [], groups: [] };
      const list = envelope("session_list", { sessions: [session("s1")], layout }, 500);
      handle({ ...list, seq: 8 });
      const older = envelope(
        "session_list",
        { sessions: [], layout: { ...layout, pinnedSessionIds: [] } },
        500,
      );
      handle({ ...older, seq: 7 });
      expect(useSessionStore.getState()).toMatchObject({
        layoutRevision: 8,
        sessionLayout: layout,
        sessions: [session("s1")],
      });
      const edit = {
        kind: "move_session",
        sessionId: "s1",
        destination: { kind: "top", side: "before" },
      } as const;
      useSessionStore.setState({ pendingLayoutChanges: [edit] });
      handle({ ...list, seq: 9 });
      expect(useSessionStore.getState().pendingLayoutChanges).toEqual([edit]);
      preview.activateScope({ ...scope, bindingId: "binding-b" });
      handle({ ...older, seq: 1, timestamp: 100 });
      expect(useSessionStore.getState()).toMatchObject({
        layoutRevision: 1,
        sessions: [],
        pendingLayoutChanges: [],
        layoutBindingId: "binding-b",
      });
    } finally {
      usePreviewStore.setState(usePreviewStore.getInitialState(), true);
    }
  });

  it("keeps voice preferences through reconnect and prunes scoped exits, status and explicit termination", () => {
    useAppStore.setState({ selectedProxyId: "proxy:1" });
    const otherKey = sessionPreferenceKey("proxy", "1:s1")!;
    const key = (id: string) => sessionPreferenceKey("proxy:1", id)!;
    expect(key("s1")).toBe("proxy%3A1:s1");
    const store = useSessionStore.getState();
    store.setVoiceAutoStart(otherKey, true);
    for (const id of ["s1", "s2", "s3", "s4"]) store.setVoiceAutoStart(key(id), true);
    const handler = createSessionMessageHandler();
    handler(envelope("session_list", { sessions: [] }, 100));
    handler(envelope("session_list", { sessions: [session("s1", "terminated")] }, 50));
    expect(Object.keys(useSessionStore.getState().voiceAutoStartBySessionKey)).toHaveLength(5);
    handler(
      envelope(
        "session_list",
        { sessions: [session("s1", "terminated")], recentExits: [{ sessionId: "s2" }] },
        200,
      ),
    );
    handler(envelope("session_status", { sessionId: "s3", state: "terminated", lastActive: 203 }));
    store.removeSession("s4");
    expect(useSessionStore.getState().voiceAutoStartBySessionKey).toEqual({ [otherKey]: true });
    expect(localStorage.getItem(STORAGE_KEYS.voicePilotAutoStartSessions)).toBe(
      JSON.stringify({ [otherKey]: true }),
    );
    store.setVoiceAutoStart(otherKey, false);
    expect(localStorage.getItem(STORAGE_KEYS.voicePilotAutoStartSessions)).toBeNull();
  });

  it("prunes chat slices that are absent from the authoritative session list", () => {
    useChatStore.getState().setInputDraft("alive", "keep");
    useChatStore.getState().setInputDraft("removed", "discard");

    createSessionMessageHandler()(envelope("session_list", { sessions: [session("alive")] }));

    expect(Object.keys(useChatStore.getState().bySessionId)).toEqual(["alive"]);
    expect(useChatStore.getState().bySessionId.alive.inputDraft).toBe("keep");
  });

  it("ignores an older empty list that arrives after a reconnected terminal list", () => {
    useChatStore.getState().setInputDraft("reconnected", "keep");
    const handler = createSessionMessageHandler();

    handler(envelope("session_list", { sessions: [session("reconnected")] }, 200));
    handler(envelope("session_list", { sessions: [] }, 100));

    expect(useSessionStore.getState().sessions.map((item) => item.sessionId)).toEqual([
      "reconnected",
    ]);
    expect(useChatStore.getState().bySessionId.reconnected.inputDraft).toBe("keep");
  });

  it("receives exits with the active list and keeps them after chat slices are pruned", () => {
    const exit: SessionExitInfo = {
      sessionId: "ended",
      endedAt: 100,
      kind: "agent",
      provider: "codex",
      reason: "process-exit",
      exitCode: 1,
      details: "startup failed",
    };
    useChatStore.getState().setInputDraft("ended", "discard");
    const handler = createSessionMessageHandler();
    handler(envelope("session_list", { sessions: [], recentExits: [exit] }, 200));

    expect(useChatStore.getState().bySessionId.ended).toBeUndefined();
    expect(useSessionStore.getState().recentExitsBySessionId.ended).toEqual(exit);

    handler(envelope("session_list", { sessions: [], recentExits: [] }, 100));
    expect(useSessionStore.getState().recentExitsBySessionId.ended).toEqual(exit);

    // A fresh authoritative list clears diagnostics when the process channel recovers.
    handler(envelope("session_list", { sessions: [session("ended")], recentExits: [] }, 300));
    expect(useSessionStore.getState().recentExitsBySessionId).toEqual({});
  });

  it("restores server-provided exit details after a fresh page load", () => {
    createSessionMessageHandler()(
      envelope("session_list", {
        sessions: [],
        recentExits: [
          {
            sessionId: "from-before-refresh",
            endedAt: 100,
            kind: "agent",
            provider: "codex",
            reason: "process-exit",
            exitCode: 1,
          },
        ],
      }),
    );
    expect(useSessionStore.getState().sessionListLoaded).toBe(true);
    expect(useSessionStore.getState().recentExitsBySessionId["from-before-refresh"]).toMatchObject({
      exitCode: 1,
      reason: "process-exit",
    });
  });

  it("accepts an older clock after an explicit proxy switch reset", () => {
    const handler = createSessionMessageHandler();
    handler(envelope("session_list", { sessions: [session("old-binding")] }, 200));

    useSessionStore.getState().prepareForProxySwitch("Other proxy");
    useAppStore.setState({ selectedProxyId: "proxy-2" });
    handler(envelope("session_list", { sessions: [session("new-binding")] }, 10));

    expect(useSessionStore.getState().sessions.map((item) => item.sessionId)).toEqual([
      "new-binding",
    ]);
  });

  it("fails the active turn and clears approvals when the worker channel errors", () => {
    useSessionStore.setState({ sessions: [session("s1", "waiting_approval")] });
    useChatStore.getState().addApprovalRequest("s1", {
      requestId: "req-1",
      toolName: "Bash",
      input: { command: "pwd" },
      status: "pending",
    });

    createSessionMessageHandler()(
      envelope("session_status", { sessionId: "s1", state: "error", lastActive: 2 }),
    );

    expect(useSessionStore.getState().sessions[0].state).toBe("error");
    expect(useChatStore.getState().bySessionId.s1.pendingApprovals).toEqual([]);
  });

  it("leaves request-scoped history responses to the proxy-checked request owner", () => {
    useSessionStore.setState({
      historySessions: [
        {
          id: "current",
          title: "Current proxy",
          projectDir: "/current",
          updatedAt: 1,
          provider: "claude",
        },
      ],
    });

    createSessionMessageHandler()({
      type: "session_history_response",
      requestId: "history-old-proxy",
      success: true,
      sessions: [
        {
          id: "stale",
          title: "Old proxy",
          projectDir: "/old",
          updatedAt: 2,
          provider: "claude",
        },
      ],
    });

    expect(useSessionStore.getState().historySessions.map((item) => item.id)).toEqual(["current"]);
  });

  it("does not revive a timed-out history load when its late response arrives", () => {
    const current = {
      id: "current",
      title: "Last known history",
      projectDir: "/current",
      updatedAt: 1,
      provider: "claude" as const,
    };
    useSessionStore.setState({
      historySessions: [current],
      historyLoadStatus: "error",
      historyLoadGeneration: 7,
    });

    createSessionMessageHandler()({
      type: "session_history_response",
      requestId: "timed-out-request",
      success: true,
      sessions: [
        {
          id: "late",
          title: "Late response",
          projectDir: "/late",
          updatedAt: 2,
          provider: "claude",
        },
      ],
    });

    expect(useSessionStore.getState()).toMatchObject({
      historySessions: [current],
      historyLoadStatus: "error",
      historyLoadGeneration: 7,
    });
  });

  it("surfaces a late Codex active-writer failure through global session state", () => {
    createSessionMessageHandler()({
      type: "session_runtime_error",
      sessionId: "failed-pty",
      errorCode: "SESSION_ALREADY_ACTIVE",
      error: "another writer",
      activeWriterPid: 46559,
    });

    expect(useSessionStore.getState().codexActiveWriterConflict).toEqual({
      activeWriterPid: 46559,
    });
  });
});
