import { describe, expect, it, vi } from "vitest";
import { MessageEnvelopeSchema, RelayControlSchema, SessionState } from "@dev-anywhere/shared";
import { HookEventRouter } from "#src/serve/hook-event-router.js";
import { AgentStatusRegistry } from "#src/serve/agent-status-registry.js";
import { createRelayConnectionFake } from "./test-fakes.js";

describe("HookEventRouter", () => {
  it("uses the new main-session directory from Claude's CwdChanged hook", () => {
    const updateSessionCwd = vi.fn(() => true);
    const router = new HookEventRouter({
      relayConnection: createRelayConnectionFake().relayConnection,
      agentStatusRegistry: new AgentStatusRegistry(),
      changeSessionState: () => false,
      updateSessionCwd,
      nextSeq: () => 1,
    });
    router.handle({
      sessionId: "s1",
      provider: "claude",
      event: "PostToolUse",
      payload: { tool_input: { cwd: "/only-this-tool" } },
    });
    router.handle({
      sessionId: "s1",
      provider: "claude",
      event: "CwdChanged",
      payload: { old_cwd: "/before", new_cwd: "/after" },
    });
    expect(updateSessionCwd.mock.calls).toEqual([["s1", "/after"]]);
  });

  it("maps lifecycle hook events to session state", () => {
    const states: Array<[string, SessionState]> = [];
    const relay = createRelayConnectionFake();
    let seq = 0;
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState: (sessionId, state) => {
        states.push([sessionId, state]);
        return true;
      },
      nextSeq: () => ++seq,
    });

    router.handle({ sessionId: "s1", provider: "claude", event: "SessionStart", payload: {} });
    router.handle({ sessionId: "s1", provider: "claude", event: "UserPromptSubmit", payload: {} });
    router.handle({ sessionId: "s1", provider: "claude", event: "Stop", payload: {} });

    expect(states).toEqual([
      ["s1", SessionState.IDLE],
      ["s1", SessionState.WORKING],
      ["s1", SessionState.IDLE],
    ]);
    const statuses = relay.raw.map((raw) => RelayControlSchema.parse(JSON.parse(raw)));
    expect(statuses.map((msg) => (msg.type === "agent_status" ? msg.payload.phase : ""))).toEqual([
      "idle",
      "thinking",
      "idle",
    ]);
    expect(agentStatusRegistry.get("s1")?.phase).toBe("idle");
  });

  it.each(["UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure"])(
    "projects %s to both PTY and agent state and clears the turn on Stop, SessionStart or cleanup",
    (event) => {
      const relay = createRelayConnectionFake();
      const changeSessionState = vi.fn(() => true);
      let seq = 0;
      const router = new HookEventRouter({
        relayConnection: relay.relayConnection,
        agentStatusRegistry: new AgentStatusRegistry(),
        changeSessionState,
        getSessionMode: () => "pty",
        nextSeq: () => ++seq,
      });
      const handle = (event: string) =>
        router.handle({ sessionId: "pty", provider: "claude", event, payload: {} });
      for (const end of ["SessionStart", "Stop"]) {
        handle(event);
        expect(router.isHookTurnActive("pty")).toBe(true);
        expect(router.isHookTurnActive("other")).toBe(false);
        expect(changeSessionState).toHaveBeenLastCalledWith("pty", SessionState.WORKING);
        handle(end);
        expect(router.isHookTurnActive("pty")).toBe(false);
        expect(changeSessionState).toHaveBeenLastCalledWith("pty", SessionState.IDLE);
      }
      const messages = relay.raw.map((raw) => RelayControlSchema.parse(JSON.parse(raw)));
      expect(
        messages.filter((msg) => msg.type === "pty_state").map((msg) => msg.payload.state),
      ).toEqual(["working", "turn_complete", "working", "turn_complete"]);
      expect(messages.filter((msg) => msg.type === "agent_status").at(-1)?.payload.phase).toBe(
        "idle",
      );
      handle(event);
      router.clearSession("pty");
      expect(router.isHookTurnActive("pty")).toBe(false);
    },
  );

  it("guards in-flight Cursor plugin tools without hanging when Cursor omits Stop", async () => {
    vi.useFakeTimers();
    try {
      const relay = createRelayConnectionFake();
      const changeSessionState = vi.fn(() => true);
      let seq = 0;
      const router = new HookEventRouter({
        relayConnection: relay.relayConnection,
        agentStatusRegistry: new AgentStatusRegistry(),
        changeSessionState,
        getSessionMode: () => "pty",
        nextSeq: () => ++seq,
      });

      router.handle({
        sessionId: "cursor-pty",
        provider: "cursor",
        event: "PreToolUse",
        toolCallId: "call-1",
        payload: { tool_name: "Shell" },
      });
      expect(router.isHookTurnActive("cursor-pty")).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(router.isHookTurnActive("cursor-pty")).toBe(true);

      router.handle({
        sessionId: "cursor-pty",
        provider: "cursor",
        event: "PostToolUse",
        toolCallId: "call-1",
        payload: { tool_name: "Shell" },
      });
      // Post-tool settle stays guarded against stale idle guesses until streaming finishes.
      expect(router.isHookTurnActive("cursor-pty")).toBe(true);

      // Post-tool streaming refreshes the 3s fallback settle until Cursor finishes responding.
      await vi.advanceTimersByTimeAsync(2_000);
      router.onPtyOutput("cursor-pty");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(router.isHookTurnActive("cursor-pty")).toBe(true);
      expect(changeSessionState).toHaveBeenLastCalledWith("cursor-pty", SessionState.WORKING);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(router.isHookTurnActive("cursor-pty")).toBe(false);
      expect(changeSessionState).toHaveBeenLastCalledWith("cursor-pty", SessionState.IDLE);
      const ptyStates = relay.raw
        .map((raw) => RelayControlSchema.parse(JSON.parse(raw)))
        .filter((msg) => msg.type === "pty_state")
        .map((msg) => msg.payload.state);
      expect(ptyStates.at(-1)).toBe("turn_complete");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure"])(
    "records %s without overwriting a concurrent tool's pending permission",
    (event) => {
      const relay = createRelayConnectionFake();
      const changeSessionState = vi.fn(() => true);
      const registry = new AgentStatusRegistry();
      const pending = new Set(["pty"]);
      let seq = 0;
      const router = new HookEventRouter({
        relayConnection: relay.relayConnection,
        changeSessionState,
        agentStatusRegistry: registry,
        getSessionMode: () => "pty",
        hasPendingApprovals: (id) => pending.has(id),
        nextSeq: () => ++seq,
      });
      const session = { sessionId: "pty", provider: "claude" } as const;
      router.handle({
        ...session,
        event: "PermissionRequest",
        requestId: "tool-a",
        payload: { tool_name: "Bash", tool_input: { command: "pwd" } },
      });
      const waiting = registry.get("pty");
      expect(waiting).toMatchObject({
        phase: "waiting_permission",
        permissionRequest: { requestId: "tool-a" },
      });
      const otherTool = { ...session, event, payload: { tool_name: "Read" } };
      router.handle(otherTool);
      expect(router.isHookTurnActive("pty")).toBe(true);
      expect(changeSessionState.mock.calls).toEqual([["pty", SessionState.WAITING_APPROVAL]]);
      expect(registry.get("pty")).toBe(waiting);
      expect(relay.raw).toHaveLength(1);
      expect(relay.envelopes).toHaveLength(1);

      pending.delete("pty");
      router.handle(otherTool);
      expect(changeSessionState).toHaveBeenLastCalledWith("pty", SessionState.WORKING);
      expect(JSON.parse(relay.raw[1])).toMatchObject({
        type: "pty_state",
        payload: { state: "working" },
      });
      expect(registry.get("pty")?.phase).not.toBe("waiting_permission");
    },
  );

  it("emits MessageEnvelope-valid tool_use_request for hook PermissionRequest", () => {
    const relay = createRelayConnectionFake();
    const states: Array<[string, SessionState]> = [];
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState: (sessionId, state) => {
        states.push([sessionId, state]);
        return true;
      },
      nextSeq: () => 7,
    });

    router.handle({
      sessionId: "s1",
      provider: "claude",
      event: "PermissionRequest",
      requestId: "req-1",
      payload: {
        tool_name: "Bash",
        tool_input: { command: "pwd" },
      },
    });

    expect(states).toEqual([["s1", SessionState.WAITING_APPROVAL]]);
    expect(relay.raw).toHaveLength(1);
    const status = RelayControlSchema.parse(JSON.parse(relay.raw[0]));
    expect(status.type).toBe("agent_status");
    if (status.type === "agent_status") {
      expect(status.payload).toMatchObject({
        provider: "claude",
        phase: "waiting_permission",
        seq: 7,
        toolName: "Bash",
        toolInput: { command: "pwd" },
        permissionRequest: {
          requestId: "req-1",
          toolName: "Bash",
          input: { command: "pwd" },
        },
      });
      expect(status.payload.updatedAt).toBeTypeOf("number");
    }
    expect(agentStatusRegistry.get("s1")?.phase).toBe("waiting_permission");
    expect(relay.envelopes).toHaveLength(1);
    const parsed = MessageEnvelopeSchema.safeParse(relay.envelopes[0]);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    if (!parsed.success || parsed.data.type !== "tool_use_request") return;
    expect(parsed.data.seq).toBe(7);
    expect(parsed.data.sessionId).toBe("s1");
    expect(parsed.data.payload).toEqual({
      toolName: "Bash",
      toolId: "req-1",
      parameters: { command: "pwd" },
    });
  });

  it("treats hook PreToolUse as non-blocking tool-use telemetry", () => {
    const relay = createRelayConnectionFake();
    const states: Array<[string, SessionState]> = [];
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState: (sessionId, state) => {
        states.push([sessionId, state]);
        return true;
      },
      nextSeq: () => 8,
    });

    router.handle({
      sessionId: "s1",
      provider: "claude",
      event: "PreToolUse",
      requestId: "toolu-1",
      payload: {
        tool_name: "Bash",
        tool_input: { command: "pwd" },
      },
    });

    expect(states).toEqual([["s1", SessionState.WORKING]]);
    expect(relay.raw).toHaveLength(1);
    const status = RelayControlSchema.parse(JSON.parse(relay.raw[0]));
    expect(status.type).toBe("agent_status");
    if (status.type === "agent_status") {
      expect(status.payload).toMatchObject({
        provider: "claude",
        phase: "tool_use",
        seq: 8,
        toolName: "Bash",
        toolInput: { command: "pwd" },
      });
    }
    expect(relay.envelopes).toHaveLength(0);
  });

  // 审批解除路径按 outcome × mode 四档行为：
  //   PTY + allow → WORKING（OSC 信号将驱动后续状态）
  //   PTY + deny  → IDLE（FSM 直接接受）
  //   JSON + allow → WORKING（让 UI 立即退出等待审批并恢复响应中状态）
  //   JSON + deny  → IDLE
  it("PTY + allow hook permission resolution → WORKING", () => {
    const relay = createRelayConnectionFake();
    const states: Array<[string, SessionState]> = [];
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState: (sessionId, state) => {
        states.push([sessionId, state]);
        return true;
      },
      getSessionMode: () => "pty",
      nextSeq: () => 9,
    });

    router.onPermissionResolved("s1", "codex", "req-1", "allow", {
      toolName: "Bash",
      toolInput: { command: "pwd" },
    });

    expect(states).toEqual([["s1", SessionState.WORKING]]);
    expect(relay.raw).toHaveLength(1);
    const status = RelayControlSchema.parse(JSON.parse(relay.raw[0]));
    expect(status.type).toBe("agent_status");
    if (status.type === "agent_status") {
      expect(status.payload).toMatchObject({
        provider: "codex",
        phase: "tool_use",
        seq: 9,
        permissionResolution: { requestId: "req-1", outcome: "allow" },
      });
    }
    expect(agentStatusRegistry.get("s1")?.phase).toBe("tool_use");
  });

  it("PTY + deny hook permission resolution → IDLE without an intermediate WORKING", () => {
    const relay = createRelayConnectionFake();
    const states: Array<[string, SessionState]> = [];
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState: (sessionId, state) => {
        states.push([sessionId, state]);
        return true;
      },
      getSessionMode: () => "pty",
      nextSeq: () => 10,
    });

    router.onPermissionResolved("s1", "claude", "req-1", "deny", {
      toolName: "Bash",
      toolInput: { command: "pwd" },
    });

    // deny 不需要中间的 WORKING，直接回 IDLE：避免向 FSM 发起冗余转换
    expect(states).toEqual([["s1", SessionState.IDLE]]);
    expect(agentStatusRegistry.get("s1")?.phase).toBe("idle");
  });

  it("JSON + allow hook permission resolution → WORKING", () => {
    const relay = createRelayConnectionFake();
    const states: Array<[string, SessionState]> = [];
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState: (sessionId, state) => {
        states.push([sessionId, state]);
        return true;
      },
      getSessionMode: () => "json",
      nextSeq: () => 11,
    });

    router.onPermissionResolved("s1", "claude", "req-1", "allow");

    expect(states).toEqual([["s1", SessionState.WORKING]]);
    // agent_status 仍要 emit，让 UI 反馈"工具被批准"
    const status = RelayControlSchema.parse(JSON.parse(relay.raw[0]));
    if (status.type === "agent_status") {
      expect(status.payload.phase).toBe("tool_use");
      expect(status.payload.permissionResolution).toEqual({ requestId: "req-1", outcome: "allow" });
    }
  });

  it("JSON + deny hook permission resolution → IDLE", () => {
    const relay = createRelayConnectionFake();
    const states: Array<[string, SessionState]> = [];
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState: (sessionId, state) => {
        states.push([sessionId, state]);
        return true;
      },
      getSessionMode: () => "json",
      nextSeq: () => 12,
    });

    router.onPermissionResolved("s1", "claude", "req-1", "deny");

    expect(states).toEqual([["s1", SessionState.IDLE]]);
    expect(agentStatusRegistry.get("s1")?.phase).toBe("idle");
  });

  it("Kimi ACP reject keeps the prompt WORKING until its terminal event", () => {
    const relay = createRelayConnectionFake();
    const states: Array<[string, SessionState]> = [];
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState: (sessionId, state) => {
        states.push([sessionId, state]);
        return true;
      },
      nextSeq: () => 13,
    });

    router.onPermissionResolved("s1", "kimi", "question-1", "deny", {
      toolName: "AskUserQuestion",
      toolInput: { question: "Choose one" },
    });

    expect(states).toEqual([["s1", SessionState.WORKING]]);
    const status = RelayControlSchema.parse(JSON.parse(relay.raw[0]));
    expect(status).toMatchObject({
      type: "agent_status",
      sessionId: "s1",
      payload: {
        provider: "kimi",
        phase: "thinking",
        permissionResolution: { requestId: "question-1", outcome: "deny" },
      },
    });
    expect(agentStatusRegistry.get("s1")?.phase).toBe("thinking");
  });

  it("keeps the session WAITING_APPROVAL while another permission remains", () => {
    const relay = createRelayConnectionFake();
    const states: Array<[string, SessionState]> = [];
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState: (sessionId, state) => {
        states.push([sessionId, state]);
        return true;
      },
      nextSeq: () => 14,
    });

    router.onPermissionResolved("s1", "kimi", "question-1", "allow", {
      toolName: "AskUserQuestion",
      hasPendingApprovals: true,
    });

    expect(states).toEqual([["s1", SessionState.WAITING_APPROVAL]]);
    const status = RelayControlSchema.parse(JSON.parse(relay.raw[0]));
    expect(status).toMatchObject({
      type: "agent_status",
      payload: {
        phase: "waiting_permission",
        permissionResolution: { requestId: "question-1", outcome: "allow" },
      },
    });
  });
  it("passes a Claude hook question through the envelope and keeps live provider prompts working on skip", () => {
    const relay = createRelayConnectionFake();
    const changeSessionState = vi.fn(() => true);
    const agentStatusRegistry = new AgentStatusRegistry();
    const router = new HookEventRouter({
      relayConnection: relay.relayConnection,
      agentStatusRegistry,
      changeSessionState,
      nextSeq: () => 1,
    });
    const cursorPrompt = {
      type: "ask_question" as const,
      questions: [{ id: "q", prompt: "Write?", options: [], allowOther: true }],
    };
    router.handle({
      sessionId: "s",
      provider: "claude",
      event: "PermissionRequest",
      requestId: "rq",
      payload: { tool_name: "AskUserQuestion" },
      cursorPrompt,
    });
    expect(MessageEnvelopeSchema.parse(relay.envelopes[0])).toMatchObject({
      type: "tool_use_request",
      payload: { cursorPrompt },
    });
    router.onPermissionResolved("s", "grok", "rq", "deny", {
      continuesPrompt: true,
      hasPendingApprovals: true,
    });
    expect(changeSessionState).toHaveBeenLastCalledWith("s", SessionState.WAITING_APPROVAL);
    router.onPermissionResolved("s", "grok", "rq", "deny", { continuesPrompt: true });
    expect(changeSessionState).toHaveBeenLastCalledWith("s", SessionState.WORKING);
    expect(agentStatusRegistry.get("s")?.phase).toBe("thinking");
  });
});
