import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTerminalStdinFake, createTerminalStdoutFake } from "./test-fakes.js";

// 模拟 node-pty 的 IPty 接口
interface MockPty {
  write: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  onData: ReturnType<typeof vi.fn>;
  onExit: ReturnType<typeof vi.fn>;
  pid: number;
}

let mockPty: MockPty;
let onDataCallback: ((data: string) => void) | null = null;
let onExitCallback: ((e: { exitCode: number; signal?: number }) => void) | null = null;
let beforeSpawnReturn: (() => void) | null = null;

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => {
    mockPty = {
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn((cb: (data: string) => void) => {
        onDataCallback = cb;
        return { dispose: vi.fn() };
      }),
      onExit: vi.fn((cb: (e: { exitCode: number; signal?: number }) => void) => {
        onExitCallback = cb;
        return { dispose: vi.fn() };
      }),
      pid: 12345,
    };
    beforeSpawnReturn?.();
    return mockPty;
  }),
}));

describe("PtyManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    onDataCallback = null;
    onExitCallback = null;
    beforeSpawnReturn = null;
    delete process.env.INIT_CWD;
  });

  async function createManager(
    overrides: {
      providerId?: "claude" | "codex";
      providerArgs?: string[];
      providerEnv?: NodeJS.ProcessEnv;
      cwd?: string;
      tap?: (data: string) => void;
      onInput?: (data: string) => void;
      isTTY?: boolean;
      cols?: number;
      rows?: number;
      initialSize?: { cols: number; rows: number };
      onResize?: (cols: number, rows: number) => void;
      onSessionExit?: (code: number) => void;
    } = {},
  ) {
    const { PtyManager } = await import("#src/terminal/pty-manager.js");
    const pty = await import("node-pty");

    const stdin = createTerminalStdinFake(overrides.isTTY ?? true);
    const stdout = createTerminalStdoutFake(overrides.cols ?? 120, overrides.rows ?? 40);
    const tap = overrides.tap ?? vi.fn();
    const provider = {
      id: overrides.providerId ?? "claude",
      displayName: "Claude Code",
      capabilities: {
        supportsHooks: true,
        supportsSessionScopedConfig: true,
        supportsProjectScopedConfig: true,
        supportsGlobalSetup: true,
      },
      buildJsonCommand: vi.fn(),
      buildTerminalCommand: vi.fn(({ args }) => ({
        command: "claude",
        args,
        env: overrides.providerEnv ?? process.env,
      })),
    };

    const manager = new PtyManager({
      provider,
      providerArgs: overrides.providerArgs ?? [],
      cwd: overrides.cwd ?? "/tmp/project",
      initialSize: overrides.initialSize,
      tap,
      onInput: overrides.onInput,
      stdin,
      stdout,
      onResize: overrides.onResize,
      onSessionExit: overrides.onSessionExit,
    });

    return { manager, stdin, stdout, tap, pty, provider };
  }

  it("spawns claude with correct args and terminal dimensions", async () => {
    const { manager, pty } = await createManager({
      providerArgs: ["--help"],
      cols: 120,
      rows: 40,
    });

    manager.start();

    expect(pty.spawn).toHaveBeenCalledWith(
      expect.stringContaining("claude"),
      ["--help"],
      expect.objectContaining({ cols: 120, rows: 40, cwd: "/tmp/project" }),
    );
  });

  it("supplies a UTF-8 locale to a local macOS PTY without changing terminal preferences", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const env = Object.freeze({
      TERM: "screen",
      NO_COLOR: "1",
      CLICOLOR: "0",
      TERM_PROGRAM: "iTerm.app",
      TMUX: "/tmp/tmux",
    });
    const { manager, pty } = await createManager({ providerEnv: env });
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      manager.start();

      expect(pty.spawn).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ env: { ...env, LANG: "en_US.UTF-8" } }),
      );
      expect(env).not.toHaveProperty("LANG");
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
      manager.cleanup(0);
    }
  });

  it("omits unset variables passed to the PTY while retaining intentional empty values", async () => {
    const { manager, pty } = await createManager({
      providerEnv: {
        LANG: "en_US.UTF-8",
        DEV_ANYWHERE_DELEGATE_CONTEXT: undefined,
        KEEP_EMPTY: "",
      },
    });
    manager.start();
    try {
      expect(vi.mocked(pty.spawn).mock.lastCall?.[2]?.env).toStrictEqual({
        LANG: "en_US.UTF-8",
        KEEP_EMPTY: "",
      });
    } finally {
      manager.cleanup(0);
    }
  });

  it.each([
    ["win32", "x64", true],
    ["win32", "arm64", true],
    ["win32", "ia32", false],
    ["linux", "x64", false],
    ["darwin", "arm64", false],
  ] as const)(
    "selects the bundled ConPTY only for supported Windows local sessions (%s, %s)",
    async (platform, arch, useConptyDll) => {
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
      const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch")!;
      const { manager, pty } = await createManager();
      try {
        Object.defineProperty(process, "platform", { value: platform });
        Object.defineProperty(process, "arch", { value: arch });
        manager.start();

        const spawnOptions = vi.mocked(pty.spawn).mock.calls.at(-1)?.[2];
        if (useConptyDll) {
          expect(spawnOptions).toHaveProperty("useConptyDll", true);
        } else {
          expect(spawnOptions).not.toHaveProperty("useConptyDll");
        }
      } finally {
        Object.defineProperty(process, "platform", platformDescriptor);
        Object.defineProperty(process, "arch", archDescriptor);
        manager.cleanup(0);
      }
    },
  );

  it("spawns with initialSize and immediately reconciles a missed host resize", async () => {
    const onResize = vi.fn();
    const { manager, pty, stdout } = await createManager({
      cols: 100,
      rows: 30,
      initialSize: { cols: 100, rows: 30 },
      onResize,
    });
    // 模拟尺寸在 child spawn 后、stdout resize listener 挂载前发生改变。这个 resize
    // 事件无法被 PtyManager 收到，只能依靠 listener 挂载后的主动复读补偿。
    beforeSpawnReturn = () => {
      stdout.columns = 120;
      stdout.rows = 40;
    };

    manager.start();

    expect(pty.spawn).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cols: 100, rows: 30 }),
    );
    expect(mockPty.resize).toHaveBeenCalledTimes(1);
    expect(mockPty.resize).toHaveBeenCalledWith(120, 40);
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith(120, 40);
  });

  it("does not report a startup resize when initialSize still matches stdout", async () => {
    const onResize = vi.fn();
    const { manager } = await createManager({
      cols: 120,
      rows: 40,
      initialSize: { cols: 120, rows: 40 },
      onResize,
    });

    manager.start();

    expect(mockPty.resize).not.toHaveBeenCalled();
    expect(onResize).not.toHaveBeenCalled();
  });

  it("uses explicit session cwd instead of ambient process cwd", async () => {
    process.env.INIT_CWD = "/tmp/wrong-init-cwd";
    const { manager, pty } = await createManager({ cwd: "/tmp/right-session-cwd" });

    manager.start();

    expect(pty.spawn).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cwd: "/tmp/right-session-cwd" }),
    );
  });

  it("forwards stdin data to pty write", async () => {
    const { manager, stdin } = await createManager();

    manager.start();
    stdin.emit("data", Buffer.from("hello"));

    expect(mockPty.write).toHaveBeenCalledWith("hello");
  });

  it("reports local and remote input through the same callback", async () => {
    const onInput = vi.fn();
    const { manager, stdin } = await createManager({ onInput });

    manager.start();
    stdin.emit("data", Buffer.from("local\r"));
    manager.write("remote\r");

    expect(onInput.mock.calls).toEqual([["local\r"], ["remote\r"]]);
  });

  it("adapts remote LF only for Windows Codex while preserving local stdin and input callbacks", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      for (const [platform, providerId, expectedRemote] of [
        ["win32", "codex", "\x1b\r"],
        ["linux", "codex", "\n"],
        ["win32", "claude", "\n"],
      ] as const) {
        Object.defineProperty(process, "platform", { value: platform });
        const onInput = vi.fn();
        const { manager, stdin } = await createManager({ providerId, onInput });
        try {
          manager.start();
          stdin.emit("data", Buffer.from("\n"));
          manager.write("\n");

          expect(mockPty.write.mock.calls, `${platform}/${providerId}`).toEqual([
            ["\n"],
            [expectedRemote],
          ]);
          expect(onInput.mock.calls).toEqual([["\n"], ["\n"]]);
        } finally {
          manager.cleanup(0);
        }
      }
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
  });

  it("observes complete and split local Win32 key records before encoding remote Escape", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const keyRecord = "\x1b[88;45;120;1;0;1_";
    const escapeRecord = "\x1b[27;1;27;1;0;1_\x1b[27;1;27;0;0;1_";
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      for (const chunks of [[keyRecord], [keyRecord.slice(0, 8), keyRecord.slice(8)]]) {
        const { manager, stdin } = await createManager({ providerId: "codex" });
        try {
          manager.start();
          manager.write("\x1b");
          for (const chunk of chunks) stdin.emit("data", Buffer.from(chunk));
          manager.write("\x1b");

          expect(mockPty.write.mock.calls).toEqual([
            ["\x1b"],
            ...chunks.map((chunk) => [chunk]),
            [escapeRecord],
          ]);
        } finally {
          manager.cleanup(0);
        }
      }
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
  });

  it("writes remote byte samples to the child PTY unchanged", async () => {
    const { manager } = await createManager();

    manager.start();
    for (const [label, data] of [
      ["plain text", "abc"],
      ["enter", "\r"],
      ["backspace", "\x7f"],
      ["tab", "\t"],
      ["escape", "\x1b"],
      ["ctrl+c", "\x03"],
      ["arrow up", "\x1b[A"],
      ["arrow down", "\x1b[B"],
      ["arrow right", "\x1b[C"],
      ["arrow left", "\x1b[D"],
    ]) {
      manager.write(data);
      expect(mockPty.write, label).toHaveBeenCalledWith(data);
    }
  });

  it("forwards pty output to stdout and tap", async () => {
    const tap = vi.fn();
    const { manager, stdout } = await createManager({ tap });

    manager.start();
    expect(onDataCallback).not.toBeNull();
    onDataCallback!("test output");

    expect(stdout.write).toHaveBeenCalledWith("test output");
    expect(tap).toHaveBeenCalledWith("test output");
  });

  it("removes only fragmented program probes from the host and keeps raw replies off the input path", async () => {
    const tap = vi.fn();
    const onInput = vi.fn();
    const { manager, stdout } = await createManager({ tap, onInput });
    manager.start();
    const keep = "你好\x1b]10;?\x07\x1b]11;?\x1b\\\x1b]7501;state=working\x07";
    const input = "\x1b]7501;?\x07" + keep + "\x1b]7501;?\x1b\\";
    for (const char of input) onDataCallback!(char);
    expect(
      vi
        .mocked(stdout.write)
        .mock.calls.map(([data]) => data)
        .join(""),
    ).toBe(keep);
    expect(tap.mock.calls.map(([data]) => data).join("")).toBe(input);
    manager.writeRaw("\x1b]7501;?\x1b\\");
    expect(mockPty.write.mock.calls).toEqual([["\x1b]7501;?\x1b\\"]]);
    expect(onInput).not.toHaveBeenCalled();
    manager.cleanup(0);
  });

  it("debounces resize events", async () => {
    vi.useFakeTimers();

    const { manager, stdout } = await createManager({ cols: 100, rows: 30 });

    manager.start();

    // 连续触发 3 次 resize
    stdout.columns = 110;
    stdout.rows = 35;
    stdout.emit("resize");

    stdout.columns = 120;
    stdout.rows = 40;
    stdout.emit("resize");

    stdout.columns = 130;
    stdout.rows = 45;
    stdout.emit("resize");

    // 防抖窗口内不应调用 resize
    expect(mockPty.resize).not.toHaveBeenCalled();

    // 等待防抖时间
    vi.advanceTimersByTime(50);

    // 只调用一次，使用最终尺寸
    expect(mockPty.resize).toHaveBeenCalledTimes(1);
    expect(mockPty.resize).toHaveBeenCalledWith(130, 45);

    vi.useRealTimers();
  });

  it("ignores debounced resize events that keep the applied dimensions", async () => {
    vi.useFakeTimers();
    const onResize = vi.fn();
    const { manager, stdout } = await createManager({
      cols: 100,
      rows: 30,
      onResize,
    });

    manager.start();
    stdout.emit("resize");
    stdout.emit("resize");
    vi.advanceTimersByTime(50);

    expect(mockPty.resize).not.toHaveBeenCalled();
    expect(onResize).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("calls onSessionExit with child exit code instead of process.exit", async () => {
    const onSessionExit = vi.fn();
    const { manager, stdout } = await createManager({ onSessionExit });

    manager.start();
    expect(onExitCallback).not.toBeNull();
    onExitCallback!({ exitCode: 42, signal: 0 });

    expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining("\x1b[>4;0m"));
    expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining("\x1b[<u"));
    expect(onSessionExit).toHaveBeenCalledWith(42);
  });

  it("calls onSessionExit with 128+signal for signal-based exit", async () => {
    const onSessionExit = vi.fn();
    const { manager } = await createManager({ onSessionExit });

    manager.start();
    expect(onExitCallback).not.toBeNull();
    onExitCallback!({ exitCode: 0, signal: 2 });

    expect(onSessionExit).toHaveBeenCalledWith(130);
  });

  it("cleanup kills child, restores raw mode, and calls onSessionExit", async () => {
    const onSessionExit = vi.fn();
    const { manager, stdin, stdout } = await createManager({
      isTTY: true,
      onSessionExit,
    });

    manager.start();
    manager.cleanup(1);

    expect(stdin.setRawMode).toHaveBeenCalledWith(false);
    expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining("\x1b[>4;0m"));
    expect(stdout.write).toHaveBeenCalledWith(expect.stringContaining("\x1b[<u"));
    expect(mockPty.kill).toHaveBeenCalled();
    expect(onSessionExit).toHaveBeenCalledWith(1);
  });

  it("does not crash if onSessionExit is not provided", async () => {
    const { manager } = await createManager();

    manager.start();
    expect(onExitCallback).not.toBeNull();

    // 不传 onSessionExit 时触发退出不应抛异常
    expect(() => onExitCallback!({ exitCode: 0, signal: 0 })).not.toThrow();
  });

  it("does not register global process event handlers", async () => {
    const sigTermBefore = process.listenerCount("SIGTERM");
    const sigHupBefore = process.listenerCount("SIGHUP");
    const uncaughtBefore = process.listenerCount("uncaughtException");
    const unhandledBefore = process.listenerCount("unhandledRejection");

    const { manager } = await createManager();
    manager.start();

    expect(process.listenerCount("SIGTERM")).toBe(sigTermBefore);
    expect(process.listenerCount("SIGHUP")).toBe(sigHupBefore);
    expect(process.listenerCount("uncaughtException")).toBe(uncaughtBefore);
    expect(process.listenerCount("unhandledRejection")).toBe(unhandledBefore);
  });

  it("handles non-TTY stdin without setRawMode", async () => {
    const { manager, stdin } = await createManager({ isTTY: false });

    manager.start();

    expect(stdin.setRawMode).not.toHaveBeenCalled();
    expect(stdin.resume).toHaveBeenCalled();
  });
});
