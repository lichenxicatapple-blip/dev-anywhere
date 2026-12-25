import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WindowsDesktopTool } from "#src/serve/remote-desktop/windows-tool.js";

const { execute, spawn } = vi.hoisted(() => ({
  execute: vi.fn<(exe: string, args: string[]) => Promise<{ stdout: string }>>(),
  spawn: vi.fn(),
}));

vi.mock("node:child_process", async (original) => {
  const { promisify } = await import("node:util");
  return {
    ...(await original<typeof import("node:child_process")>()),
    spawn,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }),
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: (path: string) =>
      String(path).endsWith("csc.exe")
        ? Promise.resolve({ isFile: () => true, size: 42, mtimeMs: 1 })
        : fs.lstat(path),
  };
});

describe("Windows desktop compiler and process preflight", () => {
  let root: string;
  let tool: WindowsDesktopTool;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "da-desktop-build-"));
    vi.stubGlobal(
      "process",
      Object.create(process, {
        arch: { value: "x64" },
        platform: { value: "win32" },
      }),
    );
    tool = new WindowsDesktopTool(root);
    execute.mockReset();
    spawn.mockReset();
  });
  afterEach(async () => {
    tool.dispose();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });

  it.each(["inactive", "elevated"])(
    "refuses %s before touching any user-supplied executable",
    async (state) => {
      execute.mockResolvedValue({ stdout: state + "\r\n" });
      expect(await tool.status()).toMatchObject({ state });
      await expect(tool.worker(new AbortController().signal)).rejects.toMatchObject({
        code: "setup_required",
      });
      await expect(
        tool.save(join(root, "windows-desktop-auth.json"), {
          version: 1,
          enabled: false,
          password: null,
        }),
      ).rejects.toMatchObject({ code: "setup_required" });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(basename(execute.mock.calls[0][0])).toBe("powershell.exe");
      expect(spawn).not.toHaveBeenCalled();
      expect(await readdir(root)).toEqual([]);
    },
  );

  it("denies an indeterminate token and allows a later preflight to retry", async () => {
    execute
      .mockResolvedValueOnce({ stdout: "unknown" })
      .mockResolvedValueOnce({ stdout: "inactive" });
    await expect(tool.ensure()).rejects.toMatchObject({ code: "setup_required" });
    expect(await tool.status()).toMatchObject({ state: "inactive" });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("publishes only complete builds, shares a single build and validates the cache", async () => {
    const compile = vi.fn(async (args: string[]) => {
      const out = args.find((a) => a.startsWith("/out:"))!.slice(5);
      await writeFile(out, "MZ");
      return { stdout: "" };
    });
    execute.mockImplementation(async (exe, args) => {
      if (basename(exe) === "powershell.exe") return { stdout: "ready" };
      if (basename(exe) !== "csc.exe") throw new Error("unexpected command");
      return compile(args);
    });
    const [exe, again] = await Promise.all([tool.ensure(), tool.ensure()]);
    expect(exe).toBe(again);
    expect(basename(exe)).toMatch(/^[\da-f]{64}\.exe$/);
    expect(compile).toHaveBeenCalledTimes(1);
    const args = compile.mock.calls[0][0];
    expect(args).toEqual(expect.arrayContaining(["/platform:x64", "/unsafe", "/noconfig"]));
    expect(args.filter((arg) => arg.endsWith(".cs")).map((arg) => basename(arg))).toEqual([
      "Desktop.cs",
      "Worker.cs",
      "Capture.cs",
      "Dxgi.cs",
      "Media.cs",
      "Input.cs",
      "Clipboard.cs",
      "Service.cs",
    ]);
    expect(await readdir(root)).toEqual([basename(exe)]);
    tool.dispose();
    tool = new WindowsDesktopTool(root);
    expect(await tool.ensure()).toBe(exe);
    expect(compile).toHaveBeenCalledTimes(1);
    await writeFile(exe, "");
    tool.dispose();
    tool = new WindowsDesktopTool(root);
    await expect(tool.ensure()).rejects.toMatchObject({ code: "compile_failed" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("removes a compiler's partial output on failure", async () => {
    execute
      .mockResolvedValueOnce({ stdout: "ready" })
      .mockImplementationOnce(async (_exe, args) => {
        await writeFile(args.find((a) => a.startsWith("/out:"))!.slice(5), "incomplete");
        throw new Error("compiler failed");
      });
    await expect(tool.ensure()).rejects.toMatchObject({ code: "compile_failed" });
    expect(await readdir(root)).toEqual([]);
  });
});
