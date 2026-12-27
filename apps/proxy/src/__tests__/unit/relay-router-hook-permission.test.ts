import { describe, expect, it, vi } from "vitest";
import { RelayRouter } from "#src/serve/relay-router.js";
import { PermissionBroker } from "#src/serve/permission-broker.js";
import { AgentStatusRegistry } from "#src/serve/agent-status-registry.js";
import { TerminalSubscriptionBacklog } from "#src/serve/terminal-subscription-backlog.js";
import { createRelayConnectionFake, createWorkerRegistryFake } from "./test-fakes.js";

describe("RelayRouter hook permission decisions", () => {
  function createRouter(options: {
    permissionBroker: PermissionBroker;
    workerSend: ReturnType<typeof vi.fn>;
    hookResolved: ReturnType<typeof vi.fn>;
    sent?: string[];
  }): RelayRouter {
    return new RelayRouter({
      sessionManager: { getSession: () => undefined } as never,
      workerRegistry: createWorkerRegistryFake({ send: options.workerSend }),
      controlHandlers: {} as never,
      relayConnection: createRelayConnectionFake().relayConnection,
      relaySend: (data) => options.sent?.push(data),
      terminalSockets: new Map(),
      terminalWorkerSpawner: {} as never,
      broadcastSessionList: () => {},
      broadcastSessionSync: () => {},
      jsonObserver: {} as never,
      createHookContext: () => {
        throw new Error("not used");
      },
      cleanupHookContext: () => {},
      permissionBroker: options.permissionBroker,
      hookEventRouter: {
        onPermissionResolved: options.hookResolved,
      } as never,
      agentStatusRegistry: new AgentStatusRegistry(),
      getProviderEnv: () => ({}),
      getAgentCliSuggestions: () => ({}),
      setAgentCliPath: () => {},
      terminalSubscriptionBacklog: new TerminalSubscriptionBacklog(),
      previewRuntime: { handle: vi.fn() },
    });
  }

  it("resolves hook PermissionRequest before falling back to worker approval path", async () => {
    const permissionBroker = new PermissionBroker();
    const workerSend = vi.fn();
    const hookResolved = vi.fn();
    const decisionPromise = permissionBroker.request({
      requestId: "req-1",
      sessionId: "s1",
      provider: "claude",
      toolName: "Bash",
      input: { command: "pwd" },
    });

    const router = createRouter({ permissionBroker, workerSend, hookResolved });

    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "req-1" },
    });

    await expect(decisionPromise).resolves.toEqual({ behavior: "allow" });
    expect(workerSend).not.toHaveBeenCalled();
    expect(hookResolved).toHaveBeenCalledWith("s1", "claude", "req-1", "allow", {
      toolName: "Bash",
      toolInput: { command: "pwd" },
    });
  });

  it("denies hook permission requests and clears the pending broker entry", async () => {
    const permissionBroker = new PermissionBroker();
    const workerSend = vi.fn();
    const hookResolved = vi.fn();
    const decisionPromise = permissionBroker.request({
      requestId: "req-1",
      sessionId: "s1",
      provider: "claude",
      toolName: "Bash",
      input: { command: "pwd" },
    });
    const router = createRouter({ permissionBroker, workerSend, hookResolved });

    router.handle({
      type: "tool_deny",
      sessionId: "s1",
      payload: { toolId: "req-1", reason: "No." },
    });

    await expect(decisionPromise).resolves.toEqual({ behavior: "deny", message: "No." });
    expect(permissionBroker.get("req-1")).toBeNull();
    expect(permissionBroker.listSession("s1")).toHaveLength(0);
    expect(workerSend).not.toHaveBeenCalled();
    expect(hookResolved).toHaveBeenCalledWith("s1", "claude", "req-1", "deny", {
      toolName: "Bash",
      toolInput: { command: "pwd" },
    });
  });

  it("resolves worker approval requests through the same broker path", () => {
    const permissionBroker = new PermissionBroker();
    const workerSend = vi.fn();
    const hookResolved = vi.fn();
    const decisions: unknown[] = [];
    permissionBroker.registerWorkerRequest(
      {
        requestId: "worker-req-1",
        sessionId: "s1",
        provider: "claude",
        toolName: "Write",
        input: { file_path: "/tmp/a" },
      },
      (decision) => decisions.push(decision),
    );
    const router = createRouter({ permissionBroker, workerSend, hookResolved });

    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "worker-req-1" },
    });

    expect(decisions).toEqual([{ behavior: "allow" }]);
    expect(permissionBroker.get("worker-req-1")).toBeNull();
    expect(hookResolved).toHaveBeenCalledWith("s1", "claude", "worker-req-1", "allow", {
      toolName: "Write",
      toolInput: { file_path: "/tmp/a" },
    });
  });

  it("uses the broker-owned tool name for worker session whitelist decisions", () => {
    const permissionBroker = new PermissionBroker();
    const workerSend = vi.fn().mockReturnValue(true);
    const hookResolved = vi.fn();
    const decisions: unknown[] = [];
    permissionBroker.registerWorkerRequest(
      {
        requestId: "worker-req-whitelist",
        sessionId: "s1",
        provider: "claude",
        toolName: "Write",
        input: { file_path: "/tmp/a" },
      },
      (decision) => decisions.push(decision),
    );
    const router = createRouter({ permissionBroker, workerSend, hookResolved });

    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "worker-req-whitelist", whitelistTool: true },
    });

    expect(decisions).toEqual([{ behavior: "allow", remember: true }]);
    expect(workerSend).toHaveBeenCalledWith("s1", {
      type: "worker_whitelist_add",
      toolName: "Write",
    });
  });

  it("preserves an exact Kimi ACP option id in the worker decision", () => {
    const permissionBroker = new PermissionBroker();
    const workerSend = vi.fn();
    const hookResolved = vi.fn();
    const decisions: unknown[] = [];
    permissionBroker.registerWorkerRequest(
      {
        requestId: "kimi-question-1",
        sessionId: "s1",
        provider: "kimi",
        toolName: "AskUserQuestion",
        input: { question: "Choose one" },
        options: [
          { optionId: "answer-a", name: "A", kind: "allow_once" },
          { optionId: "skip", name: "Skip", kind: "reject_once" },
        ],
      },
      (decision) => decisions.push(decision),
    );
    const router = createRouter({ permissionBroker, workerSend, hookResolved });

    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "kimi-question-1", optionId: "answer-a" },
    });

    expect(decisions).toEqual([{ behavior: "allow", optionId: "answer-a" }]);
    expect(hookResolved).toHaveBeenCalledWith("s1", "kimi", "kimi-question-1", "allow", {
      toolName: "AskUserQuestion",
      toolInput: { question: "Choose one" },
    });
  });

  it("preserves an exact Kimi ACP reject option and reports a deny resolution", () => {
    const permissionBroker = new PermissionBroker();
    const workerSend = vi.fn();
    const hookResolved = vi.fn();
    const decisions: unknown[] = [];
    permissionBroker.registerWorkerRequest(
      {
        requestId: "kimi-question-skip",
        sessionId: "s1",
        provider: "kimi",
        toolName: "AskUserQuestion",
        input: { question: "Choose one" },
        options: [
          { optionId: "answer-a", name: "A", kind: "allow_once" },
          { optionId: "skip", name: "Skip", kind: "reject_once" },
        ],
      },
      (decision) => decisions.push(decision),
    );
    const router = createRouter({ permissionBroker, workerSend, hookResolved });

    router.handle({
      type: "tool_deny",
      sessionId: "s1",
      payload: { toolId: "kimi-question-skip", optionId: "skip", reason: "Skipped" },
    });

    expect(decisions).toEqual([{ behavior: "deny", message: "Skipped", optionId: "skip" }]);
    expect(hookResolved).toHaveBeenCalledWith("s1", "kimi", "kimi-question-skip", "deny", {
      toolName: "AskUserQuestion",
      toolInput: { question: "Choose one" },
    });
  });

  it("fails Kimi approval closed when an option is missing, unknown, or has the wrong kind", () => {
    const permissionBroker = new PermissionBroker();
    const workerSend = vi.fn();
    const hookResolved = vi.fn();
    const decisions: unknown[] = [];
    const options = [
      { optionId: "answer-a", name: "A", kind: "allow_once" as const },
      { optionId: "skip", name: "Skip", kind: "reject_once" as const },
    ];
    for (const requestId of ["missing", "unknown", "wrong-approve", "wrong-deny"]) {
      permissionBroker.registerWorkerRequest(
        {
          requestId,
          sessionId: "s1",
          provider: "kimi",
          toolName: "AskUserQuestion",
          input: { question: "Choose one" },
          options,
        },
        (decision) => decisions.push(decision),
      );
    }
    const sent: string[] = [];
    const router = createRouter({ permissionBroker, workerSend, hookResolved, sent });

    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "missing" },
    });
    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "unknown", optionId: "not-an-option" },
    });
    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "wrong-approve", optionId: "skip" },
    });
    router.handle({
      type: "tool_deny",
      sessionId: "s1",
      payload: { toolId: "wrong-deny", optionId: "answer-a" },
    });

    expect(decisions).toEqual([
      expect.objectContaining({ behavior: "deny", message: expect.any(String) }),
      expect.objectContaining({ behavior: "deny", message: expect.any(String) }),
      expect.objectContaining({ behavior: "deny", message: expect.any(String) }),
      expect.objectContaining({ behavior: "deny", message: expect.any(String) }),
    ]);
    expect(permissionBroker.listSession("s1")).toHaveLength(0);
    expect(hookResolved).toHaveBeenCalledTimes(4);
    expect(hookResolved).toHaveBeenCalledWith(
      "s1",
      "kimi",
      "wrong-approve",
      "deny",
      expect.objectContaining({ toolName: "AskUserQuestion", hasPendingApprovals: true }),
    );
    expect(sent.map((raw) => JSON.parse(raw))).toEqual([
      expect.objectContaining({ requestId: "missing", outcome: "deny", delivered: true }),
      expect.objectContaining({ requestId: "unknown", outcome: "deny", delivered: true }),
      expect.objectContaining({ requestId: "wrong-approve", outcome: "deny", delivered: true }),
      expect.objectContaining({ requestId: "wrong-deny", outcome: "deny", delivered: true }),
    ]);
  });

  it("records permission request delivery acknowledgements", async () => {
    const permissionBroker = new PermissionBroker();
    const workerSend = vi.fn();
    const hookResolved = vi.fn();
    const decisionPromise = permissionBroker.request({
      requestId: "req-delivered",
      sessionId: "s1",
      provider: "claude",
      toolName: "Bash",
      input: {},
    });
    const router = createRouter({ permissionBroker, workerSend, hookResolved });

    router.handle({
      type: "permission_request_delivered",
      sessionId: "s1",
      requestId: "req-delivered",
    });

    expect(permissionBroker.get("req-delivered")?.deliveredAt).toBeTypeOf("number");
    expect(permissionBroker.resolve("req-delivered", { behavior: "deny" })).toBe(true);
    await expect(decisionPromise).resolves.toEqual({ behavior: "deny" });
  });

  it("pushes permission decision result after resolving approval", async () => {
    const permissionBroker = new PermissionBroker();
    const workerSend = vi.fn();
    const hookResolved = vi.fn();
    const sent: string[] = [];
    const decisionPromise = permissionBroker.request({
      requestId: "req-result",
      sessionId: "s1",
      provider: "claude",
      toolName: "Bash",
      input: {},
    });
    const router = createRouter({ permissionBroker, workerSend, hookResolved, sent });

    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "req-result" },
    });

    await expect(decisionPromise).resolves.toEqual({ behavior: "allow" });
    expect(sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "permission_decision_result",
      sessionId: "s1",
      requestId: "req-result",
      outcome: "allow",
      delivered: true,
    });
  });
  it("sends original answers to the provider but broadcasts only known, masked answers", async () => {
    const permissionBroker = new PermissionBroker();
    const sent: string[] = [];
    const router = createRouter({
      permissionBroker,
      workerSend: vi.fn(),
      hookResolved: vi.fn(),
      sent,
    });
    const pending = permissionBroker.request({
      sessionId: "s1",
      requestId: "ask",
      provider: "codex",
      toolName: "AskQuestion",
      input: {},
      cursorPrompt: {
        type: "ask_question",
        questions: [
          { id: "q", prompt: "配色", options: [{ id: "blue", label: "蓝色" }] },
          { id: "secret", prompt: "密钥", secret: true, options: [] },
        ],
      },
    });
    const plain = { questionId: "q", selectedOptionIds: ["blue"], freeText: "深色" };
    const cursorAnswer = {
      type: "ask_question" as const,
      outcome: "answered" as const,
      answers: [
        plain,
        { questionId: "secret", selectedOptionIds: ["private-id"], freeText: "private-input" },
        { questionId: "unknown", selectedOptionIds: [], freeText: "private-extra" },
      ],
    };
    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "ask", cursorAnswer },
    });
    await expect(pending).resolves.toEqual({ behavior: "allow", cursorAnswer });
    expect(cursorAnswer.answers[1].freeText).toBe("private-input");
    expect(sent.join("")).not.toContain("private-");
    expect(JSON.parse(sent[0])).toMatchObject({
      type: "permission_decision_result",
      cursorAnswer: {
        type: "ask_question",
        outcome: "answered",
        answers: [plain, { questionId: "secret", selectedOptionIds: [], freeText: "••••••" }],
      },
    });
  });

  it.each(["codex", "antigravity", "grok", "cursor", "kimi", "claude"] as const)(
    "passes the proper turn continuation on interactive denial for %s",
    (provider) => {
      const permissionBroker = new PermissionBroker(),
        hookResolved = vi.fn(),
        decision = vi.fn();
      const sent: string[] = [];
      const router = createRouter({ permissionBroker, workerSend: vi.fn(), hookResolved, sent });
      const cursorAnswer = { type: "ask_question" as const, outcome: "skipped" as const };
      permissionBroker.registerWorkerRequest(
        {
          requestId: "rq",
          sessionId: "s1",
          provider,
          toolName: "AskQuestion",
          input: {},
          cursorPrompt: {
            type: "ask_question",
            questions: [{ id: "q", prompt: "Choice", options: [] }],
          },
        },
        decision,
      );
      router.handle({
        type: "tool_deny",
        sessionId: "s1",
        payload: { toolId: "rq", ...(provider === "kimi" ? {} : { cursorAnswer }) },
      });
      expect(JSON.parse(sent[0])).toMatchObject({
        type: "permission_decision_result",
        cursorAnswer,
      });
      expect(decision).toHaveBeenCalledWith(
        expect.objectContaining({
          behavior: "deny",
          ...(provider === "kimi" ? {} : { cursorAnswer }),
        }),
      );
      expect(hookResolved).toHaveBeenCalledWith("s1", provider, "rq", "deny", {
        toolName: "AskQuestion",
        toolInput: {},
        ...(provider === "claude" ? {} : { continuesPrompt: true }),
      });
    },
  );

  function pendingTool(
    overrides: Partial<Parameters<PermissionBroker["registerWorkerRequest"]>[0]> = {},
    delivery = true,
  ) {
    const permissionBroker = new PermissionBroker();
    const sent: string[] = [];
    const workerSend = vi.fn(),
      hookResolved = vi.fn(),
      onDecision = vi.fn(() => delivery);
    const router = createRouter({ permissionBroker, workerSend, hookResolved, sent });
    permissionBroker.registerWorkerRequest(
      {
        sessionId: "s1",
        requestId: "rq",
        provider: "cursor",
        toolCallId: "call",
        toolName: "Bash",
        input: { command: "echo private-value" },
        ...overrides,
      },
      onDecision,
    );
    return {
      permissionBroker,
      workerSend,
      hookResolved,
      router,
      onDecision,
      last: () => JSON.parse(sent.at(-1)!),
    };
  }

  it("does not acknowledge or resolve another session's request and records only a delivered manual denial", () => {
    const { router, permissionBroker, onDecision, last } = pendingTool();
    router.handle({ type: "permission_request_delivered", sessionId: "wrong", requestId: "rq" });
    for (const type of ["tool_approve", "tool_deny"] as const) {
      router.handle({ type, sessionId: "wrong", payload: { toolId: "rq" } });
      expect(last()).toMatchObject({ delivered: false });
      expect(last()).not.toHaveProperty("decisionKind");
    }
    expect(permissionBroker.get("rq")?.deliveredAt).toBeUndefined();
    expect(onDecision).not.toHaveBeenCalled();
    router.handle({
      type: "tool_deny",
      sessionId: "s1",
      payload: { toolId: "rq", reason: "private-reason" },
    });
    const [receipt] = permissionBroker.recentDecisions("s1");
    expect(receipt).toEqual({
      requestId: "rq",
      toolCallId: "call",
      decisionKind: "tool_denied",
      summary: "运行命令",
      decidedAt: expect.any(Number),
    });
    expect(last()).toMatchObject({ ...receipt, outcome: "deny", delivered: true });
    expect(JSON.stringify(last())).not.toContain("private");
    router.handle({ type: "tool_deny", sessionId: "s1", payload: { toolId: "rq" } });
    expect(last().delivered).toBe(false);
    expect(permissionBroker.recentDecisions("s1")).toHaveLength(1);
  });
  it.each(["tool_approve", "tool_deny"] as const)(
    "synthesizes a public plan answer for a bare %s",
    (type) => {
      const { router, permissionBroker, onDecision, last } = pendingTool({
        cursorPrompt: { type: "create_plan", plan: "private-plan" },
      });
      const accepted = type === "tool_approve";
      const cursorAnswer = { type: "create_plan", outcome: accepted ? "accepted" : "rejected" };
      router.handle({ type, sessionId: "s1", payload: { toolId: "rq" } });
      expect(onDecision).toHaveBeenCalledWith(expect.objectContaining({ cursorAnswer }));
      expect(last()).toMatchObject({
        delivered: true,
        cursorAnswer,
        decisionKind: accepted ? "plan_accepted" : "plan_rejected",
        toolCallId: "call",
      });
      expect(JSON.stringify([last(), permissionBroker.recentDecisions("s1")])).not.toContain(
        "private",
      );
    },
  );
  it("rejects contradictory plan payloads without consuming the request", () => {
    const { router, permissionBroker, onDecision, last } = pendingTool({
      cursorPrompt: { type: "create_plan", plan: "test" },
    });
    for (const cursorAnswer of [
      { type: "create_plan", outcome: "accepted" },
      { type: "ask_question", outcome: "skipped" },
    ] as const) {
      router.handle({
        type: "tool_deny",
        sessionId: "s1",
        payload: { toolId: "rq", cursorAnswer },
      });
      expect(last().delivered).toBe(false);
    }
    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "rq", cursorAnswer: { type: "create_plan", outcome: "rejected" } },
    });
    expect(onDecision).not.toHaveBeenCalled();
    expect(permissionBroker.get("rq")).not.toBeNull();
    expect(permissionBroker.recentDecisions("s1")).toEqual([]);
  });
  it.each(["tool_approve", "tool_deny"] as const)(
    "does not publish, remember or whitelist an undelivered %s",
    (type) => {
      const { router, permissionBroker, hookResolved, workerSend, last } = pendingTool({}, false);
      router.handle({ type, sessionId: "s1", payload: { toolId: "rq", whitelistTool: true } });
      expect(workerSend).not.toHaveBeenCalled();
      expect(hookResolved).not.toHaveBeenCalled();
      expect(last().delivered).toBe(false);
      expect(last()).not.toHaveProperty("decisionKind");
      expect(permissionBroker.recentDecisions("s1")).toEqual([]);
    },
  );
  it("does not promote a one-time allow option to a whitelist entry", () => {
    const { router, onDecision, workerSend, last } = pendingTool({
      options: [{ optionId: "once", kind: "allow_once", name: "Yes" }],
    });
    router.handle({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "rq", optionId: "once", whitelistTool: true },
    });
    expect(last()).toMatchObject({ delivered: true, outcome: "allow" });
    expect(onDecision).toHaveBeenCalledWith({ behavior: "allow", optionId: "once" });
    expect(workerSend).not.toHaveBeenCalled();
  });
  it("does not label an invalid permission option as a user rejection", () => {
    const { router, permissionBroker, last } = pendingTool({
      options: [{ optionId: "approve", kind: "allow_once", name: "Yes" }],
    });
    router.handle({
      type: "tool_deny",
      sessionId: "s1",
      payload: { toolId: "rq", optionId: "approve" },
    });
    expect(last()).toMatchObject({ delivered: true, outcome: "deny" });
    expect(last()).not.toHaveProperty("decisionKind");
    expect(permissionBroker.recentDecisions("s1")).toEqual([]);
  });
});
