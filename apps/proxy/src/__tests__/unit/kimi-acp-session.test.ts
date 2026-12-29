import { sessionControlErrorMessage } from "#src/common/session-control-error.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AcpPermissionDecision, AcpSessionOptions } from "#src/providers/acp-session.js";
import { PROXY_VERSION } from "#src/version.js";
import { createChildProcessFake } from "./test-fakes.js";

let mockChild: ReturnType<typeof createChildProcessFake>;

vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => mockChild),
}));

function readStdinLines(): Array<Record<string, unknown>> {
  const chunk = mockChild.mockStdin.read(mockChild.mockStdin.readableLength);
  if (!chunk) return [];
  return chunk
    .toString()
    .split("\n")
    .filter((line: string) => line.trim())
    .map((line: string) => JSON.parse(line));
}

function writeStdout(message: Record<string, unknown>): void {
  mockChild.mockStdout.write(`${JSON.stringify(message)}\n`);
}

async function waitForCondition(
  condition: () => boolean,
  message: string,
  maxTicks = 100,
): Promise<void> {
  for (let tick = 0; tick < maxTicks; tick++) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(message);
}

async function waitForStdinLines(message = "stdin write timed out") {
  await waitForCondition(() => mockChild.mockStdin.readableLength > 0, message);
  return readStdinLines();
}

