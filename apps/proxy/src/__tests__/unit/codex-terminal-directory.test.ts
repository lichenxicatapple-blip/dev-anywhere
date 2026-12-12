import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CodexTerminalDirectory,
  codexTitleThreadPrefix,
  readCodexTerminalCwd,
} from "#src/common/codex-terminal-directory.js";
import { spawnCommand } from "#src/common/command-launch.js";

vi.mock("#src/common/command-launch.js", () => ({
  spawnCommand: vi.fn(() => {
    throw new Error("Unexpected Codex subprocess");
  }),
}));

const id = "01a254a5-0180-7652-8489-873e20000001";
const second = "01a254a5-0180-7652-8489-873e30000002";
const title = (id: string) => `project | ${id.slice(0, 29)}...`;

describe("Codex terminal directory", () => {
  it.each([[], ["resume", id], ["fork", id], ["-m", "model", "--", "prompt"]])(
    "leaves transport selection to Codex without starting or probing a server (case %#)",
    (...args) => {
      const observer = CodexTerminalDirectory.prepare(args, process.cwd(), {
        CODEX_BIN: process.execPath,
      });
      expect(spawnCommand).not.toHaveBeenCalled();
      expect(observer?.launchArgs(args)).toEqual([
        "-c",
        'tui.terminal_title=["current-dir","session-id"]',
        ...args,
      ]);
    },
  );

  it("tracks native /cd from complete title fields without needing a shared server", () => {
    const home = resolve("home");
    const read = vi.fn();
    const report = vi.fn();
    const observer = new CodexTerminalDirectory(read, home);
    observer.observeTitle("~/other", report);
    observer.observeTitle("Working directory changed to: /other", report);
    expect(report).not.toHaveBeenCalled();
    observer.observeTitle(`~ | ${id}`, report);
    observer.observeTitle(`~/my project | ${second.slice(0, 29)}...`, report);
    observer.observeTitle(`${resolve("other")} | ${second}`, report);
    expect(report.mock.calls).toEqual([[home], [join(home, "my project")], [resolve("other")]]);
    expect(read).not.toHaveBeenCalled();
  });

  it("does not report clipped or incomplete directories when there is no shared server", async () => {
    const read = vi.fn().mockRejectedValue(new Error("No control socket"));
    const report = vi.fn();
    const observer = new CodexTerminalDirectory(read);
    observer.observeTitle(`~/a-long-folder... | ${id}`, report);
    await Promise.resolve();
    expect(read).toHaveBeenCalledWith(id, expect.any(AbortSignal));
    expect(report).not.toHaveBeenCalled();
    observer.dispose();
  });

  it("does not change a custom execution server", () => {
    expect(
      CodexTerminalDirectory.prepare([], process.cwd(), {
        CODEX_EXEC_SERVER_URL: "wss://example.com",
      }),
    ).toBeUndefined();
  });

  it("accepts Codex's full and shortened thread fields on terminal titles", () => {
    expect(codexTitleThreadPrefix(title(id))).toBe(id.slice(0, 29));
    expect(codexTitleThreadPrefix(id)).toBe(id);
    expect(codexTitleThreadPrefix("Working directory changed to: /project")).toBeUndefined();
    expect(codexTitleThreadPrefix("project | 01a254a5...")).toBeUndefined();
  });

  it("checks every page for ambiguous matches before reading the thread", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ data: [id], nextCursor: "more" })
      .mockResolvedValueOnce({ data: [id.slice(0, -1) + "2"] });
    expect(await readCodexTerminalCwd(request, id.slice(0, 29))).toBeUndefined();
    expect(request.mock.calls.map(([op]) => op)).toEqual([
      "thread/loaded/list",
      "thread/loaded/list",
    ]);
  });

  it("reads the matched loaded thread without fetching conversation turns", async () => {
    const cwd = resolve("project");
    const request = vi
      .fn()
      .mockResolvedValueOnce({ data: [second], nextCursor: "more" })
      .mockResolvedValueOnce({ data: [id] })
      .mockResolvedValueOnce({ thread: { id, cwd } });
    expect(await readCodexTerminalCwd(request, id.slice(0, 29))).toBe(cwd);
    expect(request).toHaveBeenLastCalledWith("thread/read", { threadId: id, includeTurns: false });
  });

  it("ignores stale reads when the user switches threads or closes the terminal", async () => {
    let finishFirst!: (cwd: string) => void;
    let finishLast!: (cwd: string) => void;
    const read = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockResolvedValueOnce("/new")
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishLast = resolve;
          }),
      );
    const observer = new CodexTerminalDirectory(read);
    const report = vi.fn();
    observer.observeTitle(title(id), report);
    observer.observeTitle(title(second), report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith("/new"));
    finishFirst("/old");
    observer.observeTitle(title(id), report);
    observer.dispose();
    finishLast("/late");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(report.mock.calls).toEqual([["/new"]]);
  });

  it.each([
    ["--no-daemon"],
    ["--remote", "unix:///other"],
    ["--add-dir", "/extra"],
    ["app-server"],
    ["-c", 'model_provider="other"'],
  ])("preserves explicit CLI routing and backend options (%s)", (...args) => {
    expect(CodexTerminalDirectory.prepare(args, process.cwd(), {})).toBeUndefined();
  });
});
