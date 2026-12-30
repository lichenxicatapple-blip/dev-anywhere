import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { readSessionMessagesPage, readSessionMessages } from "#src/serve/session-history.js";
import { normalizeHistoryTitle } from "#src/serve/history/title.js";
import { scanSessionHistory } from "#src/serve/history/catalog.js";
import { isolateCursorHistoryEnv } from "../helpers/cursor-history-env.js";

function encodeProtoBytes(field: number, data: Uint8Array): Buffer {
  const lengthBytes: number[] = [];
  let remaining = data.length;
  while (remaining > 0x7f) {
    lengthBytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  lengthBytes.push(remaining);
  return Buffer.concat([
    Buffer.from([(field << 3) | 2]),
    Buffer.from(lengthBytes),
    Buffer.from(data),
  ]);
}

function writeCursorAcpSession(
  testDir: string,
  sessionId: string,
  options: { cwd: string; title?: string; messages: unknown[]; inlineMessages?: unknown[] },
): void {
  const directory = join(testDir, ".cursor", "acp-sessions", sessionId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "meta.json"),
    JSON.stringify({
      schemaVersion: 1,
      cwd: options.cwd,
      ...(options.title ? { title: options.title } : {}),
    }),
  );

  const blobs = new Map<string, Buffer>();
  const hashes: Buffer[] = [];
  for (const message of options.messages) {
    const data = Buffer.from(JSON.stringify(message));
    const id = createHash("sha256").update(data).digest("hex");
    blobs.set(id, data);
    hashes.push(Buffer.from(id, "hex"));
  }
  const root = Buffer.concat([
    ...hashes.map((hash) => encodeProtoBytes(1, hash)),
    ...(options.inlineMessages ?? []).map((message) =>
      encodeProtoBytes(4, Buffer.from(JSON.stringify(message))),
    ),
  ]);
  const rootId = createHash("sha256").update(root).digest("hex");
  blobs.set(rootId, root);

  const db = new DatabaseSync(join(directory, "store.db"));
  db.exec(
    "CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);",
  );
  const insert = db.prepare("INSERT INTO blobs (id, data) VALUES (?, ?)");
  for (const [id, data] of blobs) insert.run(id, data);
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(
    "0",
    Buffer.from(
      JSON.stringify({
        agentId: sessionId,
        latestRootBlobId: rootId,
        name: options.title ?? sessionId,
        createdAt: 1,
      }),
    ).toString("hex"),
  );
  db.close();
}

// 用临时目录模拟 ~/.claude/projects/ 结构进行测试
// 实际结构: ~/.claude/projects/<encoded-path>/<session-id>.jsonl

