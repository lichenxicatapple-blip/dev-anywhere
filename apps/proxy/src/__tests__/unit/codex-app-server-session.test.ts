import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  maxTicks = 50,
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

async function waitForStdinMethods(...methods: string[]) {
  const lines: Array<Record<string, unknown>> = [];
  await waitForCondition(
    () => {
      lines.push(...readStdinLines());
      return methods.every((method) => lines.some((line) => line.method === method));
    },
    `timed out waiting for ${methods.join(", ")}`,
  );
  return methods.map((method) => lines.find((line) => line.method === method)!);
}

describe("CodexAppServerSession", () => {
  let CodexAppServerSession: typeof import("#src/worker/codex-app-server-session.js").CodexAppServerSession;

  beforeEach(async () => {
    vi.stubEnv("CODEX_BIN", "codex");
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_CONTEXT", undefined);
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_SESSION", undefined);
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_SOCKET", undefined);
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_PROOF", undefined);
    mockChild = createChildProcessFake();
    const { spawn } = await import("node:child_process");
    vi.mocked(spawn).mockClear();
    const mod = await import("#src/worker/codex-app-server-session.js");
    CodexAppServerSession = mod.CodexAppServerSession;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("starts Codex app-server over stdio and sends initialize", async () => {
    const { spawn } = await import("node:child_process");
    const session = new CodexAppServerSession({ cwd: "/tmp/project" });

    expect(session.start()).toBe(12345);

    const spawnCall = vi.mocked(spawn).mock.calls[0];
    expect(spawnCall[0]).toMatch(/codex$/);
    expect(spawnCall[1]).toEqual(["app-server", "--listen", "stdio://"]);
    expect(spawnCall[2]).toEqual(
      expect.objectContaining({
        cwd: "/tmp/project",
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    expect(readStdinLines()[0]).toMatchObject({
      method: "initialize",
      params: {
        clientInfo: {
          name: "dev-anywhere",
        },
      },
    });
  });

  it("rejects readiness when initialize never responds", async () => {
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      requestTimeoutMs: 5,
    });
    session.start();
    readStdinLines();

    await expect(session.waitUntilReady()).rejects.toThrow(/initialize.*timed out/i);
  });

  it("rejects readiness and pending requests when app-server exits before thread is ready", async () => {
    const session = new CodexAppServerSession({ cwd: "/tmp/project" });
    session.start();
    readStdinLines();
    const ready = session.waitUntilReady();

    mockChild.emit("exit", 1);

    await expect(ready).rejects.toThrow(/exited before ready/i);
  });

  it("rejects readiness when app-server spawn emits an error", async () => {
    const exitCodes: number[] = [];
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      onExit: (code) => exitCodes.push(code),
    });
    session.start();
    readStdinLines();

    mockChild.emit("error", new Error("spawn ENOENT"));

    await expect(session.waitUntilReady()).rejects.toThrow(/failed to start.*spawn ENOENT/i);
    expect(exitCodes).toEqual([1]);
    expect(session.getStderr()).toContain("spawn ENOENT");
  });

  it("keeps only a bounded tail of app-server stderr", () => {
    const session = new CodexAppServerSession({ cwd: "/tmp/project" });
    session.start();
    readStdinLines();

    mockChild.mockStderr.write(`prefix-${"x".repeat(9_000)}-tail`);

    expect(session.getStderr().length).toBe(8_192);
    expect(session.getStderr()).not.toContain("prefix-");
    expect(session.getStderr()).toContain("-tail");
  });

  it("rejects readiness when thread start does not return a thread id", async () => {
    const session = new CodexAppServerSession({ cwd: "/tmp/project" });
    session.start();
    readStdinLines();

    writeStdout({
      id: 1,
      result: {
        userAgent: "codex",
        codexHome: "/tmp",
        platformFamily: "unix",
        platformOs: "macos",
      },
    });
    const threadStart = (await waitForStdinLines())[0];
    writeStdout({
      id: threadStart.id,
      result: { thread: {} },
    });

    await expect(session.waitUntilReady()).rejects.toThrow(/thread id/i);
  });

  it("starts a thread after initialize and maps permission mode", async () => {
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      permissionMode: "bypassPermissions",
    });
    session.start();
    readStdinLines();

    writeStdout({
      id: 1,
      result: {
        userAgent: "codex",
        codexHome: "/tmp",
        platformFamily: "unix",
        platformOs: "macos",
      },
    });

    expect((await waitForStdinLines())[0]).toMatchObject({
      method: "thread/start",
      params: {
        cwd: "/tmp/project",
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      },
    });
  });

  it("rejects the removed legacy strict approval policy", async () => {
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      resumeSessionId: "thread-existing",
      permissionMode: "default",
    });
    session.start();
    readStdinLines();

    writeStdout({
      id: 1,
      result: {
        userAgent: "codex",
        codexHome: "/tmp",
        platformFamily: "unix",
        platformOs: "macos",
      },
    });

    await expect(session.waitUntilReady()).rejects.toThrow(/不支持.*严格审批/);
    expect(readStdinLines()).toEqual([]);
  });

  it("preserves the canonical active-writer error from thread/resume", async () => {
    const threadId = "019fa141-cdaf-78a2-a6c1-9cca04fb9f9a";
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      resumeSessionId: threadId,
      permissionMode: "auto",
    });
    session.start();
    readStdinLines();

    writeStdout({ id: 1, result: { userAgent: "codex" } });
    const threadResume = (await waitForStdinLines())[0];
    writeStdout({
      id: threadResume.id,
      error: {
        code: -32600,
        message: `thread ${threadId} already has an active writer`,
      },
    });

    await expect(session.waitUntilReady()).rejects.toThrow(
      `thread ${threadId} already has an active writer`,
    );
  });

  it("queues user input until the thread is ready, then starts a turn", async () => {
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      permissionMode: "auto",
    });
    session.start();
    readStdinLines();
    session.sendMessage("Hello Codex");

    writeStdout({
      id: 1,
      result: {
        userAgent: "codex",
        codexHome: "/tmp",
        platformFamily: "unix",
        platformOs: "macos",
      },
    });
    const threadStart = (await waitForStdinLines())[0];
    expect(threadStart).toMatchObject({
      method: "thread/start",
      params: {
        approvalPolicy: "on-request",
      },
    });
    writeStdout({
      id: threadStart.id,
      result: {
        thread: { id: "thread-1" },
      },
    });

    const [turnStart] = await waitForStdinMethods("turn/start");
    expect(turnStart).toMatchObject({
      method: "turn/start",
      params: {
        threadId: "thread-1",
        input: [{ type: "text", text: "Hello Codex", text_elements: [] }],
        approvalPolicy: "on-request",
      },
    });
  });

  async function openThread(
    resume = false,
    onExtensionRequest?: import("#src/providers/interactive-requests.js").ExtensionHandler,
    onEvent?: (event: import("#src/worker/json-session.js").StreamJsonEvent) => void,
  ) {
    const onControlsChange = vi.fn();
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      resumeSessionId: resume ? "thread-1" : undefined,
      onExtensionRequest,
      onControlsChange,
      onEvent,
    });
    session.start();
    const [initialize] = readStdinLines();
    writeStdout({ id: initialize.id, result: {} });
    const [start] = await waitForStdinLines();
    expect(start.method).toBe(resume ? "thread/resume" : "thread/start");
    if (onExtensionRequest)
      expect(start.params).toMatchObject({
        config: { "features.default_mode_request_user_input": true },
      });
    else expect(start.params).not.toHaveProperty("config");
    writeStdout({
      id: start.id,
      result: { thread: { id: "thread-1" }, model: "model-a", reasoningEffort: "low" },
    });
    await expect(session.waitUntilReady()).resolves.toBe("thread-1");
    const [skills, models] = await waitForStdinMethods("skills/list", "model/list");
    expect(skills.params).toEqual({ cwds: ["/tmp/project"] });
    expect(models.params).toEqual({ includeHidden: false });
    expect(session.getControls()).toMatchObject({
      currentModelId: "model-a",
      currentReasoningEffort: "low",
      canCompact: true,
    });
    return { session, skills, models, onControlsChange };
  }

  it("uses only enabled skills, preserving exact token boundaries and structured history metadata", async () => {
    const { session, skills, models } = await openThread();
    const skill = {
      name: "review",
      path: "/tmp/project/skills/review/SKILL.md",
      description: "Review changes",
    };
    writeStdout({
      id: skills.id,
      result: {
        data: [
          {
            cwd: "/tmp/project",
            skills: [
              skill,
              { ...skill, name: "disabled", enabled: false },
              { ...skill, name: "model" },
              { ...skill, name: "compact" },
            ],
          },
        ],
      },
    });
    writeStdout({ id: models.id, result: { data: [] } });
    await waitForCondition(() => session.getCommands().length === 1, "skills missing");
    expect(session.getCommands()).toEqual([
      { name: "/review", source: "codex-skill", description: "Review changes" },
    ]);
    for (const text of [
      "/review",
      "/review  main\n文件.ts",
      "/reviewer",
      "/review/path",
      "/disabled",
      "text /review",
    ]) {
      session.sendMessage(text);
      const [start] = await waitForStdinLines();
      expect(start.method).toBe("turn/start");
      expect(start.params).toMatchObject({
        input:
          text === "/review" || text.startsWith("/review ")
            ? [
                {
                  type: "text",
                  text: "$" + text.slice(1),
                  text_elements: [{ byteRange: { start: 0, end: 7 }, placeholder: "/review" }],
                },
                { type: "skill", name: skill.name, path: skill.path },
              ]
            : [{ type: "text", text, text_elements: [] }],
      });
      writeStdout({ id: start.id, result: {} });
    }
    writeStdout({ method: "skills/changed", params: {} });
    const [refresh] = await waitForStdinLines();
    expect(refresh.method).toBe("skills/list");
    writeStdout({ id: refresh.id, error: { message: "not supported" } });
    await waitForCondition(() => session.getCommands().length === 0, "stale skill remained");
    session.sendMessage("/review");
    expect((await waitForStdinLines())[0].params).toMatchObject({
      input: [{ type: "text", text: "/review" }],
    });
  });

  it("paginates visible models after resume, applies native thread settings and respects live reroutes", async () => {
    const { session, skills, models, onControlsChange } = await openThread(true);
    writeStdout({ id: skills.id, error: { message: "no skills/list" } });
    writeStdout({
      id: models.id,
      result: {
        data: [
          { id: "hidden", hidden: true },
          { id: "model-a", displayName: "A", isDefault: true },
        ],
        nextCursor: "page-two",
      },
    });
    const [next] = await waitForStdinLines();
    expect(next).toMatchObject({
      method: "model/list",
      params: { includeHidden: false, cursor: "page-two" },
    });
    writeStdout({
      id: next.id,
      result: {
        data: [
          {
            id: "model-b",
            displayName: "B",
            description: "B description",
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { reasoningEffort: "zeta" },
              { reasoningEffort: "high", description: "deeper" },
              { reasoningEffort: "medium" },
              { reasoningEffort: "custom" },
            ],
          },
        ],
        nextCursor: null,
      },
    });
    await waitForCondition(() => session.getControls().models.length === 2, "models missing");
    expect(session.getControls().models).toMatchObject([
      { id: "model-a", label: "A", isDefault: true },
      {
        id: "model-b",
        label: "B",
        description: "B description",
        defaultReasoningEffort: "medium",
        reasoningEfforts: [
          { value: "medium" },
          { value: "high", label: "High", description: "deeper" },
          { value: "zeta" },
          { value: "custom" },
        ],
      },
    ]);
    await expect(session.setModel("hidden")).rejects.toThrow();
    await expect(session.setModel("model-b", "low")).rejects.toThrow();
    const change = session.setModel("model-b", "high");
    const [request] = await waitForStdinLines();
    expect(request).toMatchObject({
      method: "thread/settings/update",
      params: { threadId: "thread-1", model: "model-b", effort: "high" },
    });
    writeStdout({
      method: "thread/settings/updated",
      params: { threadId: "thread-1", threadSettings: { model: "model-b", effort: "medium" } },
    });
    writeStdout({ id: request.id, result: {} });
    await change;
    expect(session.getControls()).toMatchObject({
      currentModelId: "model-b",
      currentReasoningEffort: "medium",
    });
    writeStdout({ method: "model/rerouted", params: { threadId: "thread-1", toModel: "model-a" } });
    await waitForCondition(
      () => session.getControls().currentModelId === "model-a",
      "reroute missing",
    );
    expect(onControlsChange).toHaveBeenCalled();
    writeStdout({ method: "turn/started", params: { turn: { id: "busy" } } });
    await new Promise((resolve) => setImmediate(resolve));
    await expect(session.setModel("model-b")).rejects.toThrow(/空闲/);
    await expect(session.compact()).rejects.toThrow(/空闲/);
  });

  it("sends an explicit compatible effort when switching models and hides stale provider values", async () => {
    const { session, skills, models } = await openThread();
    writeStdout({ id: skills.id, result: { data: [] } });
    writeStdout({
      id: models.id,
      result: {
        data: [
          { id: "astra", supportedReasoningEfforts: [{ reasoningEffort: "persistent" }] },
          {
            id: "sol",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            defaultReasoningEffort: "high",
          },
          { id: "basic", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
          { id: "plain" },
        ],
      },
    });
    writeStdout({
      method: "thread/settings/updated",
      params: { threadId: "thread-1", threadSettings: { model: "astra", effort: "persistent" } },
    });
    await waitForCondition(
      () =>
        session.getControls().models.length === 4 &&
        session.getControls().currentReasoningEffort === "persistent",
      "missing model catalog or initial effort",
    );

    async function switchTo(model: string, expectedEffort?: string) {
      const change = session.setModel(model);
      const [request] = await waitForStdinLines();
      expect(request.method).toBe("thread/settings/update");
      expect(request.params).toEqual({
        threadId: "thread-1",
        model,
        ...(expectedEffort ? { effort: expectedEffort } : {}),
      });
      writeStdout({ id: request.id, result: {} });
      await change;
      return session.getControls().currentReasoningEffort;
    }

    expect(await switchTo("sol", "high")).toBe("high");
    expect(await switchTo("basic", "low")).toBe("low");
    expect(await switchTo("sol")).toBe("low");
    expect(await switchTo("plain")).toBeUndefined();
    writeStdout({
      method: "thread/settings/updated",
      params: { threadId: "thread-1", threadSettings: { model: "sol", effort: "persistent" } },
    });
    await waitForCondition(() => session.getControls().currentModelId === "sol", "no update");
    expect(session.getControls().currentReasoningEffort).toBeUndefined();
  });

  it("releases the compact guard on RPC failure and on contextCompaction", async () => {
    const { session, skills, models } = await openThread();
    writeStdout({ id: skills.id, result: { data: [] } });
    writeStdout({ id: models.id, result: { data: [] } });
    const failed = session.compact();
    const [request] = await waitForStdinLines();
    expect(request).toMatchObject({
      method: "thread/compact/start",
      params: { threadId: "thread-1" },
    });
    writeStdout({ id: request.id, error: { message: "cannot compact" } });
    await expect(failed).rejects.toThrow("cannot compact");
    const success = session.compact();
    writeStdout({ id: (await waitForStdinLines())[0].id, result: {} });
    await success;
    await expect(session.compact()).rejects.toThrow(/空闲/);
    writeStdout({
      method: "item/completed",
      params: { turnId: "c1", item: { type: "contextCompaction" } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const again = session.compact();
    writeStdout({ id: (await waitForStdinLines())[0].id, result: {} });
    await again;
  });

  it("does not reopen a completed turn from a late start response or unlock the next compaction on duplicates", async () => {
    const { session, skills, models } = await openThread();
    writeStdout({ id: skills.id, result: { data: [] } });
    writeStdout({ id: models.id, result: { data: [] } });
    session.sendMessage("hello");
    const [start] = await waitForStdinLines();
    await expect(session.compact()).rejects.toThrow(/空闲/);
    const completed = (id: string) => ({
      method: "turn/completed",
      params: { turn: { id, status: "completed" } },
    });
    writeStdout(completed("t"));
    writeStdout({ id: start.id, result: { turn: { id: "t" } } });
    await new Promise((resolve) => setImmediate(resolve));
    const beginCompression = async () => {
      const request = session.compact();
      writeStdout({ id: (await waitForStdinLines())[0].id, result: {} });
      await request;
    };
    await beginCompression();
    writeStdout({
      method: "item/completed",
      params: { turnId: "first", item: { type: "contextCompaction" } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    await beginCompression();
    writeStdout({ method: "thread/compacted", params: { turnId: "first" } });
    writeStdout(completed("first"));
    await new Promise((resolve) => setImmediate(resolve));
    await expect(session.compact()).rejects.toThrow(/空闲/);
    writeStdout({ method: "thread/compacted", params: { turnId: "second" } });
    await new Promise((resolve) => setImmediate(resolve));
    await beginCompression();
  });

  it("emits app-server notifications as Codex events", async () => {
    const events: Array<Record<string, unknown>> = [];
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      onEvent: (event) => events.push(event),
    });
    session.start();

    writeStdout({
      method: "item/agentMessage/delta",
      params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", delta: "OK" },
    });
    await waitForCondition(() => events.length === 1, "codex notification timed out");

    expect(events).toEqual([
      {
        type: "codex_app_server",
        method: "item/agentMessage/delta",
        params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", delta: "OK" },
      },
    ]);
  });

  it("responds to item approval requests with Codex item decisions", async () => {
    const approvalStrategy = vi.fn(async () => ({ behavior: "allow" as const }));
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      approvalStrategy,
    });
    session.start();
    readStdinLines();

    writeStdout({
      id: "approval-1",
      method: "item/commandExecution/requestApproval",
      params: { itemId: "cmd-id", command: "pnpm test", cwd: "/tmp/project" },
    });
    await waitForCondition(
      () => approvalStrategy.mock.calls.length === 1 && mockChild.mockStdin.readableLength > 0,
      "approval response timed out",
    );

    expect(approvalStrategy).toHaveBeenCalledWith(
      "Bash",
      {
        itemId: "cmd-id",
        command: "pnpm test",
        cwd: "/tmp/project",
      },
      expect.any(AbortSignal),
      "cmd-id",
    );
    expect(readStdinLines()[0]).toMatchObject({
      jsonrpc: "2.0",
      id: "approval-1",
      result: { decision: "accept" },
    });
  });

  it("responds to legacy Codex exec approval requests with review decisions", async () => {
    const approvalStrategy = vi.fn(async () => ({ behavior: "deny" as const }));
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      approvalStrategy,
    });
    session.start();
    readStdinLines();

    writeStdout({
      id: "legacy-approval-1",
      method: "execCommandApproval",
      params: { callId: "cmd-id", command: ["pnpm", "test"], cwd: "/tmp/project" },
    });
    await waitForCondition(
      () => approvalStrategy.mock.calls.length === 1 && mockChild.mockStdin.readableLength > 0,
      "legacy approval response timed out",
    );

    expect(approvalStrategy).toHaveBeenCalledWith(
      "Bash",
      {
        callId: "cmd-id",
        commandArgv: ["pnpm", "test"],
        command: "pnpm test",
        cwd: "/tmp/project",
      },
      expect.any(AbortSignal),
      "cmd-id",
    );
    expect(readStdinLines()[0]).toMatchObject({
      jsonrpc: "2.0",
      id: "legacy-approval-1",
      result: { decision: "denied" },
    });
  });

  it.each(["item/fileChange/requestApproval", "applyPatchApproval"])(
    "links a %s by the provider item id",
    async (method) => {
      const approvalStrategy = vi.fn(async () => ({ behavior: "deny" as const }));
      const session = new CodexAppServerSession({ cwd: "/tmp/project", approvalStrategy });
      session.start();
      readStdinLines();
      writeStdout({ id: "rpc-id", method, params: { itemId: "patch-item" } });
      await waitForCondition(
        () => approvalStrategy.mock.calls.length === 1,
        "patch approval timed out",
      );
      expect(approvalStrategy).toHaveBeenCalledWith(
        "Patch",
        { itemId: "patch-item" },
        expect.any(AbortSignal),
        "patch-item",
      );
    },
  );

  it("responds to Codex permission profile approval requests with granted permissions", async () => {
    const approvalStrategy = vi.fn(async () => ({ behavior: "allow" as const }));
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      approvalStrategy,
    });
    session.start();
    readStdinLines();

    const permissions = {
      network: { enabled: true },
      fileSystem: { read: ["/tmp/project"], write: ["/tmp/project"] },
    };
    writeStdout({
      id: "permission-approval-1",
      method: "item/permissions/requestApproval",
      params: { itemId: "related-command", reason: "Need project access", permissions },
    });
    await waitForCondition(
      () => approvalStrategy.mock.calls.length === 1 && mockChild.mockStdin.readableLength > 0,
      "permission approval response timed out",
    );

    expect(approvalStrategy).toHaveBeenCalledWith(
      "Permissions",
      {
        itemId: "related-command",
        reason: "Need project access",
        permissions,
      },
      expect.any(AbortSignal),
    );
    expect(readStdinLines()[0]).toMatchObject({
      jsonrpc: "2.0",
      id: "permission-approval-1",
      result: { permissions, scope: "turn" },
    });
  });

  it("denies Codex permission profile approval requests with an empty grant", async () => {
    const approvalStrategy = vi.fn(async () => ({ behavior: "deny" as const }));
    const session = new CodexAppServerSession({
      cwd: "/tmp/project",
      approvalStrategy,
    });
    session.start();
    readStdinLines();

    writeStdout({
      id: "permission-approval-2",
      method: "item/permissions/requestApproval",
      params: {
        permissions: {
          network: { enabled: true },
          fileSystem: { read: ["/tmp/project"], write: ["/tmp/project"] },
        },
      },
    });
    const response = (await waitForStdinLines("permission denial response timed out"))[0];

    expect(response).toMatchObject({
      jsonrpc: "2.0",
      id: "permission-approval-2",
      result: { permissions: {}, scope: "turn", strictAutoReview: true },
    });
  });
  it("round-trips requestUserInput using short IDs for repeated labels, a long key and a secret free field", async () => {
    const label = "很长的模型标签".repeat(60);
    const key = "question".repeat(40);
    const onExtensionRequest = vi.fn(() => ({
      answer: {
        type: "ask_question" as const,
        outcome: "answered" as const,
        answers: [
          { questionId: "q-0", selectedOptionIds: ["opt-1"] },
          { questionId: "q-1", selectedOptionIds: [], freeText: "  text reply  " },
        ],
      },
    }));
    const { skills, models } = await openThread(false, onExtensionRequest);
    writeStdout({ id: skills.id, result: { data: [] } });
    writeStdout({ id: models.id, result: { data: [] } });
    writeStdout({
      method: "item/tool/requestUserInput",
      id: 0,
      params: {
        threadId: "thread-1",
        itemId: "call",
        questions: [
          {
            id: key,
            question: "Which?",
            header: "Layout",
            isOther: true,
            isSecret: false,
            options: [
              { label, description: "A" },
              { label, description: "B" },
            ],
          },
          { id: "secret", question: "Free field", isSecret: true, isOther: false, options: null },
        ],
      },
    });
    expect((await waitForStdinLines())[0]).toEqual({
      id: 0,
      jsonrpc: "2.0",
      result: {
        answers: {
          [key]: { answers: [label] },
          secret: { answers: ["text reply"] },
        },
      },
    });
    expect(onExtensionRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 0,
        sessionId: "thread-1",
        prompt: {
          type: "ask_question",
          toolCallId: "call",
          questions: [
            {
              id: "q-0",
              header: "Layout",
              prompt: "Which?",
              allowOther: true,
              secret: false,
              options: [
                { id: "opt-0", label, description: "A" },
                { id: "opt-1", label, description: "B" },
              ],
            },
            { id: "q-1", prompt: "Free field", secret: true, allowOther: true, options: [] },
          ],
        },
      }),
    );
  });

  const inputRequest = {
    id: 0,
    method: "item/tool/requestUserInput",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      questions: [{ id: "q", question: "Reply?", options: null }],
    },
  };

  it("skips malformed or skipped input with an empty answer record", async () => {
    const handler = vi.fn(() => ({
      answer: { type: "ask_question" as const, outcome: "skipped" as const },
    }));
    const { skills, models } = await openThread(false, handler);
    for (const entry of [skills, models]) writeStdout({ id: entry.id, result: { data: [] } });
    for (const params of [
      { questions: [] },
      { questions: [{}] },
      { ...inputRequest.params, threadId: "wrong-thread" },
      inputRequest.params,
    ]) {
      writeStdout({ ...inputRequest, params });
      expect((await waitForStdinLines())[0]).toEqual({
        jsonrpc: "2.0",
        id: 0,
        result: { answers: {} },
      });
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(["serverRequest/resolved", "turn/completed", "interrupt"] as const)(
    "withdraws a pending question on %s and ignores a late answer",
    async (how) => {
      let signal: AbortSignal | undefined;
      let answer!: () => void;
      const { session, skills, models } = await openThread(false, (request) => {
        signal = request.signal;
        return new Promise((resolve) => {
          answer = () =>
            resolve({ answer: { type: "ask_question", outcome: "answered", answers: [] } });
        });
      });
      for (const item of [skills, models]) writeStdout({ id: item.id, result: { data: [] } });
      writeStdout({
        method: "turn/started",
        params: { threadId: "thread-1", turn: { id: "turn-1" } },
      });
      writeStdout(inputRequest);
      await waitForCondition(() => !!signal, "missing question");
      if (how === "interrupt") {
        const done = session.interruptCurrentTurn();
        const lines = await waitForStdinLines();
        expect(lines).toEqual([
          expect.objectContaining({ method: "turn/interrupt" }),
          { id: 0, jsonrpc: "2.0", result: { answers: {} } },
        ]);
        writeStdout({ id: lines[0].id, result: {} });
        await done;
      } else {
        writeStdout({
          method: how,
          params: { threadId: "thread-1", requestId: 0, turn: { id: "turn-1" } },
        });
      }
      await waitForCondition(() => !!signal?.aborted, "missing cancellation");
      answer();
      await new Promise((resolve) => setImmediate(resolve));
      expect(readStdinLines()).toEqual([]);
    },
  );

  it("tracks getActiveTurnKind across chat, compaction, and turn interrupt", async () => {
    const events: unknown[] = [];
    const { session, skills, models } = await openThread(false, undefined, (ev) => events.push(ev));
    for (const item of [skills, models]) writeStdout({ id: item.id, result: { data: [] } });
    expect(session.getActiveTurnKind()).toBeUndefined();

    session.sendMessage("check status");
    expect(session.getActiveTurnKind()).toBe("chat");
    const [startReq] = await waitForStdinLines();
    writeStdout({ id: startReq.id, result: { turn: { id: "turn-chat-1" } } });
    writeStdout({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-chat-1" } },
    });
    expect(session.getActiveTurnKind()).toBe("chat");

    const interrupting = session.interruptCurrentTurn();
    expect(session.getActiveTurnKind()).toBeUndefined();
    // Trailing delta while interrupting must not be forwarded after worker_interrupted.
    writeStdout({
      method: "item/agentMessage/delta",
      params: { threadId: "thread-1", itemId: "msg-1", delta: "late" },
    });
    const [interruptReq] = await waitForStdinLines();
    writeStdout({ id: interruptReq.id, result: {} });
    await interrupting;
    writeStdout({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-chat-1", status: "interrupted" } },
    });
    expect(session.getActiveTurnKind()).toBeUndefined();
    expect(
      events.some((ev) => (ev as { method?: string }).method === "item/agentMessage/delta"),
    ).toBe(false);

    const compactPromise = session.compact();
    expect(session.getActiveTurnKind()).toBe("compact");
    const [compactReq] = await waitForStdinLines();
    writeStdout({ id: compactReq.id, result: {} });
    await compactPromise;
    expect(session.getActiveTurnKind()).toBe("compact");
    writeStdout({
      method: "thread/compacted",
      params: { threadId: "thread-1", turnId: "turn-compact-1" },
    });
    expect(session.getActiveTurnKind()).toBeUndefined();
  });
});
