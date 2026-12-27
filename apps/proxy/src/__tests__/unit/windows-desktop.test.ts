import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WindowsDesktopAdapter } from "#src/serve/remote-desktop/windows-adapter.js";
import { DesktopError } from "#src/serve/remote-desktop/adapter.js";
import { createDesktopAdapter } from "#src/serve/remote-desktop/platform.js";
import {
  hashAccessPassword,
  readWindowsAccess,
  verifyAccessPassword,
  type WindowsAccess,
} from "#src/serve/remote-desktop/windows-auth.js";
import type { WindowsDesktopTool } from "#src/serve/remote-desktop/windows-tool.js";
import { createWindowsDesktopCommand } from "#src/windows-desktop.js";

let root: string, path: string;
const adapters: WindowsDesktopAdapter[] = [];
const originalExitCode = process.exitCode;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "da-windows-desktop-"));
  path = join(root, "windows-desktop-auth.json");
});
afterEach(async () => {
  for (const adapter of adapters.splice(0)) adapter.dispose();
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function cli() {
  const io = {
    platform: "win32" as NodeJS.Platform,
    path,
    tool: {
      status: vi
        .fn<WindowsDesktopTool["status"]>()
        .mockResolvedValue({ username: "demo", state: "ready" }),
      dispose: vi.fn(),
      save: vi.fn((file: string, auth: WindowsAccess) => writeFile(file, JSON.stringify(auth))),
    },
    print: vi.fn(),
    read: vi.fn(async (_stdin: boolean, _keep: boolean) => "local fixture only"),
  };
  const run = async (...args: string[]) => {
    const cmd = createWindowsDesktopCommand(io);
    for (const sub of cmd.commands) sub.exitOverride().configureOutput({ writeErr: () => {} });
    await cmd.parseAsync(args, { from: "user" });
  };
  return { io, run };
}

describe("windows-desktop command", () => {
  it("uses only an explicit input stream or a hidden prompt and never prints the verifier", async () => {
    const { run, io } = cli();
    await run("enable", "--password-stdin");
    const auth = await readWindowsAccess(path);
    expect(io.read).toHaveBeenCalledWith(true, false);
    expect(await readFile(path, "utf8")).not.toContain("local fixture only");
    expect(await verifyAccessPassword("local fixture only", auth)).toBe(true);
    expect(await verifyAccessPassword("wrong", auth)).toBe(false);
    await run("status", "--json");
    expect(JSON.parse(io.print.mock.lastCall![0])).toMatchObject({
      console: "ready",
      enabled: true,
      hasAccessPassword: true,
      lockScreenControl: false,
      secureDesktopControl: false,
    });
    await run("password", "--status");
    for (const secret of [auth.password!.hash, auth.password!.salt, "local fixture only"])
      expect(JSON.stringify(io.print.mock.calls)).not.toContain(secret);
    await run("enable", "--no-password");
    expect((await readWindowsAccess(path)).password).toEqual(auth.password);
    await run("password", "--clear");
    expect((await readWindowsAccess(path)).password).toBeNull();
    await run("disable");
    expect((await readWindowsAccess(path)).enabled).toBe(false);
    expect(io.read).toHaveBeenCalledTimes(1);
  });
  it("never accepts command-line passwords or conflicting flags", async () => {
    const { run, io } = cli();
    for (const args of [
      ["password", "--password", "unsafe"],
      ["password", "--clear", "--stdin"],
      ["password", "--clear", "--status"],
      ["enable", "--password-stdin", "--no-password"],
      ["enable", "--password=unsafe"],
    ])
      await expect(run(...args)).rejects.toThrow();
    expect(io.read).not.toHaveBeenCalled();
    expect(io.tool.save).not.toHaveBeenCalled();
  });
  it("keeps invalid inline options out of CLI error output", async () => {
    const { io } = cli();
    const writeErr = vi.fn();
    const cmd = createWindowsDesktopCommand(io);
    for (const sub of cmd.commands) sub.exitOverride().configureOutput({ writeErr });
    await expect(
      cmd.parseAsync(["enable", "--password=example-invalid-inline"], { from: "user" }),
    ).rejects.toThrow();
    expect(writeErr).toHaveBeenCalled();
    expect(JSON.stringify(writeErr.mock.calls)).not.toContain("example-invalid-inline");
    expect(io.read).not.toHaveBeenCalled();
  });
  it("saves local policy, manages the LocalSystem service, and handles UAC cancel or locked precheck cleanly", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { run, io } = cli();
    const installService = vi.fn().mockResolvedValueOnce({ status: "locked" });
    const syncServiceAuth = vi.fn().mockResolvedValue("synced");
    const uninstallService = vi.fn().mockResolvedValue("uninstalled");
    Object.assign(io.tool, { installService, syncServiceAuth, uninstallService });

    await run("enable");
    expect((await readWindowsAccess(path)).password).toBeTruthy();
    expect(process.exitCode).toBe(1);
    expect(err.mock.lastCall![0]).toContain("访问口令已保存");
    expect(err.mock.lastCall![0]).toContain("已锁定");

    process.exitCode = 0;
    installService.mockResolvedValueOnce({ status: "cancelled" });
    await run("enable", "--no-password");
    expect(process.exitCode).toBe(1);
    expect(err.mock.lastCall![0]).toContain("已取消 UAC");

    process.exitCode = 0;
    installService.mockResolvedValueOnce({ status: "installed" });
    io.tool.status.mockResolvedValue({
      state: "locked",
      username: "owner",
      service: "running",
      serviceEnabled: true,
      serviceHasPassword: true,
      serviceConsole: "locked",
    });
    await run("enable", "--no-password");
    expect(process.exitCode).toBe(0);
    await run("status", "--json");
    expect(JSON.parse(io.print.mock.lastCall![0])).toMatchObject({
      enabled: true,
      console: "locked",
      hasAccessPassword: true,
      service: "running",
      lockScreenControl: true,
      secureDesktopControl: true,
    });
    await run("password", "--clear");
    expect(syncServiceAuth).toHaveBeenCalledTimes(1);
    await run("disable");
    expect(uninstallService).toHaveBeenCalledTimes(1);
  });
  it("rejects non-Windows invocations before reading credentials", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { run, io } = cli();
    io.platform = "darwin";
    await run("enable");
    expect(err.mock.lastCall![0]).toContain("仅适用于 Windows");
    expect(io.read).not.toHaveBeenCalled();
    expect(io.tool.save).not.toHaveBeenCalled();
  });
  it("rejects malformed or oversized policy and invalid Unicode passwords", async () => {
    for (const data of [
      "{}",
      "not-json",
      " ".repeat(4097),
      '{"enabled":true,"version":1,"password":null,"extra":"bad"}',
    ]) {
      await writeFile(path, data);
      await expect(readWindowsAccess(path)).rejects.toMatchObject({ code: "setup_required" });
    }
    for (const invalid of ["", "bad\nline", "a\0b", " ", "x".repeat(257), "\uD800"])
      await expect(hashAccessPassword(invalid)).rejects.toThrow();
  });
});

