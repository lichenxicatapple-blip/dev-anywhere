import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PtyRuntime,
  buildHostedPtyArgs,
  normalizePtyEnv,
  type PtyRuntimeEvents,
  type PtyRuntimeOptions,
} from "#src/common/pty-runtime.js";
import type { PtySnapshot } from "#src/common/pty-render-sequencer.js";
import { CodexTerminalDirectory } from "#src/common/codex-terminal-directory.js";

const fixture = vi.hoisted(() => ({ root: "" }));
vi.mock("#src/common/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#src/common/paths.js")>();
  return { ...actual, sessionPaths: (id: string) => actual.buildSessionPaths(fixture.root, id) };
});
const spawnMock = vi.hoisted(() =>
  vi.fn(() => ({
    pid: 2468,
    onData: vi.fn<(callback: (data: string) => void) => void>(),
    onExit: vi.fn<(callback: (event: { exitCode: number; signal: number }) => void) => void>(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
);
vi.mock("node-pty", () => ({ spawn: spawnMock }));
const runtimes: PtyRuntime[] = [];
// These tests mock spawning; bare command names avoid probing a real host path
// using another platform's path rules when process.platform is overridden.
const platformProviderEnv = {
  CODEX_BIN: "codex-fixture.exe",
  CLAUDE_BIN: "claude-fixture.exe",
};
beforeEach(() => {
  fixture.root = mkdtempSync(join(tmpdir(), "dev-anywhere-pty-runtime-"));
});
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.terminate();
  vi.useRealTimers();
  spawnMock.mockClear();
  rmSync(fixture.root, { recursive: true, force: true });
});

function prepareRuntime(options: Partial<PtyRuntimeOptions> = {}) {
  const events = {
    output: vi.fn<PtyRuntimeEvents["output"]>(),
    resize: vi.fn<PtyRuntimeEvents["resize"]>(),
    title: vi.fn<PtyRuntimeEvents["title"]>(),
    cwd: vi.fn<PtyRuntimeEvents["cwd"]>(),
    semantic: vi.fn<PtyRuntimeEvents["semantic"]>(),
    exit: vi.fn<PtyRuntimeEvents["exit"]>(),
  };
  const settings = {
    sessionId: "s1",
    kind: "terminal",
    shell: process.execPath,
    cwd: fixture.root,
    cols: 80,
    rows: 24,
    env: {
      ...process.env,
      CLAUDE_BIN: process.execPath,
      CODEX_BIN: process.execPath,
      KIMI_BIN: process.execPath,
      CURSOR_BIN: process.execPath,
    },
    ...options,
  } as PtyRuntimeOptions;
  const runtime = new PtyRuntime(settings, events);
  runtimes.push(runtime);
  return { runtime, events };
}

function createRuntime(options: Partial<PtyRuntimeOptions> = {}) {
  const { runtime, events } = prepareRuntime(options);
  const pid = runtime.start();
  const child = spawnMock.mock.results.at(-1)!.value;
  return {
    runtime,
    events,
    pid,
    child,
    data: child.onData.mock.calls[0][0],
    exit: child.onExit.mock.calls[0][0],
  };
}
const snapshot = (runtime: PtyRuntime) =>
  new Promise<PtySnapshot>((resolve) => runtime.snapshot(resolve));

describe("PTY runtime", () => {
  it("answers startup color probes without a viewer or a user-input state transition", async () => {
    const { runtime, child, data, events } = createRuntime({
      kind: "agent",
      provider: "codex",
      args: [],
    });
    data("\x1b]10;?\x1b\\\x1b]11;?\x1b\\");
    await snapshot(runtime);
    expect(child.write).toHaveBeenCalledTimes(2);
    expect(child.write).toHaveBeenNthCalledWith(1, "\x1b]10;rgb:d4d4/d4d4/d4d4\x1b\\");
    expect(child.write).toHaveBeenNthCalledWith(2, "\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\");
    expect(events.semantic).not.toHaveBeenCalled();
    runtime.write("normal input");
    expect(child.write).toHaveBeenLastCalledWith("normal input");
  });

  it("answers a program in a hosted shell without assigning agent semantics to the shell", async () => {
    const { runtime, data, events, child } = createRuntime();
    data("\x1b]7501;?\x07\x1b]7501;state=working\x07");
    await snapshot(runtime);
    expect(child.write.mock.calls).toEqual([["\x1b]7501;?\x1b\\"]]);
    expect(events.semantic).not.toHaveBeenCalled();
  });

  it("negotiates program status once and follows silent and self-waking turns without input", async () => {
    vi.useFakeTimers();
    const { runtime, data, child, events } = createRuntime({
      kind: "agent",
      provider: "codex",
      args: [],
    });
    data("\x1b]750");
    data("1;?\x07\x1b]7501;state=working\x1b");
    data("\\");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(child.write.mock.calls).toEqual([["\x1b]7501;?\x1b\\"]]);
    expect(events.semantic.mock.calls).toEqual([["working", 1, undefined]]);
    data("\x1b]9;waiting for your input\x07\x1b]7501;state=done:id=sub\x07");
    data("\x1b]7501;state=clear:id=sub\x07");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events.semantic).toHaveBeenCalledOnce();

    data("\x1b]7501;state=done\x07");
    await vi.advanceTimersByTimeAsync(12_000);
    data("\x1b]7501;state=working:id=background\x07");
    await vi.advanceTimersByTimeAsync(12_000);
    data("\x1b]7501;state=done:id=background\x07");
    await vi.advanceTimersByTimeAsync(1);
    expect(events.semantic.mock.calls.map(([state]) => state)).toEqual([
      "working",
      "turn_complete",
      "working",
      "turn_complete",
    ]);
    expect(child.write).toHaveBeenCalledOnce();
    runtime.terminate();
  });

  it("rolls back unconfirmed input at three seconds or on an explicit idle, even with redraws", async () => {
    vi.useFakeTimers();
    const { runtime, data, events } = createRuntime({ kind: "agent", provider: "codex", args: [] });
    data("\x1b]7501;state=idle\x07");
    await vi.advanceTimersByTimeAsync(9_000);
    runtime.write("\r");
    await vi.advanceTimersByTimeAsync(2_999);
    expect(events.semantic.mock.calls).toEqual([["working", 1, undefined]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.semantic.mock.calls.at(-1)?.[0]).toBe("turn_complete");
    runtime.write("/help\r");
    await vi.advanceTimersByTimeAsync(2_500);
    data("local TUI redraw");
    await vi.advanceTimersByTimeAsync(500);
    expect(events.semantic.mock.calls.at(-1)?.[0]).toBe("turn_complete");
    runtime.write("\r");
    data("\x1b]7501;state=idle\x07");
    await vi.advanceTimersByTimeAsync(1);
    expect(events.semantic.mock.calls.at(-1)?.[0]).toBe("turn_complete");
    runtime.write("actual prompt\r");
    data("\x1b]7501;state=working\x07");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(events.semantic.mock.calls.map(([state]) => state)).toEqual([
      "working",
      "turn_complete",
      "working",
      "turn_complete",
      "working",
      "turn_complete",
      "working",
    ]);
  });

  it("releases a program approval only on a status frame and retains its metadata on replay", async () => {
    const { runtime, data, events, child } = createRuntime({
      kind: "agent",
      provider: "claude",
      args: [],
    });
    const blocked = "\x1b]7501;state=blocked:kind=permission:msg=QmFzaD8=\x07";
    data(blocked);
    await snapshot(runtime);
    data("\x1b]0;spinner\x07\x1b]9;waiting for your input\x07");
    data("Do you want to run pwd?\n1. Yes\n3. No");
    const inputs = ["\x1b[A", "\x1b[B", "\t", "\r", "y", "\x1b"];
    for (const input of inputs) runtime.write(input);
    expect(child.write.mock.calls.flat()).toEqual(inputs);
    expect(events.semantic.mock.calls).toEqual([
      ["approval_wait", 1, { title: "Bash?", tool: "permission" }],
    ]);
    runtime.replaySemanticState();
    expect(events.semantic).toHaveBeenLastCalledWith("approval_wait", 2, {
      title: "Bash?",
      tool: "permission",
    });
    data("\x1b]7501;state=working\x07" + blocked + "\x1b]7501;state=idle\x07");
    await snapshot(runtime);
    expect(events.semantic.mock.calls.map(([state]) => state)).toEqual([
      "approval_wait",
      "approval_wait",
      "working",
      "approval_wait",
      "turn_complete",
    ]);
  });

  it("replaces text approval metadata when an unlabeled native block takes over", async () => {
    const { runtime, data, events } = createRuntime({
      kind: "agent",
      provider: "claude",
      args: [],
    });
    data("Do you want to run pwd?\n1. Yes\n3. No");
    expect(events.semantic).toHaveBeenLastCalledWith(
      "approval_wait",
      1,
      expect.objectContaining({ tool: "Bash" }),
    );
    data("\x1b]7501;state=blocked\x07");
    await snapshot(runtime);
    runtime.write("\r");
    runtime.replaySemanticState();
    expect(events.semantic.mock.calls.slice(1)).toEqual([
      ["approval_wait", 2, {}],
      ["approval_wait", 3, {}],
    ]);
  });

  it("retains the legacy idle fallback after only a query and an invalid status", async () => {
    vi.useFakeTimers();
    const { runtime, data, events } = createRuntime({
      kind: "agent",
      provider: "claude",
      args: [],
    });
    data("\x1b]7501;?\x07\x1b]7501;state=unknown\x07");
    runtime.write("prompt\r");
    await vi.advanceTimersByTimeAsync(2_000);
    data("answer");
    await vi.advanceTimersByTimeAsync(2_999);
    expect(events.semantic).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(events.semantic.mock.calls.map(([state]) => state)).toEqual([
      "working",
      "turn_complete",
    ]);
    expect(events.semantic).toHaveBeenLastCalledWith("turn_complete", 2, {
      source: "idle_timeout",
    });
    runtime.replaySemanticState();
    expect(events.semantic).toHaveBeenLastCalledWith("turn_complete", 3, {
      source: "idle_timeout",
    });
  });

  it.each(["idle", "done", "error", "clear"])(
    "marks native %s completion authoritative even after an unconfirmed timeout",
    async (state) => {
      vi.useFakeTimers();
      const { runtime, data, events } = createRuntime({
        kind: "agent",
        provider: "claude",
        args: [],
      });
      runtime.write("prompt\r");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(events.semantic).toHaveBeenLastCalledWith("turn_complete", 2, {
        source: "idle_timeout",
      });
      data("\x1b]7501;state=" + state + "\x07");
      data("\x1b]7501;state=idle\x07");
      await vi.advanceTimersByTimeAsync(1);
      expect(events.semantic).toHaveBeenLastCalledWith("turn_complete", 3, {
        source: "authoritative",
      });
      data("\x1b]7501;state=working\x07");
      await vi.advanceTimersByTimeAsync(1);
      runtime.write("\x1b");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events.semantic).toHaveBeenLastCalledWith("working", 4, undefined);
      data("\x1b]7501;state=" + state + "\x07");
      await vi.advanceTimersByTimeAsync(1);
      expect(events.semantic).toHaveBeenLastCalledWith("turn_complete", 5, {
        source: "authoritative",
      });
    },
  );

  it.each(["waiting for your input", "4;0;"])(
    "marks OSC 9 %s completion authoritative and preserves title metadata",
    (notification) => {
      const { runtime, data, events } = createRuntime({
        kind: "agent",
        provider: "claude",
        args: [],
      });
      runtime.write("prompt\r");
      data("\x1b]0;Claude\x07\x1b]9;" + notification + "\x07");
      expect(events.semantic).toHaveBeenLastCalledWith("turn_complete", 2, {
        title: "Claude",
        source: "authoritative",
      });
    },
  );

  it.each(["\x1b", "\x03", "batch\x03"])(
    "re-arms legacy idle recovery on interrupt %j after the Proxy ignored an earlier timeout",
    async (interrupt) => {
      vi.useFakeTimers();
      const { runtime, data, events } = createRuntime({
        kind: "agent",
        provider: "claude",
        args: [],
      });
      runtime.write("prompt\r");
      await vi.advanceTimersByTimeAsync(3_000);
      runtime.write("\x1b[A");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(events.semantic).toHaveBeenCalledTimes(2);
      runtime.write(interrupt);
      await vi.advanceTimersByTimeAsync(1_000);
      data("interrupted");
      await vi.advanceTimersByTimeAsync(2_999);
      expect(events.semantic).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(events.semantic).toHaveBeenLastCalledWith("turn_complete", 3, {
        source: "idle_timeout",
      });
      data("redraw");
      await vi.advanceTimersByTimeAsync(9_000);
      expect(events.semantic).toHaveBeenCalledTimes(3);
    },
  );

  it("drops inherited host and multiplexer identities only from the managed environment", () => {
    const names = [
      "TERM_PROGRAM",
      "TERM_PROGRAM_VERSION",
      "ITERM_SESSION_ID",
      "ITERM_PROFILE",
      "TMUX",
      "TMUX_PANE",
      "STY",
      "ZELLIJ",
      "ZELLIJ_SESSION_NAME",
      "WEZTERM_PANE",
      "WEZTERM_EXECUTABLE",
      "GHOSTTY_RESOURCES_DIR",
      "KITTY_WINDOW_ID",
      "VTE_VERSION",
      "KONSOLE_VERSION",
      "TERMINAL_EMULATOR",
      "WT_SESSION",
      "REX_SESSION",
      "REX_BLOCK",
      "HC_TERMINAL_ID",
    ];
    const inherited = Object.freeze(Object.fromEntries(names.map((name) => [name, "host"])));
    const env = normalizePtyEnv({
      ...inherited,
      SSH_TTY: "/dev/pts/0",
      DEV_ANYWHERE_HOOK_TOKEN: "keep",
    });
    for (const name of names) expect(env).not.toHaveProperty(name);
    expect(env).toMatchObject({
      TERM: "xterm-256color",
      SSH_TTY: "/dev/pts/0",
      DEV_ANYWHERE_HOOK_TOKEN: "keep",
    });
  });

  it("builds provider-specific resume args", () => {
    expect(buildHostedPtyArgs("claude", "native")).toEqual(["--resume", "native"]);
    expect(buildHostedPtyArgs("codex", "native")).toEqual(["resume", "native"]);
    expect(buildHostedPtyArgs("kimi", "native")).toEqual(["--session", "native"]);
    expect(buildHostedPtyArgs("cursor", "native")).toEqual(["--resume", "native"]);
    expect(buildHostedPtyArgs("claude")).toEqual([]);
  });

  it("normalizes truecolor without dropping unrelated environment", () => {
    const env = normalizePtyEnv({
      TERM: "dumb",
      COLORTERM: "ignored",
      NO_COLOR: "1",
      CLICOLOR: "0",
      KEEP_ME: "yes",
      UNDEFINED_VALUE: undefined,
    });
    expect(env).toMatchObject({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      CLICOLOR: "1",
      KEEP_ME: "yes",
    });
    expect(env).not.toHaveProperty("NO_COLOR");
    expect(env).not.toHaveProperty("UNDEFINED_VALUE");
  });

  it.each(["terminal", "agent"] as const)(
    "supplies a UTF-8 locale to a hosted macOS %s PTY",
    (kind) => {
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
      const env = Object.freeze({ CODEX_BIN: "codex-fixture.exe", KEEP_ME: "yes" });
      const options: Partial<PtyRuntimeOptions> =
        kind === "terminal" ? { kind } : { kind, provider: "codex", args: [] };
      try {
        Object.defineProperty(process, "platform", { value: "darwin" });
        createRuntime({ ...options, env });

        expect(spawnMock).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(Array),
          expect.objectContaining({
            env: expect.objectContaining({ LANG: "en_US.UTF-8", KEEP_ME: "yes" }),
          }),
        );
        expect(env).not.toHaveProperty("LANG");
      } finally {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    },
  );

  it.each([
    ["claude", "plan", ["--permission-mode", "plan", "--resume", "native"]],
    [
      "codex",
      "bypassPermissions",
      [
        "--dangerously-bypass-approvals-and-sandbox",
        "resume",
        "native",
        "-c",
        "tui.whimsy=false",
        "-c",
        'tui.alternate_screen="never"',
      ],
    ],
    ["kimi", "auto", ["--yolo", "--session", "native"]],
    ["cursor", "auto", ["--resume", "native", "--trust", "--auto-review"]],
  ] as const)(
    "preserves %s permission and resume launch settings",
    (provider, permissionMode, expected) => {
      const { pid } = createRuntime({
        kind: "agent",
        provider,
        args: buildHostedPtyArgs(provider, "native"),
        permissionMode,
      });
      expect(pid).toBe(2468);
      expect(spawnMock).toHaveBeenCalledWith(
        process.execPath,
        expect.arrayContaining([...expected]),
        expect.objectContaining({ cwd: fixture.root }),
      );
    },
  );

  it("preserves Claude hook settings in the provider launch", () => {
    createRuntime({
      kind: "agent",
      provider: "claude",
      args: [],
      hook: {
        provider: "claude",
        sessionId: "s1",
        hookUrl: "http://127.0.0.1:1/hook",
        marker: "marker",
        token: "secret",
      },
    });
    expect(spawnMock).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(["--settings"]),
      expect.any(Object),
    );
  });

  it("starts a shell without provider args at requested geometry", () => {
    createRuntime({ cols: 125, rows: 34 });
    expect(spawnMock).toHaveBeenCalledWith(
      process.execPath,
      [],
      expect.objectContaining({ cols: 125, rows: 34, cwd: fixture.root }),
    );
  });

  it("adapts hosted Codex LF on Windows without changing other providers or platforms", () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      for (const [platform, provider, expected] of [
        ["win32", "codex", "\x1b\r"],
        ["linux", "codex", "\n"],
        ["win32", "claude", "\n"],
        ["win32", undefined, "\n"],
      ] as const) {
        Object.defineProperty(process, "platform", { value: platform });
        const { runtime, child } = createRuntime(
          provider
            ? { kind: "agent", provider, args: [], env: platformProviderEnv }
            : { kind: "terminal" },
        );
        runtime.write("\n");

        expect(child.write.mock.calls, `${platform}/${provider ?? "shell"}`).toEqual([[expected]]);
      }
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
  });

  it("encodes hosted Windows Escape after receiving a Win32 input record", () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      const { runtime, child } = createRuntime({
        kind: "agent",
        provider: "codex",
        args: [],
        env: platformProviderEnv,
      });
      const keyRecord = "\x1b[88;45;120;1;0;1_";
      runtime.write("\x1b");
      runtime.write(keyRecord);
      runtime.write("\x1b");

      expect(child.write.mock.calls).toEqual([
        ["\x1b"],
        [keyRecord],
        ["\x1b[27;1;27;1;0;1_\x1b[27;1;27;0;0;1_"],
      ]);
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
  });

  it.each([
    ["win32", "x64", "terminal", true],
    ["win32", "x64", "agent", true],
    ["win32", "arm64", "terminal", true],
    ["win32", "arm64", "agent", true],
    ["win32", "ia32", "terminal", false],
    ["win32", "ia32", "agent", false],
    ["linux", "x64", "terminal", false],
    ["linux", "x64", "agent", false],
    ["darwin", "arm64", "terminal", false],
    ["darwin", "arm64", "agent", false],
  ] as const)(
    "selects the bundled ConPTY only for supported Windows hosted sessions (%s, %s, %s)",
    (platform, arch, kind, useConptyDll) => {
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
      const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch")!;
      try {
        Object.defineProperty(process, "platform", { value: platform });
        Object.defineProperty(process, "arch", { value: arch });
        createRuntime(
          kind === "agent"
            ? { kind, provider: "codex", args: [], env: platformProviderEnv }
            : { kind },
        );

        const spawnOptions = spawnMock.mock.calls.at(-1)?.at(2);
        if (useConptyDll) {
          expect(spawnOptions).toHaveProperty("useConptyDll", true);
        } else {
          expect(spawnOptions).not.toHaveProperty("useConptyDll");
        }
      } finally {
        Object.defineProperty(process, "platform", platformDescriptor);
        Object.defineProperty(process, "arch", archDescriptor);
      }
    },
  );

  it("disposes immediately but waits for public PTY exit after killing the owned child once", async () => {
    const { runtime, child, events, data, exit } = createRuntime();
    const completion = runtime.terminate();
    expect(runtime.terminate()).toBe(completion);
    let completed = false;
    void completion.then(() => {
      completed = true;
    });
    runtime.write("late input");
    runtime.resize(100, 40);
    data("late");
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(child.write).not.toHaveBeenCalled();
    expect(child.resize).not.toHaveBeenCalled();
    exit({ exitCode: 1, signal: 0 });
    await completion;
    expect(completed).toBe(true);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(events.output).not.toHaveBeenCalled();
    expect(events.exit).not.toHaveBeenCalled();
    expect(() => runtime.start()).toThrow("already");
  });

  it("resolves termination when no PTY was started", async () => {
    const { runtime } = prepareRuntime();
    await expect(runtime.terminate()).resolves.toBeUndefined();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("resolves termination when PTY spawn failed", async () => {
    const { runtime } = prepareRuntime();
    spawnMock.mockImplementationOnce(() => {
      throw new Error("fixture spawn failed");
    });
    expect(() => runtime.start()).toThrow("fixture spawn failed");
    await expect(runtime.terminate()).resolves.toBeUndefined();
  });

  it("resolves termination after natural exit without killing the child again", async () => {
    const { runtime, child, exit } = createRuntime();
    exit({ exitCode: 0, signal: 0 });
    await expect(runtime.terminate()).resolves.toBeUndefined();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("reports natural exit and structured Codex active-writer facts", () => {
    const nativeSessionId = "019fa141-cdaf-78a2-a6c1-9cca04fb9f9a";
    const { data, exit, events, child } = createRuntime({
      kind: "agent",
      provider: "codex",
      args: [],
      nativeSessionId,
    });
    data("ordinary output".repeat(900));
    data(`\r\nError: thread ${nativeSessionId} already has an active writer (code -32600)\r\n`);
    exit({ exitCode: 1, signal: 0 });
    expect(events.exit).toHaveBeenCalledWith(
      expect.objectContaining({
        exitCode: 1,
        runtimeError: { errorCode: "SESSION_ALREADY_ACTIVE", nativeSessionId },
        errorTail: expect.stringContaining("active writer"),
      }),
    );
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("reports ordinary exit without inventing a conflict", () => {
    const { exit, events } = createRuntime();
    exit({ exitCode: 0, signal: 0 });
    expect(events.exit).toHaveBeenCalledWith({ exitCode: 0 });
  });

  it("flushes final output before semantic completion and exit", () => {
    const { data, exit, events } = createRuntime({ kind: "agent", provider: "kimi", args: [] });
    data("\x1b[?2026hfinal response");
    exit({ exitCode: 0, signal: 0 });
    expect(events.output).toHaveBeenCalledWith("\x1b[?2026hfinal response", 1);
    expect(events.semantic).toHaveBeenCalledWith("turn_complete", 1, { source: "authoritative" });
    expect(events.output.mock.invocationCallOrder[0]).toBeLessThan(
      events.semantic.mock.invocationCallOrder[0],
    );
    expect(events.semantic.mock.invocationCallOrder[0]).toBeLessThan(
      events.exit.mock.invocationCallOrder[0],
    );
  });

  it("waits for queued output at the snapshot barrier", async () => {
    const { runtime, data } = createRuntime();
    data("snapshot-sentinel\r\n");
    const result = await snapshot(runtime);
    expect(result).toMatchObject({ cols: 80, rows: 24, outputSeq: 1 });
    expect(result.data).toContain("snapshot-sentinel");
  });

  it("keeps snapshot geometry and watermark when resize follows immediately", async () => {
    const { runtime, data, events } = createRuntime();
    data("before-resize\r\n");
    const beforePending = snapshot(runtime);
    runtime.resize(100, 30);
    data("after-resize\r\n");
    const before = await beforePending;
    expect(before).toMatchObject({ cols: 80, rows: 24, outputSeq: 1 });
    expect(before.data).toContain("before-resize");
    expect(before.data).not.toContain("after-resize");
    expect(events.resize).toHaveBeenCalledWith(100, 30, 2);
    const after = await snapshot(runtime);
    expect(after).toMatchObject({ cols: 100, rows: 30, outputSeq: 3 });
    expect(after.data).toContain("after-resize");
  });

  it("sequences resize between preceding and following bytes", () => {
    const { runtime, data, events, child } = createRuntime();
    data("before");
    runtime.resize(100, 30);
    data("after");
    expect(events.output.mock.calls).toEqual([
      ["before", 1],
      ["after", 3],
    ]);
    expect(events.resize).toHaveBeenCalledWith(100, 30, 2);
    expect(child.resize).toHaveBeenCalledWith(100, 30);
  });

  it("coalesces complete synchronized output and preserves surrounding bytes", () => {
    const { runtime, data, events } = createRuntime();
    data("before");
    data("\x1b[?2026hfirst");
    data("second\x1b[?2026lafter");
    expect(events.output.mock.calls).toEqual([
      ["before", 1],
      ["\x1b[?2026hfirstsecond\x1b[?2026l", 2],
      ["after", 3],
    ]);
    runtime.terminate();
    expect(events.output).toHaveBeenCalledTimes(3);
  });

  it("coalesces a large Kimi redraw split over many chunks", () => {
    const { runtime, data, events } = createRuntime({ kind: "agent", provider: "kimi", args: [] });
    const body = "kimi-history-line\r\n".repeat(19_000);
    const transaction = `\x1b[?2026h\x1b[2J\x1b[H\x1b[3J${body}\x1b[?2026l`;
    for (let offset = 0; offset < transaction.length; offset += 1_013)
      data(transaction.slice(offset, offset + 1_013));
    expect(events.output.mock.calls).toEqual([[transaction, 1]]);
    runtime.terminate();
    expect(events.output).toHaveBeenCalledOnce();
  });

  it("flushes an incomplete transaction exactly once before resize", () => {
    const { runtime, data, events } = createRuntime();
    data("\x1b[?2026hpartial");
    expect(events.output).not.toHaveBeenCalled();
    runtime.resize(100, 30);
    data("after");
    runtime.terminate();
    expect(events.output.mock.calls).toEqual([
      ["\x1b[?2026hpartial", 1],
      ["after", 3],
    ]);
    expect(events.resize).toHaveBeenCalledWith(100, 30, 2);
  });

  it("flushes an incomplete transaction once on termination", () => {
    const { runtime, data, events } = createRuntime();
    data("\x1b[?2026hpartial");
    runtime.terminate();
    runtime.terminate();
    expect(events.output.mock.calls).toEqual([["\x1b[?2026hpartial", 1]]);
  });

  it("routes Codex history transformations through the same sequenced render stream", () => {
    const { runtime, data, events } = createRuntime({
      kind: "agent",
      provider: "codex",
      args: [],
      rows: 24,
    });
    const transaction = "\x1b[?2026h\x1b[1;20r\x1b[2S\x1b[r\x1b[19;1H\x1b[J\x1b[?2026l";
    data(transaction);
    expect(events.output.mock.calls[0]).toEqual([
      "\x1b[?2026h\x1b[r\x1b[999;1H\n\n\x1b[H\x1b[19;1H\x1b[J\x1b[?2026l",
      1,
    ]);
    runtime.resize(80, 20);
    data(transaction);
    expect(events.output.mock.calls[1]).toEqual([transaction, 3]);
  });

  it("reports shell OSC title and cwd without inferring Agent activity", () => {
    const { runtime, data, events } = createRuntime();
    const windows = process.platform === "win32";
    data(windows ? "\x1b]7;file:///C:/Users/dev/My%20" : "\x1b]7;file://host/Users/dev/My%20");
    data("Project\x1b");
    data("\\");
    data("\x1b]0;shell title\x07$ echo hi\r\n");
    runtime.write("\r");
    runtime.replaySemanticState();
    expect(events.cwd).toHaveBeenCalledWith(
      windows ? "C:\\Users\\dev\\My Project" : "/Users/dev/My Project",
    );
    expect(events.title).toHaveBeenCalledWith("shell title");
    expect(events.semantic).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex", "kimi", "cursor", "antigravity"] as const)(
    "forwards a session-level directory report from %s",
    (provider) => {
      const { data, events } = createRuntime({
        kind: "agent",
        provider,
        args: [],
        env: {
          ...process.env,
          CLAUDE_BIN: process.execPath,
          CODEX_BIN: process.execPath,
          KIMI_BIN: process.execPath,
          CURSOR_BIN: process.execPath,
          AGY_BIN: process.execPath,
        },
      });
      data("cd /tmp && ls\r\nWorking directory changed to: /tmp/wrong\r\n");
      expect(events.cwd).not.toHaveBeenCalled();
      data("\x1b]7;file:///C:/repos/new%20");
      data("project\x07");
      expect(events.cwd.mock.calls).toEqual([
        [process.platform === "win32" ? "C:\\repos\\new project" : "/C:/repos/new project"],
      ]);
    },
  );

  it("does not use Codex command input or rendered history to resolve file paths", () => {
    const { runtime, data, events } = createRuntime({ kind: "agent", provider: "codex", args: [] });
    runtime.write("/cd /tmp/project\r");
    data("\x1b[K\x1b[2m• \x1b[22mWorking directory changed to: /tmp/project\x1b[0m\x1b[r");
    expect(events.cwd).not.toHaveBeenCalled();
  });

  it("keeps semantic sequence monotonic including state replay", () => {
    const { runtime, data, events } = createRuntime({ kind: "agent", provider: "codex", args: [] });
    data("\x1b]9;needs your permission: Bash\x07");
    data("\x1b]9;needs your permission: Write\x07");
    runtime.replaySemanticState();
    expect(events.semantic.mock.calls.map(([state, seq]) => [state, seq])).toEqual([
      ["approval_wait", 1],
      ["approval_wait", 2],
      ["approval_wait", 3],
    ]);
  });

  it("keeps completion latched through redraws and starts on submitted input", () => {
    const { runtime, data, events, child } = createRuntime({
      kind: "agent",
      provider: "codex",
      args: [],
    });
    data("\x1b]0;⠧ dev-anywhere\x07");
    data("agent response\r\n");
    runtime.write("next prompt");
    expect(events.semantic).not.toHaveBeenCalled();
    runtime.write("\r");
    expect(events.semantic.mock.calls).toEqual([["working", 1, undefined]]);
    expect(child.write.mock.calls).toEqual([["next prompt"], ["\r"]]);
  });

  it("preserves an explicit hook approval through title redraws without repeating it", () => {
    const { runtime, data, events } = createRuntime({ kind: "agent", provider: "codex", args: [] });
    runtime.setApprovalWaiting(true);
    data("\x1b]0;[ ! ] Action Required | sample-app\x07");
    data("\x1b]0;[ . ] Action Required | sample-app\x07");
    data("ordinary redraw");
    expect(events.semantic.mock.calls.map(([state]) => state)).toEqual(["approval_wait"]);
    runtime.setApprovalWaiting(false);
    data("\x1b]0;sample-app\x07");
    expect(events.semantic.mock.calls.at(-1)?.[0]).toBe("turn_complete");
  });

  it("does not interpret pending Codex questions during output as an approval", () => {
    const { runtime, data, events } = createRuntime({ kind: "agent", provider: "codex", args: [] });
    runtime.write("\r");
    data("\x1b]0;[ ! ] Action Required | sample-app\x07");
    data("agent response continues");
    data("\x1b]0;[ . ] Action Required | sample-app\x07");
    expect(events.semantic.mock.calls.map(([state]) => state)).toEqual(["working"]);
    expect(events.title).toHaveBeenCalledWith("[ . ] Action Required | sample-app");
  });

  it("resolves a split Codex title through its thread without exposing the identifier as the session name", async () => {
    const read = vi.fn().mockResolvedValue(fixture.root);
    const { data, events } = createRuntime({
      kind: "agent",
      provider: "codex",
      args: [],
      codexDirectory: new CodexTerminalDirectory(read),
    });
    data("\x1b]0;project\x07");
    data("\x1b]2;project | 01a254a5-0180-");
    data("7652-8489-873e2...\x1b");
    data("\\");
    await vi.waitFor(() => expect(events.cwd).toHaveBeenCalledWith(fixture.root));
    expect(read).toHaveBeenCalledWith("01a254a5-0180-7652-8489-873e2", expect.any(AbortSignal));
    expect(events.title).not.toHaveBeenCalled();
  });

  it("resumes Codex through the native CLI without selecting a daemon or transport", async () => {
    const thread = "01a254a5-0180-7652-8489-873e20000001";
    const args = buildHostedPtyArgs("codex", thread);
    const { data, events } = createRuntime({
      kind: "agent",
      provider: "codex",
      args,
      codexDirectory: CodexTerminalDirectory.prepare(args, fixture.root, {
        HOME: fixture.root,
        USERPROFILE: fixture.root,
      }),
    });
    const launchArgs = spawnMock.mock.calls.at(-1)?.at(1);
    expect(launchArgs).toEqual(expect.arrayContaining(["resume", thread]));
    expect(launchArgs).not.toContain("--remote");
    expect(launchArgs).not.toContain("--no-daemon");
    expect(launchArgs).not.toContain("app-server");
    data("\x1b]0;~/project | 01a254a5-0180-");
    data("7652-8489-873e2...\x07");
    await vi.waitFor(() => expect(events.cwd).toHaveBeenCalledWith(join(fixture.root, "project")));
    expect(events.title).not.toHaveBeenCalled();
  });

  it("recognizes chunked text approval and releases it only on an answer", () => {
    const { runtime, data, events } = createRuntime({
      kind: "agent",
      provider: "claude",
      args: [],
    });
    data("Hook PreToolUse:Bash requires confirmation for this command.");
    data("\nDo you want to proceed?\n1. Yes\n2. No");
    data("\x1b]0;ordinary spinner\x07");
    expect(events.semantic.mock.calls.every(([state]) => state === "approval_wait")).toBe(true);
    runtime.write("y");
    expect(events.semantic.mock.calls.at(-1)?.[0]).toBe("working");
  });

  it("recognizes chunked Cursor text approval and releases it on Enter", () => {
    const { runtime, data, events } = createRuntime({
      kind: "agent",
      provider: "cursor",
      args: [],
    });
    data("Run this command?\nnpm test");
    data("\nRun (once) (y)\nWaiting for decision (y/n/p)...");
    data("\x1b]0;ordinary spinner\x07");
    expect(events.semantic.mock.calls.every(([state]) => state === "approval_wait")).toBe(true);
    runtime.write("\r");
    expect(events.semantic.mock.calls.at(-1)?.[0]).toBe("working");
  });

  it("completes idle working turns but does not clear pending hook approval", () => {
    vi.useFakeTimers();
    const { runtime, data, events } = createRuntime({ kind: "agent", provider: "kimi", args: [] });
    runtime.write("\r");
    data("response");
    runtime.setApprovalWaiting(true);
    vi.advanceTimersByTime(6_100);
    expect(events.semantic.mock.calls.map(([state]) => state)).toEqual(["working"]);
    runtime.setApprovalWaiting(false);
    data("continued response");
    vi.advanceTimersByTime(6_100);
    expect(events.semantic.mock.calls.map(([state]) => state)).toEqual([
      "working",
      "turn_complete",
    ]);
  });
});
