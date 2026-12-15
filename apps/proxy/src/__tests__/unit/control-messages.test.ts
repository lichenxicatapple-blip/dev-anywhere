import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionState } from "@dev-anywhere/shared";
import { createControlMessageHandlers } from "#src/serve/handlers/control-messages.js";
import { createSessionManagerFake } from "./test-fakes.js";

const createMockSessionManager = createSessionManagerFake;

describe("control-messages: path traversal defense", () => {
  let sent: string[];

  beforeEach(() => {
    sent = [];
  });

  it("rejects relative path", async () => {
    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirListRequest({ path: "relative/path", includeHidden: false });

    const response = JSON.parse(sent[0]);
    expect(response.type).toBe("dir_list_response");
    expect(response.errorCode).toBe("INVALID_PATH");
    expect(response.error).toContain("Invalid path");
    expect(response.entries).toEqual([]);
    expect(response.includeHidden).toBe(false);
  });

  it("rejects relative path with .. traversal", async () => {
    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirListRequest({ path: "../../../etc/passwd", includeHidden: false });

    const response = JSON.parse(sent[0]);
    expect(response.error).toContain("Invalid path");
  });

  it("normalizes absolute path with .. but still allows it (resolved to valid path)", async () => {
    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    // normalize resolves this to /etc/passwd which is a valid absolute path
    await handlers.handleDirListRequest({
      path: "/home/user/../../../etc",
      includeHidden: false,
    });

    const response = JSON.parse(sent[0]);
    // 不会被 isPathSafe 拒绝，但 readdir 可能因权限或不存在而失败
    expect(response.type).toBe("dir_list_response");
    expect(response.error).not.toContain("Invalid path");
  });

  it("accepts valid absolute path and returns entries", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-test-"));
    await writeFile(join(tmpDir, "file.txt"), "content");
    await mkdir(join(tmpDir, "subdir"));

    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirListRequest({ path: tmpDir, includeHidden: false });

    const response = JSON.parse(sent[0]);
    expect(response.error).toBeUndefined();
    expect(response.entries.length).toBe(2);
    // 目录排在前面
    expect(response.entries[0].isDir).toBe(true);
    expect(response.entries[0].name).toBe("subdir");
    expect(response.entries[1].isDir).toBe(false);
    expect(response.entries[1].name).toBe("file.txt");

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("returns error for nonexistent path", async () => {
    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirListRequest({
      path: "/nonexistent/path/xyz",
      includeHidden: false,
    });

    const response = JSON.parse(sent[0]);
    expect(response.entries).toEqual([]);
    expect(response.errorCode).toBe("PATH_NOT_FOUND");
    // 任何具体描述都行，但不允许空串/缺失：errorCode 已是机器可读的，error 是给用户看的人话
    expect(typeof response.error).toBe("string");
    expect(response.error.length).toBeGreaterThan(0);
  });

  it("hides dotfiles in listing", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-test-"));
    await writeFile(join(tmpDir, ".hidden"), "secret");
    await mkdir(join(tmpDir, "node_modules"));
    await writeFile(join(tmpDir, "visible.txt"), "content");

    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirListRequest({ path: tmpDir, includeHidden: false });

    const response = JSON.parse(sent[0]);
    expect(response.entries.length).toBe(1);
    expect(response.entries[0].name).toBe("visible.txt");

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("returns hidden entries when explicitly requested", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-test-"));
    await mkdir(join(tmpDir, ".local"));
    await mkdir(join(tmpDir, "node_modules"));
    await writeFile(join(tmpDir, "visible.txt"), "content");

    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirListRequest({ path: tmpDir, includeHidden: true });

    const response = JSON.parse(sent[0]);
    expect(response.includeHidden).toBe(true);
    expect(response.entries.map((entry: { name: string }) => entry.name)).toEqual([
      ".local",
      "node_modules",
      "visible.txt",
    ]);

    await rm(tmpDir, { recursive: true, force: true });
  });
});

describe("control-messages: dir_create", () => {
  let sent: string[];

  beforeEach(() => {
    sent = [];
  });

  it("creates directory at valid absolute path", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-mkdir-"));
    const newDir = join(tmpDir, "my-project");

    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirCreateRequest({ path: newDir });

    const response = JSON.parse(sent[0]);
    expect(response.type).toBe("dir_create_response");
    expect(response.success).toBe(true);
    expect(response.path).toBe(newDir);

    // 验证目录确实存在
    const { statSync } = await import("node:fs");
    expect(statSync(newDir).isDirectory()).toBe(true);

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("creates nested directories recursively", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-mkdir-"));
    const deepDir = join(tmpDir, "a", "b", "c");

    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirCreateRequest({ path: deepDir });

    const response = JSON.parse(sent[0]);
    expect(response.success).toBe(true);

    const { statSync } = await import("node:fs");
    expect(statSync(deepDir).isDirectory()).toBe(true);

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("rejects relative path", async () => {
    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirCreateRequest({ path: "relative/path" });

    const response = JSON.parse(sent[0]);
    expect(response.type).toBe("dir_create_response");
    expect(response.success).toBe(false);
    expect(response.errorCode).toBe("INVALID_PATH");
    expect(response.error).toContain("Invalid path");
  });

  it("succeeds silently if directory already exists", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-mkdir-"));

    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    await handlers.handleDirCreateRequest({ path: tmpDir });

    const response = JSON.parse(sent[0]);
    // recursive: true 使 mkdir 不报错如果已存在
    expect(response.success).toBe(true);

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("returns error for permission-denied path", async () => {
    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());
    // /proc 在 macOS 不存在，/System 需要 root 权限
    await handlers.handleDirCreateRequest({ path: "/System/forbidden-test-dir" });

    const response = JSON.parse(sent[0]);
    expect(response.success).toBe(false);
    expect(typeof response.error).toBe("string");
    expect(response.error.length).toBeGreaterThan(0);
  });
});

describe("control-messages: command list push", () => {
  it("discovers project commands only for Claude, including during refresh", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ctrl-commands-"));
    await mkdir(join(cwd, ".claude", "commands"), { recursive: true });
    await writeFile(join(cwd, ".claude", "commands", "project-only.md"), "A real skill");
    const sent: string[] = [];
    const handlers = createControlMessageHandlers(
      (data) => sent.push(data),
      createMockSessionManager(
        (["claude", "codex", "cursor"] as const).map((provider) => ({
          id: provider,
          kind: "agent" as const,
          mode: "json" as const,
          provider,
          state: SessionState.IDLE,
          createdAt: 1,
          updatedAt: 1,
          cwd,
          pid: 1,
        })),
      ),
    );
    vi.useFakeTimers();
    try {
      for (const id of ["codex", "cursor", "claude"]) await handlers.pushCommandList(id, cwd);
      expect(sent).toHaveLength(1);
      expect(JSON.parse(sent[0])).toMatchObject({
        type: "command_list_push",
        sessionId: "claude",
        commands: expect.arrayContaining([
          { name: "/project-only", description: "A real skill", source: "project-command" },
        ]),
      });
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersToNextTimerAsync();
      expect(sent).toHaveLength(2);
      expect(JSON.parse(sent[1]).sessionId).toBe("claude");
    } finally {
      for (const id of ["codex", "cursor", "claude"]) handlers.cleanup(id);
      vi.useRealTimers();
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("control-messages: provider-aware session resources", () => {
  it("returns files but no Claude commands when command discovery is disabled", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-kimi-resources-"));
    await writeFile(join(tmpDir, "app.ts"), "");
    const sent: string[] = [];
    const handlers = createControlMessageHandlers(
      (data) => sent.push(data),
      createMockSessionManager(),
    );

    await handlers.handleSessionResourcesRequest({
      sessionId: "kimi-1",
      requestId: "resources-1",
      workDir: tmpDir,
      includeCommands: false,
    });

    const response = JSON.parse(sent[0]);
    expect(response.type).toBe("session_resources_response");
    expect(response.requestId).toBe("resources-1");
    expect(response.commands).toEqual([]);
    expect(response.groups[0]).toMatchObject({ path: tmpDir });
    handlers.cleanup("kimi-1");
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("returns cached ACP commands when provider command discovery is disabled", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-kimi-commands-"));
    const sent: string[] = [];
    const handlers = createControlMessageHandlers(
      (data) => sent.push(data),
      createMockSessionManager(),
    );
    const commands = [
      {
        name: "/review",
        description: "Review project",
        argumentHint: "[instructions]",
        source: "kimi",
      },
    ];
    const controls = {
      models: [{ id: "k2", label: "K2" }],
      currentModelId: "k2",
      canCompact: false,
    };
    handlers.setSessionControls("kimi-1", controls);
    handlers.setProviderCommands("kimi-1", commands);

    await handlers.handleSessionResourcesRequest({
      sessionId: "kimi-1",
      requestId: "resources-2",
      workDir: tmpDir,
      includeCommands: false,
    });

    expect(JSON.parse(sent[0])).toMatchObject({
      type: "session_resources_response",
      requestId: "resources-2",
      sessionId: "kimi-1",
      commands,
      controls,
    });
    handlers.cleanup("kimi-1");
    await rm(tmpDir, { recursive: true, force: true });
  });
});

describe("control-messages: file tree push", () => {
  it("sends file_tree_push with grouped 2-level tree", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-tree-"));
    await mkdir(join(tmpDir, "src"));
    await writeFile(join(tmpDir, "src", "index.ts"), "export {}");
    await writeFile(join(tmpDir, "package.json"), "{}");

    const sent: string[] = [];

    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());

    await handlers.pushFileTree("sess-1", tmpDir);

    const response = JSON.parse(sent[0]);
    expect(response.type).toBe("file_tree_push");
    const groups = response.groups as Array<{
      path: string;
      entries: Array<{ name: string; isDir: boolean }>;
    }>;
    expect(groups[0].path).toBe(tmpDir);
    const rootNames = groups[0].entries.map((e) => e.name);
    expect(rootNames).toEqual(expect.arrayContaining(["src", "package.json"]));
    expect(rootNames).not.toContain("src/index.ts");

    const srcGroup = groups.find((g) => g.path === join(tmpDir, "src"));
    expect(srcGroup?.entries.map((e) => e.name)).toContain("index.ts");

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("skips node_modules and dotfiles", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-tree-"));
    await mkdir(join(tmpDir, "node_modules"));
    await writeFile(join(tmpDir, "node_modules", "pkg.js"), "");
    await mkdir(join(tmpDir, ".git"));
    await writeFile(join(tmpDir, "visible.ts"), "");

    const sent: string[] = [];

    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());

    await handlers.pushFileTree("sess-1", tmpDir);

    const response = JSON.parse(sent[0]);
    const rootNames = (response.groups[0].entries as Array<{ name: string }>).map((e) => e.name);
    expect(rootNames).not.toContain("node_modules");
    expect(rootNames).not.toContain(".git");
    expect(rootNames).toContain("visible.ts");
    // node_modules / .git 被跳过, 不应产生子目录分组
    const groupPaths = (response.groups as Array<{ path: string }>).map((g) => g.path);
    expect(groupPaths).not.toContain(join(tmpDir, "node_modules"));
    expect(groupPaths).not.toContain(join(tmpDir, ".git"));

    await rm(tmpDir, { recursive: true, force: true });
  });
});

describe("control-messages: cleanup", () => {
  it("clears refresh timer on cleanup without error", async () => {
    const sent: string[] = [];

    const handlers = createControlMessageHandlers((d) => sent.push(d), createMockSessionManager());

    await handlers.pushCommandList("sess-1", "/tmp");

    // cleanup 应正常完成，不抛异常
    handlers.cleanup("sess-1");
  });
});

describe("control-messages: reinitializeOnReconnect", () => {
  it("sends an empty session sync so relay can clear stale associations", async () => {
    const sent: string[] = [];
    const handlers = createControlMessageHandlers(
      (data) => sent.push(data),
      createMockSessionManager([
        {
          id: "terminated-1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: SessionState.TERMINATED,
          createdAt: 1,
          updatedAt: 1,
          cwd: "/tmp",
          pid: 1,
        },
      ]),
    );

    await handlers.reinitializeOnReconnect();

    expect(sent.map((data) => JSON.parse(data))).toEqual([
      {
        type: "session_sync",
        sessions: [],
      },
    ]);
  });

  it("re-pushes command list and file tree for active sessions", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-reinit-"));
    await writeFile(join(tmpDir, "app.ts"), "");

    const sent: string[] = [];

    const sessionManager = createMockSessionManager([
      {
        id: "active-1",
        kind: "agent",
        mode: "json",
        provider: "claude",
        state: SessionState.WORKING,
        createdAt: 1,
        updatedAt: 1,
        cwd: "/tmp",
        pid: 1,
      },
      {
        id: "terminated-1",
        kind: "agent",
        mode: "json",
        provider: "claude",
        state: SessionState.TERMINATED,
        createdAt: 1,
        updatedAt: 1,
        cwd: "/tmp",
        pid: 1,
      },
    ]);

    const handlers = createControlMessageHandlers((d) => sent.push(d), sessionManager);

    // 先推送一次建立 fileTreeWorkDir
    await handlers.pushFileTree("active-1", tmpDir);
    sent.length = 0;

    await handlers.reinitializeOnReconnect();

    // 应为 active session 推送 session_sync + command_list_push + file_tree_push
    const types = sent.map((s) => JSON.parse(s).type);
    expect(types).toContain("session_sync");
    expect(sent.map((data) => JSON.parse(data))).toContainEqual(
      expect.objectContaining({
        type: "session_sync",
        sessions: [expect.objectContaining({ id: "active-1", kind: "agent" })],
      }),
    );
    expect(types).toContain("command_list_push");
    expect(types).toContain("file_tree_push");
    // terminated session 不应有推送（session_sync 也只包含 active session）
    expect(sent.length).toBe(3);

    // cleanup 定时器
    handlers.cleanup("active-1");
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("reconnects Kimi resources with cached ACP commands, not Claude commands", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "ctrl-kimi-reinit-"));
    await writeFile(join(tmpDir, "app.ts"), "");
    const sent: string[] = [];
    const handlers = createControlMessageHandlers(
      (data) => sent.push(data),
      createMockSessionManager([
        {
          id: "kimi-1",
          kind: "agent",
          mode: "json",
          provider: "kimi",
          state: SessionState.IDLE,
          createdAt: 1,
          updatedAt: 1,
          cwd: tmpDir,
          pid: 1,
        },
      ]),
    );

    const controls = { models: [], canCompact: false };
    handlers.setSessionControls("kimi-1", controls);
    await handlers.pushFileTree("kimi-1", tmpDir);
    handlers.setProviderCommands("kimi-1", [
      { name: "/review", description: "Review project", source: "kimi" },
    ]);
    sent.length = 0;
    await handlers.reinitializeOnReconnect();

    const messages = sent.map((data) => JSON.parse(data));
    expect(messages).toContainEqual({
      type: "session_controls_push",
      sessionId: "kimi-1",
      controls,
    });
    expect(messages).toContainEqual({
      type: "command_list_push",
      sessionId: "kimi-1",
      commands: [{ name: "/review", description: "Review project", source: "kimi" }],
    });
    expect(messages.some((message) => message.type === "file_tree_push")).toBe(true);
    handlers.cleanup("kimi-1");
    await rm(tmpDir, { recursive: true, force: true });
  });
});