describe("AcpSession", () => {
  let AcpSession: typeof import("#src/providers/acp-session.js").AcpSession;

  async function makeReady(options: AcpSessionOptions = {}, sessionId = "kimi-session-1") {
    const session = new AcpSession(options);
    session.start();

    const initialize = readStdinLines()[0];
    expect(initialize).toMatchObject({ method: "initialize" });
    writeStdout({ id: initialize.id, result: { protocolVersion: 1 } });

    const openSession = (await waitForStdinLines())[0];
    if (options.resumeSessionId) {
      expect(openSession).toMatchObject({ method: "session/resume" });
      writeStdout({ id: openSession.id, result: {} });
    } else {
      expect(openSession).toMatchObject({ method: "session/new" });
      writeStdout({ id: openSession.id, result: { sessionId } });
    }

    const setMode = (await waitForStdinLines())[0];
    expect(setMode).toMatchObject({ method: "session/set_mode" });
    writeStdout({ id: setMode.id, result: {} });
    await expect(session.waitUntilReady()).resolves.toBe(options.resumeSessionId ?? sessionId);
    return session;
  }

  beforeEach(async () => {
    vi.stubEnv("KIMI_BIN", "kimi");
    vi.stubEnv("AGY_BIN", "agy");
    vi.stubEnv("GROK_BIN", "grok");
    mockChild = createChildProcessFake();
    const { spawn } = await import("node:child_process");
    vi.mocked(spawn).mockClear();
    ({ AcpSession } = await import("#src/providers/acp-session.js"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("spawns kimi acp over stdio and initializes ACP protocol version 1", async () => {
    const { spawn } = await import("node:child_process");
    const session = new AcpSession({ cwd: "/tmp/project" });

    expect(session.start()).toBe(12345);
    expect(vi.mocked(spawn)).toHaveBeenCalledWith(
      "kimi",
      ["acp"],
      expect.objectContaining({
        cwd: "/tmp/project",
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    expect(readStdinLines()[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "dev-anywhere", title: "Dev Anywhere", version: PROXY_VERSION },
      },
    });
  });

  it.each([
    [undefined, "default"],
    ["default", "default"],
    ["auto", "yolo"],
    ["plan", "plan"],
    ["bypassPermissions", "auto"],
  ])("maps permission mode %s to ACP mode %s", async (permissionMode, expectedMode) => {
    const session = new AcpSession({ cwd: "/tmp/project", permissionMode });
    session.start();
    const initialize = readStdinLines()[0];
    writeStdout({ id: initialize.id, result: { protocolVersion: 1 } });
    const create = (await waitForStdinLines())[0];
    expect(create).toMatchObject({
      method: "session/new",
      params: { cwd: "/tmp/project", mcpServers: [] },
    });
    writeStdout({ id: create.id, result: { sessionId: "mode-session" } });
    const setMode = (await waitForStdinLines())[0];
    expect(setMode).toMatchObject({
      method: "session/set_mode",
      params: { sessionId: "mode-session", modeId: expectedMode },
    });
    writeStdout({ id: setMode.id, result: {} });
    await expect(session.waitUntilReady()).resolves.toBe("mode-session");
  });

  it("resumes a native session without requesting an unbounded ACP history replay", async () => {
    const sessionIds: string[] = [];
    const session = new AcpSession({
      cwd: "/tmp/project",
      resumeSessionId: "existing-kimi-session",
      onSessionId: (id) => sessionIds.push(id),
    });
    session.start();
    const initialize = readStdinLines()[0];
    writeStdout({ id: initialize.id, result: { protocolVersion: 1 } });

    const resume = (await waitForStdinLines())[0];
    expect(resume).toMatchObject({
      method: "session/resume",
      params: {
        sessionId: "existing-kimi-session",
        cwd: "/tmp/project",
        mcpServers: [],
      },
    });
    writeStdout({ id: resume.id, result: {} });
    const setMode = (await waitForStdinLines())[0];
    writeStdout({ id: setMode.id, result: {} });

    await expect(session.waitUntilReady()).resolves.toBe("existing-kimi-session");
    expect(session.getNativeSessionId()).toBe("existing-kimi-session");
    expect(sessionIds).toEqual(["existing-kimi-session"]);
  });

  it.each([false, true])(
    "reads native models and fallback commands, then follows ACP config changes (resume %s)",
    async (resume) => {
      const onUpdate = vi.fn();
      const onControlsChange = vi.fn();
      const session = new AcpSession({
        resumeSessionId: resume ? "s" : undefined,
        onUpdate,
        onControlsChange,
      });
      session.start();
      const [init] = readStdinLines();
      writeStdout({
        id: init.id,
        result: { protocolVersion: 1, _meta: { availableCommands: [{ name: "review" }] } },
      });
      const [open] = await waitForStdinLines();
      const model = {
        type: "select",
        id: "engine",
        category: "model",
        currentValue: "a",
        options: [
          {
            group: "models",
            name: "Models",
            options: [
              { value: "a", name: "A" },
              { value: "b", name: "B" },
            ],
          },
        ],
      };
      const effort = {
        type: "select",
        id: "effort",
        category: "thought_level",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      };
      writeStdout({
        id: open.id,
        result: { sessionId: "s", configOptions: [model, effort], models: { availableModels: [] } },
      });
      const [mode] = await waitForStdinLines();
      writeStdout({ id: mode.id, result: {} });
      await session.waitUntilReady();
      expect(onUpdate).toHaveBeenCalledWith({
        sessionId: "s",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "review" }],
        },
      });
      expect(session.getControls()).toMatchObject({
        currentModelId: "a",
        currentReasoningEffort: "low",
        canCompact: false,
        models: [
          { id: "a", label: "A" },
          { id: "b", label: "B", reasoningEfforts: [{ value: "low" }, { value: "high" }] },
        ],
      });
      const change = session.setModel("b", "high");
      const [first] = await waitForStdinLines();
      expect(first).toMatchObject({
        method: "session/set_config_option",
        params: { sessionId: "s", configId: "engine", value: "b" },
      });
      writeStdout({
        id: first.id,
        result: {
          configOptions: [
            { ...model, currentValue: "b" },
            { ...effort, id: "new_effort" },
          ],
        },
      });
      const [second] = await waitForStdinLines();
      expect(second).toMatchObject({
        method: "session/set_config_option",
        params: { sessionId: "s", configId: "new_effort", value: "high" },
      });
      writeStdout({ id: second.id, result: {} });
      await change;
      expect(session.getControls()).toMatchObject({
        currentModelId: "b",
        currentReasoningEffort: "high",
      });
      writeStdout({
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              { ...model, category: undefined, id: "model" },
              { ...effort, category: undefined, id: "reasoning_effort" },
            ],
          },
        },
      });
      await waitForCondition(
        () => session.getControls().currentModelId === "a",
        "fresh settings missing",
      );
      expect(session.getControls().currentReasoningEffort).toBe("low");
      expect(onControlsChange).toHaveBeenCalled();
    },
  );

  it("queues a prompt until ready, forwards raw updates, and reports final stop reason", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    const started = vi.fn();
    const completed = vi.fn();
    const session = new AcpSession({
      cwd: "/tmp/project",
      onUpdate: (params) => updates.push(params),
      onNotification: (method, params) => notifications.push({ method, params }),
      onPromptStart: started,
      onPromptComplete: completed,
    });
    session.start();
    const initialize = readStdinLines()[0];
    session.sendMessage("Hello Kimi");
    expect(readStdinLines()).toEqual([]);

    writeStdout({ id: initialize.id, result: { protocolVersion: 1 } });
    const create = (await waitForStdinLines())[0];
    writeStdout({ id: create.id, result: { sessionId: "prompt-session" } });
    const setMode = (await waitForStdinLines())[0];
    writeStdout({ id: setMode.id, result: {} });
    const prompt = (await waitForStdinLines())[0];
    expect(prompt).toMatchObject({
      method: "session/prompt",
      params: {
        sessionId: "prompt-session",
        prompt: [{ type: "text", text: "Hello Kimi" }],
      },
    });
    expect(started).toHaveBeenCalledTimes(1);

    const update = {
      sessionId: "prompt-session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } },
    };
    writeStdout({ method: "session/update", params: update });
    writeStdout({ id: prompt.id, result: { stopReason: "end_turn", providerData: 1 } });
    await waitForCondition(() => completed.mock.calls.length === 1, "prompt result timed out");

    expect(updates).toEqual([update]);
    expect(notifications).toEqual([{ method: "session/update", params: update }]);
    expect(completed).toHaveBeenCalledWith({ stopReason: "end_turn", providerData: 1 });
  });

  it("reports prompt JSON-RPC errors without breaking the session", async () => {
    const promptErrors: Error[] = [];
    const session = await makeReady({ onPromptError: (error) => promptErrors.push(error) });
    session.sendMessage("fail safely");
    const prompt = (await waitForStdinLines())[0];
    writeStdout({
      id: prompt.id,
      error: { code: -32000, message: "model unavailable", data: { retryable: true } },
    });

    await waitForCondition(() => promptErrors.length === 1, "prompt error timed out");
    expect(promptErrors[0]).toMatchObject({
      name: "AcpRpcError",
      method: "session/prompt",
      code: -32000,
      data: { retryable: true },
    });
    expect(promptErrors[0]?.message).toContain("model unavailable");
  });

  it("preserves dynamic permission options, tool call details, and tracked raw input", async () => {
    let resolveDecision: ((decision: AcpPermissionDecision) => void) | undefined;
    const requests: Array<import("#src/providers/acp-session.js").AcpPermissionRequest> = [];
    const session = await makeReady({
      onPermissionRequest: (request) => {
        requests.push(request);
        return new Promise((resolve) => {
          resolveDecision = resolve;
        });
      },
    });
    writeStdout({
      method: "session/update",
      params: {
        sessionId: "kimi-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-1",
          title: "Bash",
          rawInput: { command: ["pnpm", "test"], cwd: "/tmp/project" },
        },
      },
    });
    writeStdout({
      jsonrpc: "2.0",
      id: "permission-1",
      method: "session/request_permission",
      params: {
        sessionId: "kimi-session-1",
        options: [
          { optionId: "once", name: "Approve once", kind: "allow_once" },
          { optionId: "always", name: "Approve for this session", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
        toolCall: {
          toolCallId: "tool-1",
          title: "Bash",
          content: [{ type: "content", content: { type: "text", text: "pnpm test" } }],
        },
      },
    });
    await waitForCondition(() => requests.length === 1, "permission callback timed out");

    expect(requests[0]).toMatchObject({
      requestId: "permission-1",
      sessionId: "kimi-session-1",
      toolName: "Bash",
      input: { command: "pnpm test", cwd: "/tmp/project" },
      rawToolCall: {
        toolCallId: "tool-1",
        title: "Bash",
        content: [{ type: "content", content: { type: "text", text: "pnpm test" } }],
      },
      toolCall: {
        toolCallId: "tool-1",
        title: "Bash",
        rawInput: { command: ["pnpm", "test"], cwd: "/tmp/project" },
      },
      options: [
        { optionId: "once", name: "Approve once", kind: "allow_once" },
        { optionId: "always", name: "Approve for this session", kind: "allow_always" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    expect(requests[0]?.rawParams.toolCall).toEqual(
      expect.objectContaining({ toolCallId: "tool-1" }),
    );
    expect(session.getPendingPermission("permission-1")).toBe(requests[0]);

    resolveDecision?.({ behavior: "allow_once" });
    const response = (await waitForStdinLines("permission response timed out"))[0];
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: "permission-1",
      result: { outcome: { outcome: "selected", optionId: "once" } },
    });
    expect(session.getPendingPermission("permission-1")).toBeUndefined();
  });

  it("selects an exact AskUserQuestion option and rejects stale or contradictory decisions", async () => {
    const decisions: AcpPermissionDecision[] = [
      { optionId: "answer-b", behavior: "allow_once" },
      { optionId: "stale-answer" },
      { optionId: "answer-a", behavior: "deny" },
    ];
    await makeReady({
      onPermissionRequest: () => decisions.shift() ?? { cancelled: true },
    });
    const options = [
      { optionId: "answer-a", name: "A", kind: "allow_once" },
      { optionId: "answer-b", name: "B", kind: "allow_once" },
      { optionId: "skip", name: "Skip", kind: "allow_once" },
    ];

    writeStdout({
      id: "question-1",
      method: "session/request_permission",
      params: { sessionId: "kimi-session-1", options, toolCall: { title: "AskUserQuestion" } },
    });
    expect((await waitForStdinLines())[0]).toEqual({
      jsonrpc: "2.0",
      id: "question-1",
      result: { outcome: { outcome: "selected", optionId: "answer-b" } },
    });

    writeStdout({
      id: "question-2",
      method: "session/request_permission",
      params: { sessionId: "kimi-session-1", options, toolCall: { title: "AskUserQuestion" } },
    });
    expect((await waitForStdinLines())[0]).toEqual({
      jsonrpc: "2.0",
      id: "question-2",
      result: { outcome: { outcome: "cancelled" } },
    });

    writeStdout({
      id: "question-3",
      method: "session/request_permission",
      params: { sessionId: "kimi-session-1", options, toolCall: { title: "AskUserQuestion" } },
    });
    expect((await waitForStdinLines())[0]).toEqual({
      jsonrpc: "2.0",
      id: "question-3",
      result: { outcome: { outcome: "cancelled" } },
    });
  });

  it.each([
    ["allow_always", "persist"],
    ["allow_always", "once"],
    ["deny", "no"],
  ] as const)("maps %s to the safest advertised dynamic option", async (behavior, expectedId) => {
    await makeReady({ onPermissionRequest: () => ({ behavior }) });
    const options =
      expectedId === "persist"
        ? [
            { optionId: "persist", name: "Approve for this session", kind: "custom" },
            { optionId: "no", name: "Reject", kind: "custom" },
          ]
        : expectedId === "once"
          ? [{ optionId: "once", name: "Approve once", kind: "allow_once" }]
          : [{ optionId: "no", name: "Decline", kind: "custom" }];
    writeStdout({
      id: "dynamic-permission",
      method: "session/request_permission",
      params: { sessionId: "kimi-session-1", options, toolCall: { title: "Tool" } },
    });

    expect((await waitForStdinLines())[0]).toEqual({
      jsonrpc: "2.0",
      id: "dynamic-permission",
      result: { outcome: { outcome: "selected", optionId: expectedId } },
    });
  });

  it.each([{ cancelled: true }, { behavior: "cancel" as const }])(
    "returns ACP cancelled for an explicit cancellation decision",
    async (decision) => {
      await makeReady({ onPermissionRequest: () => decision });
      writeStdout({
        id: "cancelled-permission",
        method: "session/request_permission",
        params: {
          sessionId: "kimi-session-1",
          options: [{ optionId: "reject", name: "Reject", kind: "reject_once" }],
          toolCall: { title: "Bash" },
        },
      });

      expect((await waitForStdinLines())[0]).toEqual({
        jsonrpc: "2.0",
        id: "cancelled-permission",
        result: { outcome: { outcome: "cancelled" } },
      });
    },
  );

  it("fails closed to the advertised reject option when approval handling errors", async () => {
    await makeReady({
      onPermissionRequest: () => {
        throw new Error("approval socket closed");
      },
    });
    writeStdout({
      id: "failed-approval",
      method: "session/request_permission",
      params: {
        sessionId: "kimi-session-1",
        options: [{ optionId: "reject", name: "Reject", kind: "reject_once" }],
        toolCall: { title: "Bash" },
      },
    });

    expect((await waitForStdinLines())[0]).toEqual({
      jsonrpc: "2.0",
      id: "failed-approval",
      result: { outcome: { outcome: "selected", optionId: "reject" } },
    });
  });

  it("cancels pending reverse permission RPCs and suppresses the cancelled prompt result", async () => {
    let resolveDecision: ((decision: AcpPermissionDecision) => void) | undefined;
    const completed = vi.fn();
    const errors = vi.fn();
    const onPermissionRequest = vi.fn(
      () =>
        new Promise<AcpPermissionDecision>((resolve) => {
          resolveDecision = resolve;
        }),
    );
    const session = await makeReady({
      onPermissionRequest,
      onPromptComplete: completed,
      onPromptError: errors,
    });
    session.sendMessage("wait for approval");
    const prompt = (await waitForStdinLines())[0];
    writeStdout({
      id: "permission-during-turn",
      method: "session/request_permission",
      params: {
        sessionId: "kimi-session-1",
        options: [
          { optionId: "once", name: "Approve once", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
        toolCall: { toolCallId: "tool-2", title: "Bash" },
      },
    });
    await waitForCondition(
      () => session.getPendingPermission("permission-during-turn") !== undefined,
      "pending permission timed out",
    );

    await expect(session.interruptCurrentTurn()).resolves.toBe(true);
    const cancelLines = readStdinLines();
    expect(cancelLines).toContainEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "kimi-session-1" },
    });
    expect(cancelLines).toContainEqual({
      jsonrpc: "2.0",
      id: "permission-during-turn",
      result: { outcome: { outcome: "cancelled" } },
    });
    expect(session.getPendingPermission("permission-during-turn")).toBeUndefined();

    await expect(session.interruptCurrentTurn()).resolves.toBe(false);
    expect(readStdinLines()).toEqual([]);

    writeStdout({
      id: "late-permission",
      method: "session/request_permission",
      params: {
        sessionId: "kimi-session-1",
        options: [{ optionId: "reject", name: "Reject", kind: "reject_once" }],
        toolCall: { title: "Bash" },
      },
    });
    expect((await waitForStdinLines())[0]).toEqual({
      jsonrpc: "2.0",
      id: "late-permission",
      result: { outcome: { outcome: "cancelled" } },
    });
    expect(onPermissionRequest).toHaveBeenCalledTimes(1);

    resolveDecision?.({ behavior: "deny" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(readStdinLines()).toEqual([]);
    writeStdout({ id: prompt.id, result: { stopReason: "cancelled" } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(completed).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    await expect(session.interruptCurrentTurn()).resolves.toBe(false);
  });

  it("terminates an untrusted ACP transport when cancellation is not acknowledged", async () => {
    const completed = vi.fn();
    const promptErrors = vi.fn();
    const permissionRequests = vi.fn(() => ({ behavior: "allow_once" as const }));
    const protocolErrors = vi.fn();
    const exited = vi.fn();
    const session = await makeReady({
      cancelAcknowledgeTimeoutMs: 5,
      onPromptComplete: completed,
      onPromptError: promptErrors,
      onPermissionRequest: permissionRequests,
      onProtocolError: protocolErrors,
      onExit: exited,
    });

    session.sendMessage("first");
    const firstPrompt = (await waitForStdinLines())[0];
    await expect(session.interruptCurrentTurn()).resolves.toBe(true);
    expect(readStdinLines()).toContainEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "kimi-session-1" },
    });

    session.sendMessage("second");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await waitForCondition(
      () => promptErrors.mock.calls.length === 1,
      "queued prompt did not fail closed",
    );

    expect(mockChild.kill).toHaveBeenCalledWith("SIGKILL");
    expect(readStdinLines()).toEqual([]);
    expect(promptErrors.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringContaining("did not acknowledge session/cancel"),
    });
    expect(completed).not.toHaveBeenCalled();

    writeStdout({
      id: "late-permission-after-timeout",
      method: "session/request_permission",
      params: {
        sessionId: "kimi-session-1",
        options: [{ optionId: "once", name: "Approve once", kind: "allow_once" }],
        toolCall: { title: "Bash" },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(permissionRequests).not.toHaveBeenCalled();
    expect(readStdinLines()).toEqual([]);

    writeStdout({ id: firstPrompt.id, result: { stopReason: "cancelled" } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(protocolErrors).not.toHaveBeenCalled();

    mockChild.emit("exit", null);
    mockChild.emit("exit", null);
    expect(exited).toHaveBeenCalledTimes(1);
  });

  it("closes the ACP session exactly once", async () => {
    const session = await makeReady();
    const closing = session.close();
    const closeRequest = (await waitForStdinLines())[0];
    expect(closeRequest).toMatchObject({
      method: "session/close",
      params: { sessionId: "kimi-session-1" },
    });
    writeStdout({ id: closeRequest.id, result: {} });
    await closing;
    await session.close();
    expect(readStdinLines()).toEqual([]);
  });

  it("reports malformed protocol messages and rejects unknown reverse RPC methods", async () => {
    const protocolErrors: Error[] = [];
    await makeReady({ onProtocolError: (error) => protocolErrors.push(error) });

    mockChild.mockStdout.write("{not-json}\n");
    await waitForCondition(() => protocolErrors.length === 1, "protocol error timed out");
    expect(protocolErrors[0]?.message).toContain("Invalid Kimi ACP JSON");

    writeStdout({ id: "unknown-1", method: "client/unknown", params: {} });
    expect((await waitForStdinLines())[0]).toEqual({
      jsonrpc: "2.0",
      id: "unknown-1",
      error: {
        code: -32601,
        message: "Unsupported Kimi ACP client request: client/unknown",
      },
    });
  });

  it("rejects readiness on timeout, process error, and early exit", async () => {
    const timedOut = new AcpSession({ requestTimeoutMs: 5 });
    timedOut.start();
    readStdinLines();
    await expect(timedOut.waitUntilReady()).rejects.toThrow(/initialize.*timed out/i);

    mockChild = createChildProcessFake();
    const processErrors: Error[] = [];
    const failedSpawn = new AcpSession({
      onProcessError: (error) => processErrors.push(error),
    });
    failedSpawn.start();
    readStdinLines();
    mockChild.emit("error", new Error("spawn ENOENT"));
    await expect(failedSpawn.waitUntilReady()).rejects.toThrow(/failed to start.*spawn ENOENT/i);
    expect(processErrors[0]?.message).toContain("spawn ENOENT");

    mockChild = createChildProcessFake();
    const exited = new AcpSession();
    exited.start();
    readStdinLines();
    mockChild.emit("exit", 9);
    await expect(exited.waitUntilReady()).rejects.toThrow(/exited before ready.*9/i);
  });

  it("retains only a bounded stderr tail", () => {
    const session = new AcpSession({ requestTimeoutMs: 0 });
    session.start();
    readStdinLines();
    mockChild.mockStderr.write(`prefix-${"x".repeat(9_000)}-tail`);

    expect(session.getStderr()).toHaveLength(8_192);
    expect(session.getStderr()).not.toContain("prefix-");
    expect(session.getStderr()).toContain("-tail");
  });
  it.each(["antigravity", "grok"] as const)(
    "compacts %s only with history and an idle prompt queue, without waiting for completion",
    async (provider) => {
      const onPromptComplete = vi.fn(),
        onPromptStart = vi.fn(),
        onPromptError = vi.fn();
      const session = await makeReady({ provider, onPromptComplete, onPromptStart, onPromptError });
      await expect(session.compact()).rejects.toThrow("当前会话不支持压缩上下文");
      writeStdout({
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "compact" }],
          },
        },
      });
      await waitForCondition(() => session.getControls().canCompact, "missing capability");
      await expect(session.compact().catch(sessionControlErrorMessage)).resolves.toBe(
        "当前还没有可压缩的对话历史",
      );
      session.sendMessage("first");
      await expect(session.compact()).rejects.toThrow("请在会话空闲时压缩上下文");
      const [first] = await waitForStdinLines();
      writeStdout({ id: first.id, result: { stopReason: "end_turn" } });
      await waitForCondition(
        () => onPromptComplete.mock.calls.length === 1,
        "first turn timed out",
      );
      await expect(session.compact()).resolves.toBeUndefined();
      await expect(session.compact()).rejects.toThrow("请在会话空闲时压缩上下文");
      const [compact] = await waitForStdinLines();
      expect(compact).toMatchObject({
        method: "session/prompt",
        params: { prompt: [{ type: "text", text: "/compact" }] },
      });
      expect(onPromptStart.mock.calls).toEqual([[false], [true]]);
      writeStdout({
        id: compact.id,
        error: { code: -32603, message: "Not enough context", data: { kind: "compact_failed" } },
      });
      await waitForCondition(
        () => onPromptError.mock.calls.length === 1,
        "missing compact failure",
      );
      await session.compact();
      const [next] = await waitForStdinLines();
      writeStdout({ id: next.id, result: { stopReason: "end_turn" } });
      await waitForCondition(() => onPromptComplete.mock.calls.length === 2, "compact timed out");
    },
  );

  it("forwards Grok questions and plans, cancels a pending plan on interruption, and ignores its late result", async () => {
    let signal: AbortSignal | undefined;
    let late!: () => void;
    const session = await makeReady({
      provider: "grok",
      onExtensionRequest: ({ prompt, signal: s }) => {
        if (prompt.type === "ask_question")
          return {
            answer: {
              type: "ask_question",
              outcome: "answered",
              answers: [{ questionId: "theme", selectedOptionIds: ["indigo"] }],
            },
          };
        signal = s;
        return new Promise((resolve) => {
          late = () => resolve({ answer: { type: "create_plan", outcome: "accepted" } });
        });
      },
    });
    session.sendMessage("plan");
    const [turn] = await waitForStdinLines();
    writeStdout({
      method: "cursor/ask_question",
      id: "ask",
      params: {
        questions: [
          { id: "theme", prompt: "Theme?", options: [{ id: "indigo", label: "Indigo" }] },
        ],
      },
    });
    expect((await waitForStdinLines())[0]).toMatchObject({
      id: "ask",
      result: {
        outcome: {
          outcome: "answered",
          answers: [{ questionId: "theme", selectedOptionIds: ["indigo"] }],
        },
      },
    });
    writeStdout({ method: "cursor/create_plan", id: "plan", params: { plan: "Write the demo." } });
    await waitForCondition(() => !!signal, "no plan");
    expect(await session.interruptCurrentTurn()).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect(readStdinLines()).toContainEqual({
      jsonrpc: "2.0",
      id: "plan",
      result: { outcome: { outcome: "cancelled" } },
    });
    late();
    writeStdout({ id: turn.id, result: { stopReason: "cancelled" } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(readStdinLines()).toEqual([]);
  });

  it("advertises Antigravity forms for interactive sessions and declines unsupported schema via RPC", async () => {
    const onExtensionRequest = vi.fn(() => ({
      answer: { type: "ask_question" as const, outcome: "skipped" as const },
    }));
    const session = new AcpSession({ provider: "antigravity", onExtensionRequest });
    session.start();
    const [init] = readStdinLines();
    expect(init.params).toMatchObject({ clientCapabilities: { elicitation: { form: {} } } });
    writeStdout({ id: init.id, result: { protocolVersion: 1 } });
    const [start] = await waitForStdinLines();
    writeStdout({ id: start.id, result: { sessionId: "agy1" } });
    const [mode] = await waitForStdinLines();
    writeStdout({ id: mode.id, result: {} });
    await session.waitUntilReady();
    for (const params of [
      { mode: "url", url: "https://example.invalid" },
      { requestedSchema: { type: "object", properties: { x: { type: "object" } } } },
    ]) {
      writeStdout({ id: 1, method: "elicitation/create", params });
      expect((await waitForStdinLines())[0]).toMatchObject({ id: 1, error: { code: -32602 } });
    }
    expect(onExtensionRequest).not.toHaveBeenCalled();
    writeStdout({
      id: 2,
      method: "elicitation/create",
      params: {
        requestedSchema: {
          type: "object",
          properties: { q1: { type: "string", title: "Which?" } },
        },
      },
    });
    expect((await waitForStdinLines())[0]).toMatchObject({ id: 2, result: { action: "decline" } });
    expect(onExtensionRequest).toHaveBeenCalledTimes(1);
  });

  it("matches Antigravity forms to active ask_question calls without replacing explicit IDs", async () => {
    const ids: Array<string | undefined> = [];
    await makeReady({
      provider: "antigravity",
      onExtensionRequest: ({ prompt }) => {
        ids.push(prompt.toolCallId);
        return { answer: { type: "ask_question", outcome: "skipped" } };
      },
    });
    const update = (toolCallId: string, title: string, status: string) =>
      writeStdout({
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId, title, status } },
      });
    const ask = async (toolCallId?: string) => {
      writeStdout({
        id: "rpc",
        method: "elicitation/create",
        params: {
          toolCallId,
          requestedSchema: {
            type: "object",
            properties: { q1: { type: "string", title: "Which?" } },
          },
        },
      });
      expect((await waitForStdinLines())[0]).toMatchObject({ result: { action: "decline" } });
    };
    update("active", "Run ask_question", "in_progress");
    update("other", "Read file", "in_progress");
    update("old", "ask_question", "completed");
    await ask();
    await ask("explicit");
    update("active", "Run ask_question", "failed");
    await ask();
    expect(ids).toEqual(["active", "explicit", undefined]);
  });

  it.each(["$/cancel_request", "$/cancelRequest", "turn end", "interrupt", "exit"])(
    "withdraws an Antigravity question on %s",
    async (how) => {
      let signal: AbortSignal | undefined;
      let respond!: () => void;
      const session = await makeReady({
        provider: "antigravity",
        onExtensionRequest: (req) => {
          signal = req.signal;
          return new Promise((resolve) => {
            respond = () => resolve({ answer: { type: "ask_question", outcome: "skipped" } });
          });
        },
      });
      session.sendMessage("ask");
      const [turn] = await waitForStdinLines();
      writeStdout({
        id: 0,
        method: "elicitation/create",
        params: {
          mode: "form",
          requestedSchema: {
            type: "object",
            properties: { q1: { type: "string", title: "Which?" } },
          },
        },
      });
      await waitForCondition(() => !!signal, "missing live form");
      if (how === "interrupt") {
        await session.interruptCurrentTurn();
        expect(readStdinLines()).toContainEqual({
          jsonrpc: "2.0",
          id: 0,
          result: { action: "cancel" },
        });
      } else if (how === "exit") mockChild.emit("exit", 0);
      else if (how === "turn end") writeStdout({ id: turn.id, result: { stopReason: "end_turn" } });
      else writeStdout({ method: how, params: { id: 0 } });
      await waitForCondition(() => !!signal?.aborted, "form not withdrawn");
      respond();
      if (how !== "turn end" && how !== "exit")
        writeStdout({ id: turn.id, result: { stopReason: "cancelled" } });
      await new Promise((resolve) => setImmediate(resolve));
      expect(readStdinLines()).toEqual([]);
    },
  );

  it.each(["listSessions", "loadHistory"] as const)(
    "never advertises elicitation for read-only %s calls",
    async (method) => {
      const session = new AcpSession({
        provider: "antigravity",
        onExtensionRequest: () => ({ cancelled: true }),
      });
      const stop = vi.spyOn(session, "stop").mockResolvedValue();
      const read =
        method === "listSessions" ? session.listSessions() : session.loadHistory("history");
      const [init] = readStdinLines();
      expect(init.params).not.toHaveProperty("clientCapabilities.elicitation");
      writeStdout({ id: init.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      await read;
      expect(stop).toHaveBeenCalledExactlyOnceWith(200);
    },
  );

  it("maps exact Kimi options, including long IDs and skip choices, through permission RPC", async () => {
    const { kimiQuestion } = await import("#src/providers/kimi-question.js");
    const longId = "choice-".repeat(60);
    const decisions = ["answer", "skip", "skip", "skip"];
    await makeReady({
      provider: "kimi",
      onPermissionRequest: (request) => {
        const mapping = kimiQuestion(request.input, request.options, request.toolCall.toolCallId);
        expect(mapping.prompt.toolCallId).toBe("kimi-tool");
        const question = mapping.prompt.questions[0];
        expect(question.prompt).toBe("Which color?");
        expect(question.options[0].id.length).toBeLessThanOrEqual(256);
        return mapping.result(
          decisions.shift() === "answer"
            ? {
                type: "ask_question",
                outcome: "answered",
                answers: [{ questionId: question.id, selectedOptionIds: [question.options[0].id] }],
              }
            : { type: "ask_question", outcome: "skipped" },
        );
      },
    });
    const answer = { name: "Blue", kind: "allow_once", optionId: longId };
    const skip = { name: "Skip", kind: "allow_once", optionId: "skip" };
    const no = { name: "No", kind: "reject_once", optionId: "no" };
    for (const [options, expected] of [
      [[answer, skip], longId],
      [[answer, skip, no], "no"],
      [[answer, skip], "skip"],
      [[answer], null],
    ] as const) {
      writeStdout({
        method: "session/request_permission",
        id: "k",
        params: {
          options,
          toolCall: {
            toolCallId: "kimi-tool",
            title: "AskUserQuestion",
            rawInput: { question: "Which color?" },
          },
        },
      });
      expect((await waitForStdinLines())[0]).toMatchObject({
        id: "k",
        result: {
          outcome: expected
            ? { outcome: "selected", optionId: expected }
            : { outcome: "cancelled" },
        },
      });
    }
  });

  it("reads Antigravity history without advertising forms and maps a standalone compact after joining chunks", async () => {
    const { closeAcpHistoryClients, readAntigravityMessages } = await import(
      "#src/serve/history/acp.js"
    );
    onTestFinished(closeAcpHistoryClients);
    const history = readAntigravityMessages("h1", "/tmp", process.env);
    const [init] = await waitForStdinLines();
    expect(init.params).not.toHaveProperty("clientCapabilities.elicitation");
    writeStdout({
      id: init.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    const [load] = await waitForStdinLines();
    for (const [sessionUpdate, text] of [
      ["user_message_chunk", "/com"],
      ["user_message_chunk", "pact"],
      ["turn_completed", ""],
      ["user_message_chunk", "继续"],
      ["agent_message_chunk", "/compact"],
      ["user_message_chunk", "/compact with text"],
    ]) {
      writeStdout({
        method: "session/update",
        params: { sessionId: "h1", update: { sessionUpdate, content: { type: "text", text } } },
      });
    }
    writeStdout({
      method: "session/update",
      params: {
        sessionId: "h1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-denied",
          name: "run_command",
          kind: "execute",
          status: "failed",
          title: "python3 -c 'print(1)'",
          rawInput: { CommandLine: "python3 -c 'print(1)'" },
        },
      },
    });
    for (const update of [
      {
        sessionUpdate: "tool_call",
        toolCallId: "manual",
        kind: "execute",
        title: "pwd",
        status: "pending",
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "manual",
        status: "failed",
        rawOutput:
          'permission check failed for unsandboxed "pwd": user denied permission to run command:\npwd\nDo not attempt to circumvent this denial.',
      },
      { sessionUpdate: "tool_call_update", toolCallId: "manual", status: "pending", title: "late" },
      {
        sessionUpdate: "tool_call",
        toolCallId: "aborted",
        kind: "read",
        status: "canceled",
        content: [{ type: "content", content: { type: "text", text: "EACCES --password hidden" } }],
      },
      { sessionUpdate: "tool_call", toolCallId: "unanswered", kind: "read", status: "in_progress" },
      { sessionUpdate: "turn_completed" },
    ])
      writeStdout({ method: "session/update", params: { sessionId: "h1", update } });
    writeStdout({ id: load.id, result: {} });
    await expect(history).resolves.toEqual([
      { role: "system", text: "上下文已压缩" },
      { role: "user", text: "继续" },
      { role: "assistant", text: "/compact" },
      { role: "user", text: "/compact with text" },
      {
        role: "activity",
        text: "运行命令：python3 -c 'print(1)'",
        toolId: "call-denied",
        toolName: "run_command",
        parameters: {
          CommandLine: "python3 -c 'print(1)'",
          title: "python3 -c 'print(1)'",
          kind: "execute",
        },
        status: "error",
      },
      expect.objectContaining({ toolId: "manual", status: "error", denied: true }),
      expect.objectContaining({
        toolId: "aborted",
        status: "error",
        output: "EACCES --password [redacted]",
      }),
      expect.objectContaining({ toolId: "unanswered", status: "done" }),
    ]);
  });
  it("does not expose arbitrary provider output via control errors", () => {
    expect(sessionControlErrorMessage(new Error("这是用户输入"))).toBe("操作失败，请重试");
    expect(sessionControlErrorMessage(new Error("RPC failed: token=demo"))).toBe(
      "RPC failed: token=[REDACTED]",
    );
  });
});