describe("scanSessionHistory", () => {
  let testDir: string;
  let originalHome: string | undefined;
  let originalKimiCodeHome: string | undefined;
  let restoreCursorHistoryEnv: () => void;

  beforeEach(() => {
    testDir = join(tmpdir(), `session-history-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
    originalHome = process.env.HOME;
    originalKimiCodeHome = process.env.KIMI_CODE_HOME;
    process.env.HOME = testDir;
    delete process.env.KIMI_CODE_HOME;
    restoreCursorHistoryEnv = isolateCursorHistoryEnv();
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalKimiCodeHome === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = originalKimiCodeHome;
    restoreCursorHistoryEnv();
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      // 清理阶段安全忽略
    }
  });

  function writeSession(
    encodedProject: string,
    sessionId: string,
    lines: string[],
    cwd: string | null = "/test/myproject",
  ): string {
    const projectDir = join(testDir, ".claude", "projects", encodedProject);
    mkdirSync(projectDir, { recursive: true });
    const filePath = join(projectDir, `${sessionId}.jsonl`);
    // Record a real cwd without guessing it from the encoded storage directory. Earlier
    // native cwd records in a fixture remain authoritative; null explicitly omits cwd.
    const records =
      cwd === null ? lines : [...lines, JSON.stringify({ type: "progress", sessionId, cwd })];
    writeFileSync(filePath, records.join("\n") + "\n");
    return filePath;
  }

  function writeCodexSession(sessionId: string, lines: string[]): void {
    const sessionDir = join(testDir, ".codex", "sessions", "2026", "05", "06");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, `rollout-2026-05-06T12-00-00-${sessionId}.jsonl`),
      lines.join("\n") + "\n",
    );
  }

  function writeKimiSession(
    sessionId: string,
    state: { cwd: string; title?: string; lastPrompt?: string; updatedAt?: number },
  ): void {
    const kimiHome = process.env.KIMI_CODE_HOME ?? join(testDir, ".kimi-code");
    const sessionDir = join(kimiHome, "sessions", "wd-test", sessionId);
    mkdirSync(join(sessionDir, "agents", "main"), { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({ id: sessionId, createdAt: 1, ...state }),
    );
    writeFileSync(
      join(sessionDir, "agents", "main", "wire.jsonl"),
      `${JSON.stringify({
        type: "turn.prompt",
        agentId: "main",
        origin: { kind: "user" },
        input: [
          { type: "text", text: state.lastPrompt ?? state.title ?? "Continue this conversation" },
        ],
        time: state.updatedAt ?? 2,
      })}\n`,
    );
  }

  function countOpenFileDescriptors(): number | null {
    try {
      if (existsSync("/proc/self/fd")) return readdirSync("/proc/self/fd").length;
      return Number(
        execFileSync("sh", ["-lc", `lsof -p ${process.pid} | wc -l`], {
          encoding: "utf-8",
        }).trim(),
      );
    } catch {
      return null;
    }
  }

  it("returns empty array when ~/.claude/projects/ does not exist", async () => {
    const result = await scanSessionHistory();
    expect(result).toEqual([]);
  });

  it("lists Cursor ACP sessions from ~/.cursor/acp-sessions", async () => {
    writeCursorAcpSession(testDir, "cursor-history-1", {
      cwd: "/Users/dev/project",
      title: "Bank Recon Analysis",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    });
    writeCursorAcpSession(testDir, "cursor-empty-meta", {
      cwd: "/Users/dev/other",
      messages: [],
    });
    writeCursorAcpSession(testDir, "cursor-envelopes-only", {
      cwd: "/Users/dev/other",
      title: "Only envelopes",
      messages: [
        { role: "system", content: "You are Cursor" },
        { role: "user", content: "<user_info>\nOS Version: darwin\n</user_info>" },
        {
          role: "user",
          content:
            "<conversation_summary>\nThis session is being continued from a previous conversation that ran out of context.\n</conversation_summary>",
        },
      ],
    });
    mkdirSync(join(testDir, ".cursor", "acp-sessions", "cursor-no-store"), { recursive: true });
    writeFileSync(
      join(testDir, ".cursor", "acp-sessions", "cursor-no-store", "meta.json"),
      JSON.stringify({ schemaVersion: 1, cwd: "/Users/dev/project", title: "No store" }),
    );

    const result = await scanSessionHistory();
    expect(result.filter((row) => row.provider === "cursor")).toEqual([
      expect.objectContaining({
        id: "cursor-history-1",
        provider: "cursor",
        projectDir: "/Users/dev/project",
        title: "Bank Recon Analysis",
      }),
    ]);
  });

  it("returns empty array when projects dir exists but has no sessions", async () => {
    const projectsDir = join(testDir, ".claude", "projects", "-test-project");
    mkdirSync(projectsDir, { recursive: true });

    const result = await scanSessionHistory();
    expect(result).toEqual([]);
  });

  it("extracts session ID and title from JSONL user messages", async () => {
    writeSession("-test-myproject", "abc123", [
      JSON.stringify({ type: "file-history-snapshot" }),
      JSON.stringify({ type: "user", message: { role: "user", content: "Fix login bug" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "OK" } }),
    ]);
    writeSession("-test-myproject", "def456", [
      JSON.stringify({ type: "user", message: "Add new feature" }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(2);

    const ids = result.map((r) => r.id);
    expect(ids).toContain("abc123");
    expect(ids).toContain("def456");

    const fixBug = result.find((r) => r.id === "abc123")!;
    expect(fixBug.title).toBe("Fix login bug");
    expect(fixBug.updatedAt).toBeGreaterThan(0);
    expect(fixBug.provider).toBe("claude");

    const addFeature = result.find((r) => r.id === "def456")!;
    expect(addFeature.title).toBe("Add new feature");
  });

  it("merges Dev Anywhere restore metadata into native Claude history", async () => {
    writeSession("-test-myproject", "claude-json-1", [
      JSON.stringify({ type: "user", message: { role: "user", content: "Continue chat mode" } }),
    ]);
    const metadataPath = join(testDir, ".dev-anywhere", "state", "history-metadata.json");
    mkdirSync(join(testDir, ".dev-anywhere", "state"), { recursive: true });
    writeFileSync(
      metadataPath,
      JSON.stringify([
        {
          nativeSessionId: "claude-json-1",
          devAnywhereSessionId: "dev-json-1",
          provider: "claude",
          mode: "json",
          cwd: "/test/myproject",
          updatedAt: 123,
        },
      ]),
    );

    const result = await scanSessionHistory({ metadataPath });

    expect(result.find((session) => session.id === "claude-json-1")).toMatchObject({
      id: "claude-json-1",
      provider: "claude",
      preferredMode: "json",
    });
  });

  it("applies an explicit rename only to the matching native session identity", async () => {
    writeSession("-test-myproject", "claude-json-old", [
      JSON.stringify({ type: "user", message: { role: "user", content: "Same title" } }),
    ]);
    writeSession("-test-myproject", "claude-unknown-new", [
      JSON.stringify({ type: "user", message: { role: "user", content: "Same title" } }),
    ]);
    const metadataPath = join(testDir, ".dev-anywhere", "state", "history-metadata.json");
    mkdirSync(join(testDir, ".dev-anywhere", "state"), { recursive: true });
    writeFileSync(
      metadataPath,
      JSON.stringify([
        {
          nativeSessionId: "claude-json-old",
          devAnywhereSessionId: "dev-json-old",
          provider: "claude",
          mode: "json",
          cwd: "/test/myproject",
          title: "Renamed JSON chat",
          nameLocked: true,
          updatedAt: 123,
        },
      ]),
    );

    const result = await scanSessionHistory({ metadataPath });

    expect(result).toHaveLength(2);
    expect(result.find((session) => session.id === "claude-json-old")).toMatchObject({
      id: "claude-json-old",
      title: "Renamed JSON chat",
      projectDir: "/test/myproject",
      preferredMode: "json",
    });
    const unknownSession = result.find((session) => session.id === "claude-unknown-new");
    expect(unknownSession).toMatchObject({
      id: "claude-unknown-new",
      title: "Same title",
    });
    expect(unknownSession).not.toHaveProperty("preferredMode");
  });

  it("falls back to unnamed title when no user text found", async () => {
    writeSession("-test-proj", "notitle99", [
      JSON.stringify({ type: "file-history-snapshot" }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Hi" } }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("notitle99");
    expect(result[0].title).toBe("未命名会话");
  });

  it("skips non-jsonl files", async () => {
    writeSession("-test-proj", "valid", [JSON.stringify({ type: "user", message: "Hello" })]);
    const projectDir = join(testDir, ".claude", "projects", "-test-proj");
    writeFileSync(join(projectDir, "notes.txt"), "not a session");
    writeFileSync(join(projectDir, "readme.md"), "# readme");

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("Hello");
  });

  it("excludes malformed and empty JSONL without hiding a valid conversation", async () => {
    writeSession("-test-proj", "good", [JSON.stringify({ type: "user", message: "Good session" })]);
    const projectDir = join(testDir, ".claude", "projects", "-test-proj");
    writeFileSync(join(projectDir, "bad.jsonl"), "{ not valid json }}}\n");
    writeFileSync(join(projectDir, "empty.jsonl"), "");

    const result = await scanSessionHistory();
    expect(result).toEqual([expect.objectContaining({ id: "good", title: "Good session" })]);
  });

  it("sorts results by updatedAt descending", async () => {
    const older = writeSession("-test-proj", "older", [
      JSON.stringify({ type: "user", message: "Older" }),
    ]);
    const newer = writeSession("-test-proj", "newer", [
      JSON.stringify({ type: "user", message: "Newer" }),
    ]);
    utimesSync(older, new Date(1_000), new Date(1_000));
    utimesSync(newer, new Date(2_000), new Date(2_000));

    const result = await scanSessionHistory();
    expect(result).toHaveLength(2);
    expect(result[0].id).toBe("newer");
    expect(result[1].id).toBe("older");
  });

  it("extracts title from array-format user messages", async () => {
    writeSession("-test-proj", "arr", [
      JSON.stringify({ type: "user", message: [{ type: "text", text: "Array format message" }] }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("Array format message");
  });

  it("extracts slash command from XML tags, skips pure XML noise and /clear", async () => {
    writeSession("-test-proj", "skip", [
      JSON.stringify({ type: "user", message: "<some-xml>noise</some-xml>" }),
      JSON.stringify({
        type: "user",
        message: "<command-name>/clear</command-name><command-args></command-args>",
      }),
      JSON.stringify({
        type: "user",
        message: "<command-name>/gsd-progress</command-name><command-args>2</command-args>",
      }),
      JSON.stringify({ type: "user", message: { role: "user", content: "Real question" } }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("/gsd-progress 2");
  });

  it("filters environment context before using the next real Claude user prompt", async () => {
    writeSession("-test-go", "env1", [
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content:
            "<environment_context><cwd>/home/dev/projects/sample-app</cwd><shell>zsh</shell></environment_context>",
        },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "帮我看下这个项目怎么启动" },
      }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("帮我看下这个项目怎么启动");
  });

  it("reads cwd from JSONL instead of decoding directory name", async () => {
    // 模拟 Claude Code 的编码：下划线和路径分隔符都变成连字符
    writeSession("-home-dev-projects-analytics-demo-jobs", "sess1", [
      JSON.stringify({
        type: "progress",
        cwd: "/home/dev/projects/analytics-demo/jobs",
        sessionId: "sess1",
      }),
      JSON.stringify({ type: "user", message: { role: "user", content: "Check the DAG" } }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].projectDir).toBe("/home/dev/projects/analytics-demo/jobs");
    expect(result[0].title).toBe("Check the DAG");
  });

  it("does not invent a cwd from an encoded directory when native cwd is missing", async () => {
    writeSession(
      "-home-dev-projects-analytics-demo-jobs",
      "missing-cwd",
      [JSON.stringify({ type: "user", message: "Check the DAG" })],
      null,
    );

    expect(await scanSessionHistory()).toEqual([]);
  });

  it("filters restorable history entries whose cwd is under temporary directories", async () => {
    const privateTmpDir = tmpdir().startsWith("/private/") ? tmpdir() : join("/private", tmpdir());

    writeSession("-Users-dev-project", "visible", [
      JSON.stringify({ type: "progress", cwd: "/Users/dev/project", sessionId: "visible" }),
      JSON.stringify({ type: "user", message: "Keep real project" }),
    ]);
    writeSession("-tmp-dev-anywhere", "system-tmp", [
      JSON.stringify({
        type: "progress",
        cwd: join(tmpdir(), "dev-anywhere-history-filter"),
        sessionId: "system-tmp",
      }),
      JSON.stringify({ type: "user", message: "Hide system temp project" }),
    ]);
    writeSession("-tmp-dev-anywhere-2", "slash-tmp", [
      JSON.stringify({
        type: "progress",
        cwd: "/tmp/dev-anywhere-history-filter",
        sessionId: "slash-tmp",
      }),
      JSON.stringify({ type: "user", message: "Hide slash temp project" }),
    ]);
    writeSession("-private-var-folders-dev-anywhere", "private-var-tmp", [
      JSON.stringify({
        type: "progress",
        cwd: join(privateTmpDir, "dev-anywhere-history-filter"),
        sessionId: "private-var-tmp",
      }),
      JSON.stringify({ type: "user", message: "Hide macOS private var temp project" }),
    ]);

    const result = await scanSessionHistory();

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: "visible",
      projectDir: "/Users/dev/project",
      title: "Keep real project",
    });
  });

  it("skips isMeta user messages for title extraction", async () => {
    writeSession("-test-proj", "meta1", [
      JSON.stringify({
        type: "user",
        isMeta: true,
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "Base directory for this skill: /home/dev/.claude/skills/gsd",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "What is this project about?" },
      }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("What is this project about?");
  });

  it("keeps different native IDs with the same title and project directory, newest first", async () => {
    const older = writeSession("-test-proj", "old1", [
      JSON.stringify({ type: "progress", cwd: "/test/proj", sessionId: "old1" }),
      JSON.stringify({ type: "user", message: "Same question" }),
    ]);
    const newer = writeSession("-test-proj", "new1", [
      JSON.stringify({ type: "progress", cwd: "/test/proj", sessionId: "new1" }),
      JSON.stringify({ type: "user", message: "Same question" }),
    ]);
    utimesSync(older, new Date(1_000), new Date(1_000));
    utimesSync(newer, new Date(2_000), new Date(2_000));

    const result = await scanSessionHistory();
    expect(result.map((session) => ({ id: session.id, title: session.title }))).toEqual([
      { id: "new1", title: "Same question" },
      { id: "old1", title: "Same question" },
    ]);
  });

  it("excludes metadata-only sessions instead of inventing unnamed conversations", async () => {
    writeSession("-test-proj", "metadata-only", [
      JSON.stringify({
        type: "user",
        isMeta: true,
        message: { role: "user", content: "<command-name>/clear</command-name>" },
      }),
      JSON.stringify({
        type: "user",
        isMeta: true,
        message: {
          role: "user",
          content: [{ type: "text", text: "Base directory for this skill" }],
        },
      }),
    ]);
    writeSession("-test-proj", "snapshot-only", [
      JSON.stringify({ type: "file-history-snapshot" }),
    ]);

    expect(await scanSessionHistory()).toEqual([]);
  });

  it("keeps real conversations without a usable title as separate unnamed sessions", async () => {
    writeSession("-test-proj", "assistant-only", [
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Done" } }),
    ]);
    writeSession("-test-proj", "single-character", [
      JSON.stringify({ type: "user", message: { role: "user", content: "好" } }),
    ]);
    writeSession("-test-proj", "image-only", [
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "image", source: { type: "url", url: "https://example.test/demo.png" } },
          ],
        },
      }),
    ]);

    const result = await scanSessionHistory();
    expect(result.map((session) => session.id).sort()).toEqual([
      "assistant-only",
      "image-only",
      "single-character",
    ]);
    expect(result.every((session) => session.title === "未命名会话")).toBe(true);
  });

  it("includes Codex sessions from ~/.codex/sessions", async () => {
    writeCodexSession("019dfc36-cd43-71d1-bf52-ce65cd40b61d", [
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: "019dfc36-cd43-71d1-bf52-ce65cd40b61d",
          cwd: "/home/dev/projects/dev-anywhere",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Use shell to run pwd, then answer DONE." }],
        },
      }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: "019dfc36-cd43-71d1-bf52-ce65cd40b61d",
      provider: "codex",
      projectDir: "/home/dev/projects/dev-anywhere",
      title: "Use shell to run pwd, then answer DONE.",
    });
  });

  it("does not leak file descriptors when Codex history scan stops after metadata and title", async () => {
    for (let i = 0; i < 20; i += 1) {
      writeCodexSession(`codex-fd-${i}`, [
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: `codex-fd-${i}`,
            cwd: `/home/dev/projects/fd-${i}`,
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `fd title ${i}` }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "unused trailing history" }],
          },
        }),
      ]);
    }

    const before = countOpenFileDescriptors();
    for (let i = 0; i < 40; i += 1) {
      await scanSessionHistory();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const after = countOpenFileDescriptors();

    if (before === null || after === null) return;
    expect(after - before).toBeLessThanOrEqual(2);
  });

  it("filters Codex environment context before using the next real user prompt", async () => {
    writeCodexSession("codex-env", [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex-env", cwd: "/home/dev/projects/sample-app" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "<environment_context><cwd>/home/dev/projects/sample-app</cwd></environment_context>",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "解释一下这里的测试结构" }],
        },
      }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("解释一下这里的测试结构");
  });

  it("filters Codex internal history summaries before using the next real user prompt", async () => {
    writeCodexSession("codex-summary", [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex-summary", cwd: "/home/dev/projects/sample-notes" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "The following is the Codex agent history so far...",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "第一个真实问题" }],
        },
      }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("第一个真实问题");
  });

  it("filters Codex AGENTS.md + environment_context blocks in one message, uses next real prompt", async () => {
    // 真实 rollout 里 Codex 把 AGENTS.md 指令和 environment_context 塞进同一条 user 消息的
    // 两个 input_text 块; 拼接后以 `#` 开头会绕过只认 `<` 的过滤, 必须逐块剔除。
    writeCodexSession("codex-agents", [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex-agents", cwd: "/home/dev/projects/sample-app" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "# AGENTS.md instructions for /home/dev/projects/sample-app\n\n<INSTRUCTIONS>\n# Repository Guidelines\n</INSTRUCTIONS>",
            },
            {
              type: "input_text",
              text: "<environment_context><cwd>/home/dev/projects/sample-app</cwd></environment_context>",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "这是用户的真实提问" }],
        },
      }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("这是用户的真实提问");
  });

  it("keeps distinct Codex sessions in the same project separate after AGENTS.md injection", async () => {
    const agentsBlock = {
      type: "input_text",
      text: "# AGENTS.md instructions for /home/dev/projects/sample-app\n\n<INSTRUCTIONS>\n</INSTRUCTIONS>",
    };
    writeCodexSession("codex-multi-1", [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex-multi-1", cwd: "/home/dev/projects/sample-app" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [agentsBlock] },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "第一个会话的问题" }],
        },
      }),
    ]);
    writeCodexSession("codex-multi-2", [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex-multi-2", cwd: "/home/dev/projects/sample-app" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [agentsBlock] },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "第二个会话的问题" }],
        },
      }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.title).sort()).toEqual(["第一个会话的问题", "第二个会话的问题"]);
  });

  it("keeps Claude and Codex entries with the same title and cwd separate", async () => {
    writeSession("-same-proj", "claude1", [
      JSON.stringify({ type: "progress", cwd: "/same/proj", sessionId: "claude1" }),
      JSON.stringify({ type: "user", message: "Same title" }),
    ]);
    writeCodexSession("codex1", [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex1", cwd: "/same/proj" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Same title" }],
        },
      }),
    ]);

    const result = await scanSessionHistory();
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.provider).sort()).toEqual(["claude", "codex"]);
  });

  it("lists Kimi sessions from the native session store", async () => {
    writeKimiSession("session_kimi_1", {
      cwd: "/workspace/kimi",
      title: "修复 Kimi ACP 接入",
      updatedAt: 1_788_200_000_000,
    });

    const result = await scanSessionHistory();

    expect(result).toEqual([
      {
        id: "session_kimi_1",
        title: "修复 Kimi ACP 接入",
        projectDir: "/workspace/kimi",
        updatedAt: 1_788_200_000_000,
        provider: "kimi",
      },
    ]);
  });

  it("keeps distinct Kimi session ids with the same title and cwd", async () => {
    writeKimiSession("session_kimi_same_title_1", {
      cwd: "/workspace/kimi",
      title: "重复的问题",
      updatedAt: 1_788_200_000_000,
    });
    writeKimiSession("session_kimi_same_title_2", {
      cwd: "/workspace/kimi",
      title: "重复的问题",
      updatedAt: 1_788_200_000_001,
    });

    const result = await scanSessionHistory();

    expect(result.map((entry) => entry.id)).toEqual([
      "session_kimi_same_title_2",
      "session_kimi_same_title_1",
    ]);
  });

  it("honors KIMI_CODE_HOME when listing Kimi sessions", async () => {
    process.env.KIMI_CODE_HOME = join(testDir, "custom-kimi-home");
    writeKimiSession("session_kimi_custom", {
      cwd: "/workspace/custom",
      title: "自定义数据目录",
      updatedAt: 123,
    });

    const result = await scanSessionHistory();

    expect(result).toEqual([
      expect.objectContaining({
        id: "session_kimi_custom",
        provider: "kimi",
        projectDir: "/workspace/custom",
      }),
    ]);
  });
});