function fixture() {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    exitCode: null,
    kill: vi.fn(),
  });
  const tool = {
    worker: vi
      .fn<WindowsDesktopTool["worker"]>()
      .mockResolvedValue(proc as unknown as Awaited<ReturnType<WindowsDesktopTool["worker"]>>),
    status: vi
      .fn<WindowsDesktopTool["status"]>()
      .mockResolvedValue({ username: "owner", state: "ready" }),
    dispose: vi.fn(),
  };
  const adapter = new WindowsDesktopAdapter(tool, path);
  adapters.push(adapter);
  const packet = vi.fn(),
    event = vi.fn();
  const abort = new AbortController();
  const layout = {
    edge: 0,
    locked: false,
    sourceWidth: 1920,
    sourceHeight: 1080,
    activeDisplayId: "DISPLAY5",
    displays: [{ id: "DISPLAY5", width: 1920, height: 1080, label: "1", primary: true }],
  };
  const emit = (h: object, data = Buffer.alloc(0)) => {
    const header = Buffer.from(JSON.stringify({ ...h, bytes: data.length }) + "\n");
    proc.stdout.write(header.subarray(0, 2));
    proc.stdout.write(Buffer.concat([header.subarray(2), data]));
  };
  const sent: Record<string, unknown>[] = [];
  proc.stdin.on("data", (chunk) => {
    const cmd = JSON.parse(chunk.toString());
    sent.push(cmd);
    if (cmd.type === "open") emit({ type: "ready", ...layout });
    if (cmd.serial) emit({ type: "ack", serial: cmd.serial, ok: true });
  });
  const open = (
    method: "access_password" | "system_password" = "system_password",
    password = "fixture",
  ) => adapter.open({ method, username: "owner", password }, { packet, event }, abort.signal);
  return { adapter, proc, tool, packet, event, abort, layout, emit, sent, open };
}
describe("ordinary Windows desktop", () => {
  it("chooses the platform at the adapter boundary", () => {
    expect(createDesktopAdapter("win32").platform).toBe("win32");
    expect(createDesktopAdapter("darwin").platform).toBe("darwin");
  });
  it("distinguishes unavailable prerequisites and cancels before loading the helper", async () => {
    const { adapter, tool, abort, open } = fixture();
    tool.status
      .mockRejectedValueOnce(new DesktopError("compile_failed"))
      .mockRejectedValueOnce(new DesktopError("platform_unsupported"));
    expect(await adapter.probe()).toMatchObject({ platform: "win32", state: "missing_tools" });
    expect(await adapter.probe()).toMatchObject({
      platform: "win32",
      state: "platform_unsupported",
    });
    abort.abort();
    await expect(open()).rejects.toMatchObject({ code: "expired" });
    expect(tool.worker).not.toHaveBeenCalled();
  });
  it("advertises only configured methods and requires an ordinary unlocked console", async () => {
    const { adapter, tool } = fixture();
    expect(await adapter.probe()).toMatchObject({
      platform: "win32",
      authMethods: ["system_password"],
      state: "ready",
    });
    for (const state of ["locked", "inactive", "elevated", "unavailable"] as const) {
      tool.status.mockResolvedValue({ username: "owner", state });
      expect((await adapter.probe()).state).toBe("setup_required");
    }
    await writeFile(path, JSON.stringify({ version: 1, enabled: false, password: null }));
    await expect(
      adapter.open(
        { method: "system_password", username: "owner", password: "fixture" },
        { event: vi.fn(), packet: vi.fn() },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "setup_required" });
    expect(tool.worker).not.toHaveBeenCalled();
  });
  it("does not fall back to system credentials or pass access passwords to the child, and revokes a changed password", async () => {
    const { adapter, open, tool, sent, event, proc } = fixture();
    await writeFile(
      path,
      JSON.stringify({ version: 1, enabled: true, password: await hashAccessPassword("fixture") }),
    );
    expect((await adapter.probe()).authMethods).toEqual(["access_password", "system_password"]);
    await expect(open("access_password", "wrong")).rejects.toMatchObject({ code: "auth_failed" });
    expect(tool.worker).not.toHaveBeenCalled();
    await open("access_password");
    expect(sent).toEqual([{ type: "open", method: "access_password", edge: 0 }]);
    await writeFile(path, JSON.stringify({ version: 1, enabled: true, password: null }));
    await vi.waitFor(
      () => expect(event).toHaveBeenCalledWith({ kind: "closed", code: "expired" }),
      { timeout: 2000 },
    );
    expect(proc.stdin.writableEnded).toBe(true);
  });
  it("invalidates same-size surface changes, stale frames and old clipboard grants", async () => {
    const { open, emit, sent, packet, event, layout, abort, proc } = fixture();
    const capture = await open();
    expect(sent[0]).toMatchObject({
      type: "open",
      method: "system_password",
      username: "owner",
      password: "fixture",
    });
    expect(capture.preciseScroll).toBe(true);
    const settings = {
      maxHeight: 1080 as const,
      fps: 60,
      bitrate: 6000000,
      refineBitrate: 10000000,
    };
    capture.capture(settings);
    const h = { type: "frame", edge: 0, generation: 1, durationMs: 16, keyframe: true };
    emit(h, Buffer.from([1, 2]));
    expect(packet).toHaveBeenCalledTimes(1);
    await capture.clipboardSync!(1);
    emit({ type: "clipboard_text", edge: 0, syncId: 1 }, Buffer.from("test"));
    expect(event).toHaveBeenCalledWith({ kind: "clipboard_text", syncId: 1, text: "test" });
    emit({ type: "displays", ...layout, edge: 1 });
    expect(event.mock.lastCall![0]).toMatchObject({ kind: "displays" });
    emit(h, Buffer.from([3]));
    emit({ type: "clipboard_text", edge: 1, syncId: 1 }, Buffer.from("old"));
    expect(event).toHaveBeenCalledTimes(2);
    expect(packet).toHaveBeenCalledTimes(1);
    capture.capture(settings);
    emit({ ...h, edge: 1, generation: 3 }, Buffer.from([4]));
    expect(packet).toHaveBeenCalledTimes(2);
    expect(await capture.typeUnicode!("测试", () => false)).toBe(false);
    expect(await capture.typeUnicode!("测试", () => true)).toBe(true);
    capture.pause();
    emit({ ...h, edge: 1, generation: 3 }, Buffer.from([4]));
    expect(packet).toHaveBeenCalledTimes(2);
    abort.abort();
    expect(proc.stdin.writableEnded).toBe(true);
  });
  it("fails closed when the input desktop is lost or a native header is malformed", async () => {
    for (const broken of [false, true]) {
      const { open, proc, emit, event } = fixture();
      await open();
      if (broken) proc.stdout.write('{"bytes":99999999}\n');
      else emit({ type: "error", code: "locked" });
      expect(event.mock.lastCall![0]).toEqual({
        kind: "closed",
        code: broken ? "protocol" : "locked",
      });
      expect(proc.stdin.writableEnded).toBe(true);
    }
  });
  it("streams a locked Windows console via the LocalSystem service pipe and transitions cleanly on PIN unlock", async () => {
    const pipe = Object.assign(new PassThrough(), {
      destroy: vi.fn(),
    });
    const serverOut = new PassThrough();
    const sent: Record<string, unknown>[] = [];
    const layout = {
      edge: 0,
      locked: true,
      sourceWidth: 3840,
      sourceHeight: 2160,
      activeDisplayId: "DISPLAY5",
      displays: [{ id: "DISPLAY5", width: 3840, height: 2160, label: "显示器 1", primary: true }],
    };
    const emit = (h: object, data = Buffer.alloc(0)) => {
      const header = Buffer.from(JSON.stringify({ ...h, bytes: data.length }) + "\n");
      serverOut.push(Buffer.concat([header, data]));
    };
    const duplex = Object.assign(serverOut, {
      write: (chunk: Buffer, cb?: (err?: Error | null) => void) => {
        const cmd = JSON.parse(chunk.toString());
        sent.push(cmd);
        if (cmd.type === "open") emit({ type: "ready", ...layout });
        if (cmd.serial) emit({ type: "ack", serial: cmd.serial, ok: true });
        cb?.(null);
        return true;
      },
      end: () => pipe.end(),
      destroy: () => pipe.destroy(),
    });
    const tool = {
      worker: vi.fn(),
      status: vi.fn().mockResolvedValue({ username: "owner", state: "locked" }),
      probeService: vi.fn().mockResolvedValue({
        ok: true as const,
        service: "running" as const,
        enabled: true,
        hasAccessPassword: true,
        username: "LAPTOP\\owner",
        console: "locked" as const,
      }),
      openService: vi.fn().mockResolvedValue(duplex),
      dispose: vi.fn(),
    };
    const adapter = new WindowsDesktopAdapter(tool as unknown as WindowsDesktopTool, path);
    adapters.push(adapter);

    expect(await adapter.probe()).toEqual({
      kind: "probe",
      platform: "win32",
      username: "LAPTOP\\owner",
      authMethods: ["access_password", "system_password"],
      state: "ready",
    });

    const event = vi.fn();
    const packet = vi.fn();
    const capture = await adapter.open(
      { method: "access_password", username: "", password: "secret-pin-unlock-pass" },
      { event, packet },
      new AbortController().signal,
    );
    expect(tool.worker).not.toHaveBeenCalled();
    expect(sent[0]).toEqual({
      type: "open",
      method: "access_password",
      password: "secret-pin-unlock-pass",
      edge: 0,
    });
    expect(capture.locked).toBe(true);
    expect(await capture.clipboardSync!(1)).toBe(false);
    expect(await capture.selectDisplay!("DISPLAY5")).toBe(false);

    // Unlock transition (Winlogon -> Default):
    emit({ type: "lock", edge: 1, locked: false });
    expect(capture.locked).toBe(false);
    expect(event).toHaveBeenCalledWith({ kind: "lock", locked: false });
    expect(await capture.clipboardSync!(2)).toBe(true);
  });
  it("reports timeout rather than input_failed when a frozen worker stops acknowledging commands", async () => {
    vi.useFakeTimers();
    try {
      const { open, proc, emit, layout, event } = fixture();
      proc.stdin.removeAllListeners("data");
      proc.stdin.on("data", (chunk) => {
        const cmd = JSON.parse(chunk.toString());
        if (cmd.type === "open") emit({ type: "ready", ...layout });
      });
      const capture = await open();
      const pending = capture.input({ kind: "pointer", x: 0.5, y: 0.5, buttons: 0 });
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toBe(false);
      expect(event).toHaveBeenCalledWith({ kind: "closed", code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});
