import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CodexTerminalDirectory,
  codexTitleThreadPrefix,
  readCodexTerminalCwd,
} from "#src/common/codex-terminal-directory.js";

const id = "01a254a5-0180-7652-8489-873e20000001";
const second = "01a254a5-0180-7652-8489-873e30000002";
const title = (id: string) => `project | ${id.slice(0, 29)}...`;

describe("Codex terminal directory", () => {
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
  ])("preserves explicit CLI routing and backend options (%s)", async (...args) => {
    expect(await CodexTerminalDirectory.prepare(args, process.cwd(), {})).toBeUndefined();
  });
});