describe("normalizeHistoryTitle", () => {
  it("normalizes whitespace and truncates long titles", () => {
    expect(normalizeHistoryTitle("  第一行\n第二行\t第三行  ")).toBe("第一行 第二行 第三行");
    expect(normalizeHistoryTitle("一".repeat(41))).toBe(`${"一".repeat(40)}...`);
  });

  it("filters internal XML-ish context and maintenance slash commands", () => {
    expect(normalizeHistoryTitle("<environment_context>noise</environment_context>")).toBeNull();
    expect(normalizeHistoryTitle("<developer_context>noise</developer_context>")).toBeNull();
    expect(normalizeHistoryTitle("The following is the Codex agent history so far...")).toBeNull();
    expect(
      normalizeHistoryTitle(
        "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request and Intent:\n   Internal summary",
      ),
    ).toBeNull();
    expect(normalizeHistoryTitle("/compact")).toBeNull();
    expect(normalizeHistoryTitle("/gsd-progress 2")).toBe("/gsd-progress 2");
  });
});

describe("readSessionMessages", () => {
  let testDir: string;
  let originalHome: string | undefined;
  let originalKimiCodeHome: string | undefined;
  let restoreCursorHistoryEnv: () => void;

  beforeEach(() => {
    testDir = join(tmpdir(), `session-messages-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
    originalHome = process.env.HOME;
    originalKimiCodeHome = process.env.KIMI_CODE_HOME;
    process.env.HOME = testDir;
    delete process.env.KIMI_CODE_HOME;
    restoreCursorHistoryEnv = isolateCursorHistoryEnv();
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalKimiCodeHome === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = originalKimiCodeHome;
    restoreCursorHistoryEnv();
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      // 清理阶段安全忽略
    }
  });

  function writeCodexConversation(sessionId: string, lines: string[]): void {
    const sessionDir = join(testDir, ".codex", "sessions", "2026", "05", "26");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, `rollout-2026-05-26T12-00-00-${sessionId}.jsonl`),
      lines.join("\n") + "\n",
    );
  }

  function writeKimiConversation(sessionId: string, lines: string[]): void {
    const kimiHome = process.env.KIMI_CODE_HOME ?? join(testDir, ".kimi-code");
    const sessionDir = join(kimiHome, "sessions", "wd-test", sessionId);
    mkdirSync(join(sessionDir, "agents", "main"), { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({ id: sessionId, cwd: "/workspace/kimi", createdAt: 1, updatedAt: 2 }),
    );
    writeFileSync(join(sessionDir, "agents", "main", "wire.jsonl"), `${lines.join("\n")}\n`);
  }

  it("distinguishes Kimi denials, ordinary failures and unfinished calls in an ended turn", async () => {
    writeKimiConversation("session_kimi_failures", [
      ...["user denied permission", "EACCES: permission denied", null]
        .flatMap((error, index) => {
          const toolCallId = `call-${index}`;
          return [
            { type: "tool.call", toolCallId, name: "Bash", args: { command: "pwd" } },
            ...(error ? [{ type: "tool.result", toolCallId, result: { error } }] : []),
          ];
        })
        .map((event) => JSON.stringify({ type: "context.append_loop_event", event })),
      JSON.stringify({ type: "turn.completed" }),
    ]);
    const { messages } = await readSessionMessagesPage(
      "session_kimi_failures",
      { limit: 10 },
      "kimi",
    );
    expect(messages).toMatchObject([
      { status: "error", denied: true },
      { status: "error", output: "EACCES: permission denied" },
      { status: "done" },
    ]);
    expect(messages[1]).not.toHaveProperty("denied");
  });

  it("restores each Kimi ACP prompt once alongside assistant chunks and tool calls", async () => {
    writeKimiConversation("session_kimi_history", [
      JSON.stringify({
        type: "prompt.accepted",
        promptId: "prompt_kimi_1",
        content: [{ type: "text", text: "检查测试" }],
        time: 100,
      }),
      JSON.stringify({
        type: "turn.prompt",
        agentId: "main",
        input: [{ type: "text", text: "检查测试" }],
        origin: { kind: "user" },
        time: 101,
      }),
      JSON.stringify({
        type: "context.append_message",
        agentId: "main",
        message: {
          role: "user",
          content: [{ type: "text", text: "检查测试" }],
          origin: { kind: "user" },
        },
        time: 102,
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        event: {
          type: "content.part",
          part: { type: "think", think: "internal" },
        },
        time: 110,
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        event: {
          type: "tool.call",
          toolCallId: "tool_kimi_1",
          name: "Bash",
          args: { command: "pnpm test" },
        },
        time: 120,
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        event: {
          type: "tool.result",
          toolCallId: "tool_kimi_1",
          result: { output: "passed" },
        },
        time: 130,
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        event: {
          type: "content.part",
          part: { type: "text", text: "测试通过。" },
        },
        time: 140,
      }),
    ]);

    const page = await readSessionMessagesPage("session_kimi_history", { limit: 10 }, "kimi");

    expect(page.messages).toMatchObject([
      { role: "user", text: "检查测试", timestamp: 101 },
      {
        role: "activity",
        toolId: "tool_kimi_1",
        toolName: "Bash",
        parameters: { command: "pnpm test" },
        status: "done",
      },
      { role: "assistant", text: "测试通过。", timestamp: 140 },
    ]);
    expect(page.messages.filter((message) => message.role === "user")).toHaveLength(1);
  });

  it("restores a standalone Cursor /compact as a system notice only", async () => {
    writeCursorAcpSession(testDir, "c-compact", {
      cwd: "/tmp/project",
      title: "compact",
      messages: [
        { role: "user", content: "<user_query>/compact</user_query>" },
        { role: "assistant", content: "/compact" },
        { role: "user", content: "/compact other" },
      ],
    });
    const page = await readSessionMessagesPage("c-compact", {}, "cursor");
    expect(page.messages).toMatchObject([
      { role: "system", text: "上下文已压缩" },
      { role: "assistant", text: "/compact" },
      { role: "user", text: "/compact other" },
    ]);
  });
  it("reads Cursor typed error text without classifying policy errors as user decisions", async () => {
    writeCursorAcpSession(testDir, "cursor-tool-errors", {
      cwd: "/Users/dev/project",
      messages: [
        {
          role: "assistant",
          content: ["one", "two", "three"].map((toolCallId) => ({
            type: "tool-call",
            toolCallId,
            toolName: "Read",
            args: { path: "a" },
          })),
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "one",
              result: { type: "error-text", value: "Denied by remote user" },
            },
            {
              type: "tool-result",
              toolCallId: "two",
              isError: true,
              result: "HTTP 403 Bearer private-token",
            },
            { type: "tool-result", toolCallId: "three", result: "Denied by remote user" },
          ],
        },
      ],
    });
    const { messages } = await readSessionMessagesPage(
      "cursor-tool-errors",
      { limit: 10 },
      "cursor",
    );
    expect(messages).toMatchObject([
      { status: "error", denied: true },
      { status: "error", output: "HTTP 403 Bearer [redacted]" },
      { status: "done" },
    ]);
    expect(messages[1]).not.toHaveProperty("denied");
  });

  it("reads Cursor ACP transcripts from store.db conversation blobs", async () => {
    writeCursorAcpSession(testDir, "cursor-acp-history", {
      cwd: "/Users/dev/project",
      title: "Kimi Always Yes",
      messages: [
        { role: "system", content: "You are Cursor" },
        { role: "user", content: "<user_info>\nOS Version: darwin\n</user_info>" },
        {
          role: "user",
          content:
            "<conversation_summary>\nThis session is being continued from a previous conversation that ran out of context.\n</conversation_summary>",
        },
        {
          role: "user",
          content:
            "<user_info>\nOS Version: darwin\n</user_info>\n<user_query>\nignore this envelope\n</user_query>",
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "<timestamp>Friday, Sep 18, 2026, 8:15 PM (UTC+8)</timestamp>\n<user_query>\n看看 Always yes\n</user_query>",
            },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "hidden" },
            { type: "text", text: "先查仓库。" },
            {
              type: "tool-call",
              toolCallId: "call-read-1",
              toolName: "Read",
              args: { path: "/tmp/a.ts" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-read-1",
              toolName: "Read",
              result: "ok",
            },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "接上了。" }],
        },
      ],
    });

    const page = await readSessionMessagesPage("cursor-acp-history", { limit: 10 }, "cursor");
    expect(page.messages).toMatchObject([
      { role: "user", text: "ignore this envelope" },
      { role: "user", text: "看看 Always yes" },
      { role: "assistant", text: "先查仓库。" },
      {
        role: "activity",
        toolId: "call-read-1",
        toolName: "Read",
        parameters: { path: "/tmp/a.ts" },
        status: "done",
      },
      { role: "assistant", text: "接上了。" },
    ]);
    expect(page.hasMore).toBe(false);

    const latest = await readSessionMessagesPage("cursor-acp-history", { limit: 2 }, "cursor");
    expect(latest.messages).toMatchObject([
      { role: "activity", toolName: "Read" },
      { role: "assistant", text: "接上了。" },
    ]);
    expect(latest.hasMore).toBe(true);
    const older = await readSessionMessagesPage(
      "cursor-acp-history",
      { limit: 2, before: latest.nextBefore },
      "cursor",
    );
    expect(older.messages.map((message) => message.text)).toEqual([
      "看看 Always yes",
      "先查仓库。",
    ]);
    expect(older.hasMore).toBe(true);
  });

  it("does not invent Cursor history when the native store is missing", async () => {
    await expect(
      readSessionMessagesPage("missing-cursor", { limit: 10 }, "cursor"),
    ).resolves.toEqual({
      messages: [],
      hasMore: false,
    });
    await expect(readSessionMessages("missing-cursor", "cursor")).resolves.toEqual([]);
  });

  it("does not invent Cursor history when store.db is unreadable", async () => {
    mkdirSync(join(testDir, ".cursor", "acp-sessions", "cursor-corrupt"), { recursive: true });
    writeFileSync(
      join(testDir, ".cursor", "acp-sessions", "cursor-corrupt", "meta.json"),
      JSON.stringify({ schemaVersion: 1, cwd: "/Users/dev/project", title: "Broken" }),
    );
    writeFileSync(
      join(testDir, ".cursor", "acp-sessions", "cursor-corrupt", "store.db"),
      "not-sqlite",
    );
    await expect(
      readSessionMessagesPage("cursor-corrupt", { limit: 10 }, "cursor"),
    ).resolves.toEqual({
      messages: [],
      hasMore: false,
    });
    await expect(scanSessionHistory()).resolves.toEqual([]);
  });

  it("appends an in-progress Cursor assistant blob that is not yet hashed into field 1", async () => {
    writeCursorAcpSession(testDir, "cursor-inline-root", {
      cwd: "/Users/dev/project",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "<user_query>\n继续\n</user_query>" }],
        },
        {
          id: "msg-hashed",
          role: "assistant",
          content: [{ type: "text", text: "已经落盘。" }],
        },
      ],
      inlineMessages: [
        {
          id: "msg-hashed",
          role: "assistant",
          content: [{ type: "text", text: "已经落盘。" }],
        },
        {
          id: "msg-live",
          role: "assistant",
          content: [{ type: "text", text: "还在写。" }],
        },
      ],
    });

    const page = await readSessionMessagesPage("cursor-inline-root", { limit: 10 }, "cursor");
    expect(page.messages.map((message) => message.text)).toEqual([
      "继续",
      "已经落盘。",
      "还在写。",
    ]);
  });

  it("restores terminal Kimi prompts from turn.prompt records", async () => {
    writeKimiConversation("session_kimi_terminal_history", [
      JSON.stringify({
        type: "turn.prompt",
        agentId: "main",
        input: [{ type: "text", text: "终端模式的问题" }],
        origin: { kind: "user" },
        time: 200,
      }),
      JSON.stringify({
        type: "context.append_message",
        agentId: "main",
        message: {
          role: "user",
          content: [{ type: "text", text: "终端模式的问题" }],
          origin: { kind: "user" },
        },
        time: 201,
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        event: {
          type: "content.part",
          part: { type: "text", text: "终端模式的回答" },
        },
        time: 210,
      }),
    ]);

    const page = await readSessionMessagesPage(
      "session_kimi_terminal_history",
      { limit: 10 },
      "kimi",
    );

    expect(page.messages).toMatchObject([
      { role: "user", text: "终端模式的问题", timestamp: 200 },
      { role: "assistant", text: "终端模式的回答", timestamp: 210 },
    ]);
  });

  it("honors KIMI_CODE_HOME when reading Kimi messages", async () => {
    process.env.KIMI_CODE_HOME = join(testDir, "custom-kimi-message-home");
    writeKimiConversation("session_kimi_custom_home", [
      JSON.stringify({
        type: "turn.prompt",
        input: [{ type: "text", text: "自定义目录中的问题" }],
        time: 250,
      }),
    ]);

    const page = await readSessionMessagesPage("session_kimi_custom_home", { limit: 10 }, "kimi");

    expect(page.messages).toMatchObject([
      { role: "user", text: "自定义目录中的问题", timestamp: 250 },
    ]);
  });

  it("rejects a Kimi wire.jsonl symlink outside the native session directory", async () => {
    const sessionId = "session_kimi_symlink";
    const sessionDir = join(testDir, ".kimi-code", "sessions", "wd-test", sessionId);
    const agentDir = join(sessionDir, "agents", "main");
    const outsideWire = join(testDir, "outside-wire.jsonl");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({ id: sessionId, cwd: "/workspace/kimi", updatedAt: 2 }),
    );
    writeFileSync(
      outsideWire,
      `${JSON.stringify({
        type: "turn.prompt",
        input: [{ type: "text", text: "不应读取" }],
        time: 300,
      })}\n`,
    );
    symlinkSync(outsideWire, join(agentDir, "wire.jsonl"));

    await expect(readSessionMessages(sessionId, "kimi")).resolves.toEqual([]);
    await expect(readSessionMessagesPage(sessionId, { limit: 10 }, "kimi")).resolves.toEqual({
      messages: [],
      hasMore: false,
    });
  });

  it("preserves markdown newlines when restoring conversation messages", async () => {
    const projectDir = join(testDir, ".claude", "projects", "-test-proj");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "session-md.jsonl"),
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "用表格展示下 rust 和 go 之间的区别!" },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "| 维度 | Rust | Go |\n|---|---|---|\n| 内存 | 所有权 | GC |",
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const messages = await readSessionMessages("session-md");
    expect(messages[1]).toMatchObject({
      role: "assistant",
      text: "| 维度 | Rust | Go |\n|---|---|---|\n| 内存 | 所有权 | GC |",
    });
  });

  it("restores Claude tool calls as durable activities with terminal status", async () => {
    const projectDir = join(testDir, ".claude", "projects", "-test-proj");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "session-tools.jsonl"),
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-08-10T00:00:01.000Z",
          message: { role: "user", content: "检查测试" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-08-10T00:00:02.000Z",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "我先运行测试。" },
              {
                type: "tool_use",
                id: "toolu-test",
                name: "Bash",
                input: { command: "pnpm test" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-08-10T00:00:03.000Z",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu-test",
                content: "passed",
                is_error: false,
              },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-08-10T00:00:04.000Z",
          message: { role: "assistant", content: "测试通过。" },
        }),
      ].join("\n") + "\n",
    );

    const messages = await readSessionMessages("session-tools", "claude");
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "activity",
      "assistant",
    ]);
    expect(messages[2]).toMatchObject({
      role: "activity",
      text: "运行命令：pnpm test",
      toolId: "toolu-test",
      toolName: "Bash",
      parameters: { command: "pnpm test" },
      status: "done",
    });

    const page = await readSessionMessagesPage("session-tools", { limit: 10 }, "claude");
    expect(page.messages).toEqual(
      messages.map((message, index) =>
        expect.objectContaining({
          role: message.role,
          text: message.text,
          ...(index === 2 ? { status: "done", toolId: "toolu-test" } : {}),
        }),
      ),
    );
    expect(new Set(page.messages.map((message) => message.cursor)).size).toBe(page.messages.length);
  });

  it("replays explicit rejections but never confuses default policy, OS, HTTP or successful output with human intent", async () => {
    const dir = join(testDir, ".claude", "projects", "-test-proj");
    mkdirSync(dir, { recursive: true });
    const errors = [
      "Denied by remote user",
      "The user doesn't want to proceed with this tool use. Stop.",
      "EACCES: permission denied",
      "HTTP 403 --token 'sensitive'",
      "Tool use denied by default policy.",
      "Tool use denied",
      "Denied by remote user",
    ];
    const use = (id: string) => ({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }] },
    });
    const records: unknown[] = errors.flatMap((text, index) => [
      use(String(index)),
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: String(index),
              is_error: index !== 6,
              content: [{ type: "text", text }],
            },
          ],
        },
      },
    ]);
    records.push(
      use("ended"),
      { type: "assistant", message: { content: [], stop_reason: "end_turn" } },
      use("still-running"),
    );
    writeFileSync(
      join(dir, "receipt-history.jsonl"),
      records.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    for (const history of [
      await readSessionMessages("receipt-history", "claude"),
      (await readSessionMessagesPage("receipt-history", { limit: 20 }, "claude")).messages,
    ]) {
      expect(history).toHaveLength(9);
      expect(history.slice(0, 2)).toMatchObject([
        { status: "error", denied: true },
        { status: "error", denied: true },
      ]);
      for (const [offset, row] of history.slice(2, 6).entries()) {
        expect(row).toMatchObject({
          status: "error",
          output: offset === 1 ? "HTTP 403 --token [redacted]" : errors[offset + 2],
        });
        expect(row).not.toHaveProperty("denied");
      }
      expect(history.slice(6)).toMatchObject([
        { status: "done" },
        { status: "done" },
        { status: "running" },
      ]);
      expect(history[6]).not.toHaveProperty("output");
    }
  });

  it("keeps unfinished and failed Claude tool history distinguishable", async () => {
    const projectDir = join(testDir, ".claude", "projects", "-test-proj");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "session-tool-status.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "failed-tool", name: "Read", input: { file_path: "a.ts" } },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "failed-tool", content: "no", is_error: true },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "running-tool", name: "Glob", input: { pattern: "**/*.ts" } },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const messages = await readSessionMessages("session-tool-status", "claude");
    expect(messages).toMatchObject([
      { role: "activity", toolId: "failed-tool", status: "error" },
      { role: "activity", toolId: "running-tool", status: "running" },
    ]);
  });

  it("keeps a compact history marker without restoring Claude slash-command noise", async () => {
    const projectDir = join(testDir, ".claude", "projects", "-test-proj");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "session-compact.jsonl"),
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "before compact" },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content:
              "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>",
          },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: "<local-command-stdout>Compacted </local-command-stdout>",
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: "after compact" },
        }),
      ].join("\n") + "\n",
    );

    const messages = await readSessionMessages("session-compact");
    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "before compact"],
      ["system", "上下文已压缩"],
      ["assistant", "after compact"],
    ]);

    const page = await readSessionMessagesPage("session-compact", { limit: 10 });
    expect(page.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "before compact"],
      ["system", "上下文已压缩"],
      ["assistant", "after compact"],
    ]);
  });

  it("skips Claude continuation summaries when restoring visible conversation history", async () => {
    const projectDir = join(testDir, ".claude", "projects", "-test-proj");
    mkdirSync(projectDir, { recursive: true });
    const continuationSummary =
      "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request and Intent:\n   A long internal summary with code fences.\n\n```python\nprint('hidden')\n```";
    writeFileSync(
      join(projectDir, "session-summary.jsonl"),
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "real prompt before summary" },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: continuationSummary },
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: "real answer after summary" },
        }),
      ].join("\n") + "\n",
    );

    const messages = await readSessionMessages("session-summary");
    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "real prompt before summary"],
      ["assistant", "real answer after summary"],
    ]);

    const page = await readSessionMessagesPage("session-summary", { limit: 10 });
    expect(page.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "real prompt before summary"],
      ["assistant", "real answer after summary"],
    ]);
  });

  it("reads Claude conversation history in reverse pages with stable cursors", async () => {
    const projectDir = join(testDir, ".claude", "projects", "-test-proj");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "session-paged.jsonl"),
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-05-09T00:00:01.000Z",
          message: { role: "user", content: "prompt 1" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-05-09T00:00:02.000Z",
          message: { role: "assistant", content: "answer 1" },
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-05-09T00:00:03.000Z",
          message: { role: "user", content: "prompt 2" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-05-09T00:00:04.000Z",
          message: { role: "assistant", content: "answer 2" },
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-05-09T00:00:05.000Z",
          message: { role: "user", content: "prompt 3" },
        }),
      ].join("\n") + "\n",
    );

    const latest = await readSessionMessagesPage("session-paged", { limit: 2 });
    expect(latest.messages.map((m) => m.text)).toEqual(["answer 2", "prompt 3"]);
    expect(latest.hasMore).toBe(true);
    expect(latest.nextBefore).toBe(latest.messages[0].cursor);

    const older = await readSessionMessagesPage("session-paged", {
      limit: 2,
      before: latest.nextBefore,
    });
    expect(older.messages.map((m) => m.text)).toEqual(["answer 1", "prompt 2"]);
    expect(older.hasMore).toBe(true);
    expect(older.nextBefore).toBe(older.messages[0].cursor);

    const oldest = await readSessionMessagesPage("session-paged", {
      limit: 2,
      before: older.nextBefore,
    });
    expect(oldest.messages.map((m) => m.text)).toEqual(["prompt 1"]);
    expect(oldest.hasMore).toBe(false);
    expect(oldest.nextBefore).toBeUndefined();
  });

  it("reads Codex app-server visible history from event messages", async () => {
    writeCodexConversation("codex-visible-history", [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex-visible-history", cwd: "/tmp/project" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "<permissions instructions>noise</permissions>" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T00:00:01.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "你好呀" },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T00:00:02.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "我先加载技能。" },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T00:00:03.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "你好。需要我帮你看代码吗？" },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "token_count" },
      }),
    ]);

    const page = await readSessionMessagesPage("codex-visible-history", { limit: 10 }, "codex");

    expect(page.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "你好呀"],
      ["assistant", "我先加载技能。"],
      ["assistant", "你好。需要我帮你看代码吗？"],
    ]);
    expect(page.messages[0].timestamp).toBe(Date.parse("2026-05-26T00:00:01.000Z"));
    expect(page.hasMore).toBe(false);
  });

  it("reads Codex response messages and joins text blocks without injected context", async () => {
    writeCodexConversation(
      "codex-response-history",
      [
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "internal instructions" }],
          },
        },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "<environment_context>cwd</environment_context>" },
            ],
          },
        },
        {
          timestamp: "2026-09-05T16:05:39.915Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "# AGENTS.md instructions for /redacted" },
              { type: "input_text", text: "<environment_context>cwd</environment_context>" },
              { type: "input_text", text: "  如何安装？  " },
              { type: "input_image", image_url: "data:image/png;base64,redacted" },
              { type: "input_text", text: "请给出步骤。" },
            ],
          },
        },
        {
          timestamp: "2026-09-05T16:07:23.714Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: [
              { type: "output_text", text: "安装 Node.js。" },
              { type: "output_text", text: "然后安装应用。" },
              { type: "reasoning_text", text: "not visible conversation" },
            ],
          },
        },
      ].map((record) => JSON.stringify(record)),
    );

    const messages = await readSessionMessages("codex-response-history", "codex");
    expect(messages).toEqual([
      {
        role: "user",
        text: "如何安装？\n请给出步骤。",
        timestamp: Date.parse("2026-09-05T16:05:39.915Z"),
      },
      {
        role: "assistant",
        text: "安装 Node.js。\n然后安装应用。",
        timestamp: Date.parse("2026-09-05T16:07:23.714Z"),
      },
    ]);
    const page = await readSessionMessagesPage("codex-response-history", { limit: 10 }, "codex");
    expect(page.messages.map(({ cursor: _cursor, ...message }) => message)).toEqual(messages);
  });

  it("preserves assistant examples that start with Codex context markers", async () => {
    const examples = [
      "# AGENTS.md instructions for /example\nUse the existing test runner.",
      "<environment_context>example cwd</environment_context>",
    ];
    writeCodexConversation(
      "codex-assistant-context-examples",
      [
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: examples[0] }],
          },
        },
        { type: "event_msg", payload: { type: "agent_message", message: examples[1] } },
      ].map((record) => JSON.stringify(record)),
    );

    const full = await readSessionMessages("codex-assistant-context-examples", "codex");
    expect(full).toEqual(examples.map((text) => ({ role: "assistant", text })));
    const page = await readSessionMessagesPage(
      "codex-assistant-context-examples",
      { limit: 10 },
      "codex",
    );
    expect(page.messages.map(({ cursor: _cursor, ...message }) => message)).toEqual(full);
  });

  it("reads standalone Codex completed user and agent message items", async () => {
    writeCodexConversation(
      "codex-completed-history",
      [
        { type: "UserMessage", content: [{ type: "text", text: "检查安装" }] },
        {
          type: "AgentMessage",
          phase: "commentary",
          content: [
            { type: "Text", text: "正在检查。" },
            { type: "Text", text: "稍后汇报。" },
          ],
        },
        { type: "Reasoning", content: [{ type: "Text", text: "not a chat message" }] },
        {
          type: "AgentMessage",
          phase: "final_answer",
          content: [{ type: "Text", text: "检查完成。" }],
        },
      ].map((item, index) =>
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn-completed",
            item: { ...item, id: `item-${index}` },
          },
        }),
      ),
    );

    const messages = await readSessionMessages("codex-completed-history", "codex");
    expect(messages.map(({ role, text }) => [role, text])).toEqual([
      ["user", "检查安装"],
      ["assistant", "正在检查。\n稍后汇报。"],
      ["assistant", "检查完成。"],
    ]);
    const page = await readSessionMessagesPage("codex-completed-history", { limit: 10 }, "codex");
    expect(page.messages.map(({ cursor: _cursor, ...message }) => message)).toEqual(messages);
  });

  it.each([1, 2])(
    "paginates Codex mirror records once with limit %i and preserves repeated turns",
    async (limit) => {
      // Minimal current rollout shape: user copies have distinct IDs and equal timestamps;
      // assistant copies share an ID but the response arrives a few milliseconds later.
      const lines: string[] = [];
      const expectedCursors: string[] = [];
      const expectedMessages = [];
      for (const turn of [1, 2]) {
        for (const role of ["user", "assistant"] as const) {
          const timestamp = turn * 1000 + (role === "assistant" ? 100 : 0);
          const text = role === "user" ? "继续" : "安装步骤如下。";
          const phase = role === "assistant" ? "final_answer" : undefined;
          const response = {
            type: "response_item",
            timestamp,
            payload: {
              type: "message",
              id: `msg-${turn}-${role}`,
              role,
              phase,
              content: [{ type: role === "user" ? "input_text" : "output_text", text }],
              internal_chat_message_metadata_passthrough: { turn_id: `turn-${turn}` },
              // Force a mirror pair across the reader's 64 KiB chunk boundary.
              ...(turn === 2 && role === "assistant" ? { padding: "x".repeat(64 * 1024) } : {}),
            },
          };
          const event = {
            type: "event_msg",
            timestamp: timestamp - (role === "assistant" ? 5 : 0),
            payload: {
              type: "item_completed",
              turn_id: `turn-${turn}`,
              item: {
                type: role === "user" ? "UserMessage" : "AgentMessage",
                id: role === "user" ? `user-event-${turn}` : response.payload.id,
                phase,
                content: [{ type: role === "user" ? "text" : "Text", text }],
              },
            },
          };
          expectedCursors.push(`b:${Buffer.byteLength(lines.map((line) => `${line}\n`).join(""))}`);
          expectedMessages.push({ role, text, timestamp });
          lines.push(
            ...(role === "user" ? [response, event] : [event, response]).map((record) =>
              JSON.stringify(record),
            ),
          );
        }
      }
      writeCodexConversation("codex-mirror-history", lines);

      const full = await readSessionMessages("codex-mirror-history", "codex");
      expect(full).toEqual(expectedMessages);
      let before: string | undefined;
      let flattened: typeof full = [];
      let cursors: Array<string | undefined> = [];
      for (let pageNumber = 0; pageNumber < expectedMessages.length; pageNumber += 1) {
        const page = await readSessionMessagesPage(
          "codex-mirror-history",
          { limit, before },
          "codex",
        );
        expect(page.messages).toHaveLength(limit);
        flattened = [
          ...page.messages.map(({ cursor: _cursor, ...message }) => message),
          ...flattened,
        ];
        cursors = [...page.messages.map((message) => message.cursor), ...cursors];
        if (!page.hasMore) {
          expect(page.nextBefore).toBeUndefined();
          break;
        }
        expect(page.nextBefore).toBe(page.messages[0].cursor);
        expect(page.nextBefore).not.toBe(before);
        before = page.nextBefore;
      }
      expect(flattened).toEqual(expectedMessages);
      expect(cursors).toEqual(expectedCursors);
    },
  );

  it("merges adjacent Codex user mirror copies across small write timestamp skew", async () => {
    const records = [
      {
        type: "response_item",
        timestamp: "2026-12-17T17:12:42.496Z",
        payload: {
          type: "message",
          id: "msg-user-1",
          role: "user",
          content: [{ type: "input_text", text: "课件就是这个了 @/tmp/slide.jpg" }],
          internal_chat_message_metadata_passthrough: { turn_id: "turn-skew" },
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-12-17T17:12:42.498Z",
        payload: {
          type: "item_completed",
          turn_id: "turn-skew",
          item: {
            type: "UserMessage",
            id: "evt-user-1",
            content: [{ type: "text", text: "课件就是这个了 @/tmp/slide.jpg" }],
          },
        },
      },
      {
        type: "response_item",
        timestamp: "2026-12-17T17:12:45.000Z",
        payload: {
          type: "message",
          id: "msg-user-2",
          role: "user",
          content: [{ type: "input_text", text: "继续" }],
          internal_chat_message_metadata_passthrough: { turn_id: "turn-far" },
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-12-17T17:12:47.500Z",
        payload: {
          type: "item_completed",
          turn_id: "turn-far",
          item: {
            type: "UserMessage",
            id: "evt-user-2",
            content: [{ type: "text", text: "继续" }],
          },
        },
      },
    ];
    writeCodexConversation(
      "codex-user-skew-history",
      records.map((record) => JSON.stringify(record)),
    );

    const full = await readSessionMessages("codex-user-skew-history", "codex");
    expect(full.map(({ text }) => text)).toEqual([
      "课件就是这个了 @/tmp/slide.jpg",
      "继续",
      "继续",
    ]);
    const page = await readSessionMessagesPage("codex-user-skew-history", { limit: 10 }, "codex");
    expect(page.messages.map(({ cursor: _cursor, ...message }) => message)).toEqual(full);
  });

  it("restores only marked slash skills from adjacent native $skill history mirrors", async () => {
    const text = "$审查 文件.ts";
    const token = "/审查";
    const item = {
      type: "UserMessage",
      content: [
        {
          type: "text",
          text,
          text_elements: [
            { byte_range: { start: 0, end: Buffer.byteLength(token) }, placeholder: token },
          ],
        },
        { type: "skill", name: "审查", path: "/tmp/skill/SKILL.md" },
      ],
    };
    writeCodexConversation(
      "codex-skill-history",
      [
        {
          type: "response_item",
          timestamp: 1000,
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
            internal_chat_message_metadata_passthrough: { turn_id: "t" },
          },
        },
        {
          type: "event_msg",
          timestamp: 1001,
          payload: { type: "item_completed", turn_id: "t", item },
        },
        {
          type: "response_item",
          timestamp: 1002,
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "<skill>injected SKILL.md</skill>" }],
            internal_chat_message_metadata_passthrough: {
              turn_id: "t",
              content_item_kinds: ["skills.selected_skill_instructions"],
            },
          },
        },
        {
          type: "event_msg",
          timestamp: 1003,
          payload: {
            type: "item_completed",
            turn_id: "t2",
            item: { ...item, content: [{ type: "text", text }, item.content[1]] },
          },
        },
      ].map((line) => JSON.stringify(line)),
    );
    const all = await readSessionMessages("codex-skill-history", "codex");
    expect(all.map((message) => message.text)).toEqual(["/审查 文件.ts", text]);
    const page = await readSessionMessagesPage("codex-skill-history", { limit: 2 }, "codex");
    expect(page.messages.map((message) => message.text)).toEqual(["/审查 文件.ts", text]);
  });

  it("does not merge Codex text across conflicting identities, phases or intervening records", async () => {
    const response = (id: string, turnId: string, phase = "final_answer") => ({
      type: "response_item",
      timestamp: 1000,
      payload: {
        type: "message",
        role: "assistant",
        id,
        phase,
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
        content: [{ type: "output_text", text: "同样的文字" }],
      },
    });
    const event = (id: string, turnId: string, phase = "final_answer") => ({
      type: "event_msg",
      timestamp: 1000,
      payload: {
        type: "item_completed",
        turn_id: turnId,
        item: {
          type: "AgentMessage",
          id,
          phase,
          content: [{ type: "Text", text: "同样的文字" }],
        },
      },
    });
    const boundary = { type: "event_msg", payload: { type: "task_started", turn_id: "next-turn" } };
    const records = [
      response("one", "turn-one"),
      event("two", "turn-one"),
      boundary,
      response("three", "turn-two"),
      event("three", "turn-three"),
      boundary,
      response("four", "turn-four", "commentary"),
      event("four", "turn-four"),
      boundary,
      response("five", "turn-five"),
      boundary,
      event("five", "turn-five"),
      boundary,
      response("six", "turn-six"),
      response("six", "turn-six"),
    ];
    writeCodexConversation(
      "codex-distinct-history",
      records.map((record) => JSON.stringify(record)),
    );

    const full = await readSessionMessages("codex-distinct-history", "codex");
    expect(full).toHaveLength(10);
    const page = await readSessionMessagesPage("codex-distinct-history", { limit: 20 }, "codex");
    expect(page.messages.map(({ cursor: _cursor, ...message }) => message)).toEqual(full);
  });

  it("preserves legacy Codex records without a shared identity even at the same timestamp", async () => {
    const records = [
      {
        type: "response_item",
        timestamp: 1000,
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "你好" }],
        },
      },
      { type: "event_msg", timestamp: 1000, payload: { type: "user_message", message: "你好" } },
      { type: "event_msg", timestamp: 2000, payload: { type: "agent_message", message: "收到" } },
      {
        type: "response_item",
        timestamp: 2000,
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "收到" }],
        },
      },
      {
        type: "response_item",
        timestamp: 3000,
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "继续" }],
        },
      },
      { type: "event_msg", timestamp: 4000, payload: { type: "user_message", message: "继续" } },
    ];
    writeCodexConversation(
      "codex-legacy-mirror-history",
      records.map((record) => JSON.stringify(record)),
    );

    const full = await readSessionMessages("codex-legacy-mirror-history", "codex");
    expect(full.map(({ text }) => text)).toEqual(["你好", "你好", "收到", "收到", "继续", "继续"]);
    const page = await readSessionMessagesPage(
      "codex-legacy-mirror-history",
      { limit: 10 },
      "codex",
    );
    expect(page.messages.map(({ cursor: _cursor, ...message }) => message)).toEqual(full);
  });

  it("uses Codex exit evidence and treats declined without a human receipt as an error", async () => {
    const call = (id: string) => ({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: '{"cmd":"pwd"}',
        call_id: id,
      },
    });
    writeCodexConversation(
      "codex-failed",
      [
        call("shell"),
        {
          type: "event_msg",
          payload: {
            type: "exec_command_end",
            call_id: "shell",
            exit_code: 2,
            stderr: "failed --token sensitive",
          },
        },
        {
          type: "response_item",
          payload: { type: "function_call_output", call_id: "shell", output: "output mirror" },
        },
        call("declined"),
        {
          type: "response_item",
          payload: { type: "function_call_output", call_id: "declined", status: "declined" },
        },
        call("missing"),
        { type: "event_msg", payload: { type: "task_complete" } },
      ].map((record) => JSON.stringify(record)),
    );
    const { messages } = await readSessionMessagesPage("codex-failed", { limit: 10 }, "codex");
    expect(messages).toMatchObject([
      { status: "error", output: "failed --token [redacted]" },
      { status: "error" },
      { status: "done" },
    ]);
    expect(messages[1]).not.toHaveProperty("denied");
  });

  it("restores Codex function calls alongside visible event messages", async () => {
    writeCodexConversation("codex-tool-history", [
      JSON.stringify({
        timestamp: "2026-08-10T00:00:01.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "运行测试" },
      }),
      JSON.stringify({
        timestamp: "2026-08-10T00:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "pnpm test" }),
          call_id: "call-test",
        },
      }),
      JSON.stringify({
        timestamp: "2026-08-10T00:00:03.000Z",
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call-test", output: "passed" },
      }),
      JSON.stringify({
        timestamp: "2026-08-10T00:00:04.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "测试通过。" },
      }),
    ]);

    const page = await readSessionMessagesPage("codex-tool-history", { limit: 10 }, "codex");
    expect(page.messages).toMatchObject([
      { role: "user", text: "运行测试" },
      {
        role: "activity",
        text: "运行命令：pnpm test",
        toolId: "call-test",
        toolName: "Bash",
        parameters: { command: "pnpm test" },
        status: "done",
      },
      { role: "assistant", text: "测试通过。" },
    ]);
  });

  it("extracts the real shell command from Codex custom exec orchestration", async () => {
    writeCodexConversation("codex-custom-exec-history", [
      JSON.stringify({
        timestamp: "2026-08-10T00:00:01.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input: `const result = await tools.exec_command(${JSON.stringify({
            cmd: 'pnpm test -- --grep="history details"',
            workdir: "/tmp/project",
            yield_time_ms: 30000,
          })}); text(result.output);`,
          call_id: "call-custom-exec",
        },
      }),
      JSON.stringify({
        timestamp: "2026-08-10T00:00:02.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call-custom-exec",
          output: "passed",
        },
      }),
    ]);

    const page = await readSessionMessagesPage("codex-custom-exec-history", { limit: 10 }, "codex");
    expect(page.messages).toMatchObject([
      {
        role: "activity",
        text: '运行命令：pnpm test -- --grep="history details"',
        toolId: "call-custom-exec",
        toolName: "Bash",
        parameters: {
          command: 'pnpm test -- --grep="history details"',
          workdir: "/tmp/project",
          yield_time_ms: 30000,
        },
        status: "done",
      },
    ]);
  });

  it("classifies Codex write_stdin polling as waiting instead of a shell command", async () => {
    writeCodexConversation("codex-write-stdin-wait-history", [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input:
            'const result = await tools.write_stdin({ session_id: 6019, chars: "", yield_time_ms: 30000 }); text(result);',
          call_id: "call-wait",
        },
      }),
    ]);

    const page = await readSessionMessagesPage(
      "codex-write-stdin-wait-history",
      { limit: 10 },
      "codex",
    );
    expect(page.messages).toMatchObject([
      {
        role: "activity",
        text: "等待命令完成",
        toolName: "ProcessWait",
        parameters: { session_id: 6019, chars: "", yield_time_ms: 30000 },
      },
    ]);
  });

  it("classifies Codex write_stdin input separately from shell execution", async () => {
    writeCodexConversation("codex-write-stdin-input-history", [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input: 'const result = await tools.write_stdin({ session_id: 42, chars: "y\\n" });',
          call_id: "call-input",
        },
      }),
    ]);

    const page = await readSessionMessagesPage(
      "codex-write-stdin-input-history",
      { limit: 10 },
      "codex",
    );
    expect(page.messages).toMatchObject([
      {
        role: "activity",
        text: "发送终端输入：y",
        toolName: "ProcessInput",
        parameters: { session_id: 42, chars: "y\n", input: "y\n" },
      },
    ]);
  });

  it("does not mislabel unparsed Codex orchestration as a shell command", async () => {
    writeCodexConversation("codex-unknown-exec-history", [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input: "const result = tools.some_future_tool ? null : null;",
          call_id: "call-unknown",
        },
      }),
    ]);

    const page = await readSessionMessagesPage(
      "codex-unknown-exec-history",
      { limit: 10 },
      "codex",
    );
    expect(page.messages).toMatchObject([
      {
        role: "activity",
        text: "执行工具编排",
        toolName: "ToolScript",
      },
    ]);
  });

  it("restores nested image and patch tools with their user-facing semantics", async () => {
    writeCodexConversation("codex-nested-tools-history", [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input:
            'const image = await tools.view_image({path:"/tmp/screenshot.png",detail:"original"});',
          call_id: "call-image",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input: `const patch = ${JSON.stringify(
            '*** Begin Patch\n*** Update File: /tmp/app.ts\n@@\n-tools.exec_command({ cmd: "old" })\n+new\n*** End Patch',
          )};\ntext(await tools.apply_patch(patch));`,
          call_id: "call-patch",
        },
      }),
    ]);

    const page = await readSessionMessagesPage(
      "codex-nested-tools-history",
      { limit: 10 },
      "codex",
    );
    expect(page.messages).toMatchObject([
      {
        text: "查看图片：/tmp/screenshot.png",
        toolName: "ViewImage",
        parameters: { path: "/tmp/screenshot.png", detail: "original" },
      },
      {
        text: "应用补丁：/tmp/app.ts",
        toolName: "Patch",
        parameters: { paths: ["/tmp/app.ts"] },
      },
    ]);
  });

  it("restores batched Codex orchestration without falling back to exec", async () => {
    writeCodexConversation("codex-batched-tools-history", [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input:
            'const cmds = [{label:"tests",cmd:"pnpm test",yield_time_ms:30000},{label:"build",cmd:"pnpm build",yield_time_ms:30000}];\nconst results = await Promise.all(cmds.map(async ({label, ...options}) => tools.exec_command(options)));',
          call_id: "call-command-batch",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input:
            'const paths = ["/tmp/one.png", "/tmp/two.png"];\nconst results = await Promise.all(paths.map(path => tools.view_image({path, detail:"original"})));',
          call_id: "call-image-batch",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input:
            'const plan = [{step:"检查历史",status:"in_progress"}];\nconst result = await tools.update_plan({plan});',
          call_id: "call-plan",
        },
      }),
    ]);

    const page = await readSessionMessagesPage(
      "codex-batched-tools-history",
      { limit: 10 },
      "codex",
    );
    expect(page.messages).toMatchObject([
      {
        text: "批量运行命令：2 条",
        toolName: "BashBatch",
        parameters: { commands: ["pnpm test", "pnpm build"] },
      },
      {
        text: "批量查看图片：2 张",
        toolName: "ViewImageBatch",
        parameters: { paths: ["/tmp/one.png", "/tmp/two.png"] },
      },
      {
        text: "更新任务列表",
        toolName: "TodoWrite",
      },
    ]);
  });

  it("restores variable and malformed web orchestration without exposing exec scripts", async () => {
    writeCodexConversation("codex-web-tools-history", [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input:
            'const args = {search_query:[{q:"Codex history"}],response_length:"short"};\nconst result = await tools.web__run(args);',
          call_id: "call-web-variable",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input: 'const result = await tools.web__run({open\\":[{\\"ref_id\\":\\"broken\\"}]});',
          call_id: "call-web-malformed",
        },
      }),
    ]);

    const page = await readSessionMessagesPage("codex-web-tools-history", { limit: 10 }, "codex");
    expect(page.messages).toMatchObject([
      { text: "访问网页", toolName: "Web" },
      { text: "访问网页", toolName: "Web", parameters: {} },
    ]);
  });

  it("decodes direct apply_patch template literals and stateful JS REPL exec helpers with summaries and script details", async () => {
    writeCodexConversation("codex-repl-helpers-history", [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input:
            "text(await tools.apply_patch(`*** Begin Patch\n*** Update File: creation/agent/tool_dispatcher.py\n@@\n-old\n+const msg = \\`${prefix}\\`;\n*** End Patch`))",
          call_id: "call-direct-patch",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input: 'await eval(load("cmd2"))(`git status --short; git diff --stat`)\n',
          call_id: "call-stored-cmd",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input:
            'await eval(load("gather2"))("wiring2")\nawait eval(load("runresults2"))("lint2")\nawait eval(load("runresults2"))("ruff2")\n',
          call_id: "call-stored-helpers",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input: 'store("report2", `实现完成`)\n',
          call_id: "call-store",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input: "text([load('iso2'),load('othertests2'),load('ruff2')])\n",
          call_id: "call-load-summary",
        },
      }),
    ]);

    const page = await readSessionMessagesPage(
      "codex-repl-helpers-history",
      { limit: 10 },
      "codex",
    );
    expect(page.messages).toMatchObject([
      {
        text: "应用补丁：creation/agent/tool_dispatcher.py",
        toolName: "Patch",
        parameters: {
          file_path: "creation/agent/tool_dispatcher.py",
          paths: ["creation/agent/tool_dispatcher.py"],
        },
      },
      {
        text: "运行命令：git status --short; git diff --stat",
        toolName: "Bash",
        parameters: { command: "git status --short; git diff --stat" },
      },
      {
        text: "执行工具编排：gather2(wiring2), runresults2(lint2) 等 3 项",
        toolName: "ToolScript",
      },
      {
        text: "执行工具编排：暂存 report2",
        toolName: "ToolScript",
      },
      {
        text: "执行工具编排：读取 iso2, othertests2 等 3 项",
        toolName: "ToolScript",
      },
    ]);
    for (const msg of page.messages.slice(2)) {
      if (msg.role === "activity") {
        expect(typeof msg.parameters?.script).toBe("string");
      }
    }
  });

  it("rejects path-unsafe session ids", async () => {
    for (const badId of ["../etc/passwd", "..", "foo/bar", "foo\0bar", "foo bar", "", "with.dot"]) {
      const messages = await readSessionMessages(badId);
      expect(messages, badId).toEqual([]);
      const page = await readSessionMessagesPage(badId, { limit: 5 });
      expect(page.messages, badId).toEqual([]);
      expect(page.hasMore, badId).toBe(false);
    }
  });
});
