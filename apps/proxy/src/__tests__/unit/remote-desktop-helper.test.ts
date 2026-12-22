import { createDecipheriv, createHash, getDiffieHellman } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MacUnicodeInput } from "#src/serve/remote-desktop/mac-unicode-input.js";
import { ardResponse, MacOsScreenSharingAdapter } from "#src/serve/remote-desktop/mac-helper.js";

// Exercise the cache hit without consulting the developer's toolchain or
// launching a screen-sharing connection on any test platform.
const native = vi.hoisted(() => ({
  execute: vi.fn(),
  spawn: vi.fn(),
  warn: vi.fn(),
  launch: vi.fn(),
  install: vi.fn(),
  needsAquaBridge: vi.fn(),
  online: vi.fn(),
  aqua: vi.fn(),
  bridge: "fixture",
}));
vi.mock("#src/serve/remote-desktop/mac-aqua-launch.js", () => ({
  needsAquaBridge: native.needsAquaBridge,
  hasAquaSession: native.online,
  launchInAquaGui: native.aqua,
  toolEnv: { PATH: "/usr/bin:/bin", HOME: "/test" },
}));
vi.mock("#src/serve/remote-desktop/mac-aux-app.js", () => ({ installUnicodeAux: native.install }));
vi.mock("#src/serve/remote-desktop/mac-aux-channel.js", () => ({
  launchUnicodeAux: native.launch,
}));
vi.mock("#src/common/logger.js", () => ({ serviceLogger: { warn: native.warn } }));
vi.mock("node:child_process", async (original) => {
  const { promisify } = await import("node:util");
  return {
    ...(await original<typeof import("node:child_process")>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: native.execute }),
    spawn: native.spawn,
  };
});
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  readFile: async (file: string) =>
    Buffer.from(file.endsWith("rfb-vt-bridge.swift") ? native.bridge : "input source"),
  mkdir: vi.fn(),
  chmod: vi.fn(),
  lstat: async (path: string) => {
    return {
      isDirectory: () => path.endsWith("remote-desktop"),
      isFile: () => /[a-f0-9]{64}$/u.test(path),
      uid: process.getuid?.(),
      mode: 0o700,
      size: 10,
    };
  },
}));

// Node may omit leading zero bytes. RFB always sends two equal-width fields.
function fixtureChallenge(prime: Buffer, publicKey: Buffer) {
  return Buffer.concat([prime, Buffer.alloc(prime.length - publicKey.length), publicKey]);
}

type Command = { serial: number; op: string; consoleUUID: string; text?: string };
function inputProcess(onCommand: (command: Command) => { ok: boolean; state: string } | undefined) {
  return new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      const message: Command = JSON.parse(chunk.toString());
      const reply = onCommand(message);
      if (reply) this.push(JSON.stringify({ serial: message.serial, ...reply }) + "\n");
      done();
    },
  });
}

describe("private Unicode input process", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });
  it("only requests access explicitly, restarts only the input tool once and stops polling", async () => {
    const calls: Command[] = [];
    const tool = vi.fn(async () => "/fixture/input");
    const changed = vi.fn();
    const refused = inputProcess((c) => {
      calls.push(c);
      return { state: "permission_required", ok: true };
    });
    const granted = inputProcess((c) => {
      calls.push(c);
      return { state: "ready", ok: true };
    });
    native.launch.mockReturnValueOnce(refused).mockReturnValueOnce(granted);
    const input = new MacUnicodeInput(tool, "fixture-uuid", changed);
    input.resume();
    input.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.availability).toBe("permission_required");
    expect(calls).toEqual([{ op: "preflight", consoleUUID: "fixture-uuid", serial: 1 }]);
    await expect(input.type("未发送")).rejects.toThrow("permission_required");
    await expect(input.requestAccess()).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(8999);
    expect(native.launch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(refused.destroyed).toBe(true);
    expect(native.launch).toHaveBeenCalledTimes(2);
    expect(input.availability).toBe("ready");
    expect(changed.mock.calls).toEqual([["permission_required"], ["ready"]]);
    expect(calls.filter((c) => c.op === "request")).toHaveLength(1);
    expect(calls.some((c) => c.text)).toBe(false);
    refused.emit("data", "stale\n");
    await expect(input.type("当前🙂")).resolves.toBe(true);
    expect(calls.at(-1)).toMatchObject({ op: "type", consoleUUID: "fixture-uuid", text: "当前🙂" });
    expect(native.launch).toHaveBeenLastCalledWith("/fixture/input", expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(22000);
    const count = calls.length;
    await vi.advanceTimersByTimeAsync(90000);
    expect(calls).toHaveLength(count);
    input.pause();
    expect(granted.destroyed).toBe(true);
  });
  it("blocks after revocation or a timed out input and never replays it after resume", async () => {
    const commands: Command[] = [];
    const fake = inputProcess((c) => {
      commands.push(c);
      if (c.op === "type") return { state: "permission_required", ok: false };
      return { state: "ready", ok: true };
    });
    const stalled = inputProcess((c) => {
      commands.push(c);
      return c.op === "type" ? undefined : { state: "ready", ok: true };
    });
    const next = inputProcess((c) => {
      commands.push(c);
      return { state: "ready", ok: true };
    });
    native.launch.mockReturnValueOnce(fake).mockReturnValueOnce(stalled).mockReturnValueOnce(next);
    const input = new MacUnicodeInput(async () => "/fixture", "uuid", vi.fn());
    input.resume();
    await vi.advanceTimersByTimeAsync(0);
    await expect(input.type("拒绝")).rejects.toThrow("permission_required");
    expect(input.availability).toBe("permission_required");
    input.pause();
    input.resume();
    await vi.advanceTimersByTimeAsync(0);
    const attempt = expect(input.type("未确认")).rejects.toThrow("text_unsupported");
    await vi.advanceTimersByTimeAsync(2000);
    await attempt;
    expect(stalled.destroyed).toBe(true);
    input.pause();
    input.resume();
    await vi.advanceTimersByTimeAsync(30500);
    expect(commands.flatMap((c) => (c.text ? [c.text] : []))).toEqual(["拒绝", "未确认"]);
    expect(input.availability).toBe("ready");
    input.pause();
  });
  it("rechecks in a new process if the OS quits the tool after a request, without repeating the request", async () => {
    const calls: string[] = [];
    const first = inputProcess((c) => {
      calls.push(c.op);
      return { state: "permission_required", ok: true };
    });
    const next = inputProcess((c) => {
      calls.push(c.op);
      return { state: "ready", ok: true };
    });
    native.launch.mockReturnValueOnce(first).mockReturnValueOnce(next);
    const input = new MacUnicodeInput(async () => "/fixture", "uuid", vi.fn());
    input.resume();
    await vi.advanceTimersByTimeAsync(0);
    await input.requestAccess();
    first.emit("close");
    await vi.advanceTimersByTimeAsync(0);
    expect(input.availability).toBe("ready");
    expect(calls).toEqual(["preflight", "request", "preflight"]);
    next.emit("close");
    await vi.advanceTimersByTimeAsync(31000);
    expect(input.availability).toBe("unavailable");
    expect(native.launch).toHaveBeenCalledTimes(2);
    input.pause();
  });
  it("never starts from a late compile after pause and never auto-prompts on preflight", async () => {
    let resolve!: (file: string) => void;
    const compile = new Promise<string>((done) => {
      resolve = done;
    });
    const input = new MacUnicodeInput(() => compile, "uuid", vi.fn());
    input.resume();
    input.pause();
    resolve("/fixture");
    await vi.advanceTimersByTimeAsync(100);
    expect(native.launch).not.toHaveBeenCalled();
    const calls: string[] = [];
    native.launch.mockReturnValue(
      inputProcess((c) => {
        calls.push(c.op);
        return { state: "permission_required", ok: true };
      }),
    );
    input.resume();
    await vi.advanceTimersByTimeAsync(60000);
    expect(new Set(calls)).toEqual(new Set(["preflight"]));
    expect(calls.length).toBeLessThanOrEqual(21);
    expect(vi.getTimerCount()).toBe(0);
    input.pause();
  });
});

describe("desktop tool initialization", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const open = (adapter: MacOsScreenSharingAdapter, signal = new AbortController().signal) =>
    adapter.open(
      { username: "fixture", password: "sample" },
      { packet: vi.fn(), event: vi.fn() },
      signal,
    );
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    native.bridge = "fixture";
    native.needsAquaBridge.mockResolvedValue(false);
    native.online.mockResolvedValue(true);
    native.install.mockResolvedValue("/fixture/DEV Anywhere Aux.app");
    native.execute.mockImplementation(async (_file: string, args: string[]) => ({
      stdout: args[0] === "--probe" ? '{"type":"probe"}' : "fixture",
    }));
    native.spawn.mockImplementation(() => {
      throw new Error("fixture reached spawn");
    });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.resetAllMocks();
  });
  it("requires a live GUI for system-mode probe and checks again before sign-in", async () => {
    const adapter = new MacOsScreenSharingAdapter();
    native.needsAquaBridge.mockResolvedValue(true);
    native.online
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await expect(adapter.probe()).resolves.toMatchObject({ state: "desktop_login_required" });
    await expect(adapter.probe()).resolves.toMatchObject({ state: "ready" });
    const credentials = { username: "fixture", password: "sample" };
    await expect(
      adapter.open(credentials, { packet: vi.fn(), event: vi.fn() }, new AbortController().signal),
    ).rejects.toThrow("desktop_login_required");
    expect(credentials).toEqual({ username: "", password: "" });
    expect(native.online).toHaveBeenCalledTimes(3);
    expect(native.aqua).not.toHaveBeenCalled();
    expect(native.spawn).not.toHaveBeenCalled();
    adapter.dispose();
  });
  it("keeps the RFB probe failure if screen sharing itself is disabled", async () => {
    const adapter = new MacOsScreenSharingAdapter();
    native.needsAquaBridge.mockResolvedValue(true);
    native.execute.mockImplementation(async (_file, args) => {
      if (args[0] === "--probe") throw new Error("service unavailable");
      return { stdout: "fixture" };
    });
    await expect(adapter.probe()).resolves.toMatchObject({ state: "setup_required" });
    expect(native.online).not.toHaveBeenCalled();
    adapter.dispose();
  });

  it.skipIf(platform.value === "win32").each([1, 2, 3, 4, 5] as const)(
    "uses one private v%s socket for ARD, commands and media and retires its GUI label",
    async (version) => {
      const adapter = new MacOsScreenSharingAdapter();
      native.needsAquaBridge.mockResolvedValue(true);
      let socket: Socket | undefined;
      let file = "",
        nonce = "";
      const bootout = vi.fn(async () => {});
      native.aqua.mockImplementation(async ({ programArguments }) => {
        file = programArguments.at(-1);
        const boot = JSON.parse(readFileSync(file, "utf8"));
        nonce = boot.nonce;
        expect(boot.socketPath).toBe(dirname(file) + "/bridge.sock");
        expect(boot.parentPid).toBe(process.pid);
        expect(nonce).toMatch(/^[0-9a-f]{64}$/u);
        for (const path of [dirname(file), file, boot.socketPath]) {
          expect(statSync(path).mode & 0o777).toBe(path === dirname(file) ? 0o700 : 0o600);
        }
        socket = connect(boot.socketPath);
        socket.write(nonce.slice(0, 11));
        socket.write(nonce.slice(11) + "\n");
        return { bootout };
      });
      const credentials = { username: "fixture", password: "test-secret" };
      const packet = vi.fn(),
        event = vi.fn();
      const abort = new AbortController();
      const result = adapter.open(credentials, { packet, event }, abort.signal, version);
      try {
        await vi.waitFor(() => expect(socket).toBeDefined());
        const peer = socket!;
        const iterator = peer[Symbol.asyncIterator]();
        let pending = Buffer.alloc(0);
        const read = async (count: number) => {
          while (pending.length < count) {
            const data = await iterator.next();
            if (data.done) throw new Error("unexpected EOF");
            pending = Buffer.concat([pending, data.value]);
          }
          const part = pending.subarray(0, count);
          pending = pending.subarray(count);
          return part;
        };
        const line = async () => {
          let text = "";
          for (;;) {
            const b = (await read(1))[0];
            if (b === 10) return text;
            text += String.fromCharCode(b);
            expect(text.length).toBeLessThan(1024);
          }
        };
        expect(await line()).toBe("ready");
        expect(existsSync(dirname(file))).toBe(false);
        const options = native.aqua.mock.calls[0]![0];
        expect(options.programArguments).toEqual([
          expect.stringMatching(/[a-f0-9]{64}$/u),
          ...(version >= 2 ? ["--desktop-v2"] : []),
          ...(version >= 3 ? ["--desktop-v3"] : []),
          ...(version >= 5 ? ["--desktop-v5"] : []),
          "--bootstrap",
          file,
        ]);
        expect(JSON.stringify(options)).not.toContain(nonce);
        expect(JSON.stringify(options)).not.toContain("test-secret");
        expect(native.spawn).not.toHaveBeenCalled();
        const record = (header: object, body: Buffer = Buffer.alloc(0)) => {
          const line = JSON.stringify({ ...header, bytes: body.length }) + "\n";
          peer.write(line.slice(0, 6));
          peer.write(Buffer.concat([Buffer.from(line.slice(6)), body]));
        };
        const fixture = getDiffieHellman("modp14");
        const prime = fixture.getPrime();
        record(
          { type: "challenge", generator: fixture.getGenerator()[0] },
          fixtureChallenge(prime, fixture.generateKeys()),
        );
        expect(JSON.parse(await line())).toEqual({
          type: "challenge_response",
          bytes: 128 + prime.length,
        });
        const answer = await read(128 + prime.length);
        expect(answer.includes("test-secret")).toBe(false);
        expect(credentials).toEqual({ username: "", password: "" });
        record({
          type: "ready",
          locked: true,
          edge: 0,
          utf8: true,
          preciseScroll: true,
          displays: [],
          activeDisplayId: "all",
          sourceWidth: 1280,
          sourceHeight: 720,
        });
        const capture = await result;
        expect(capture.preciseScroll).toBe(version === 5);
        expect(bootout).not.toHaveBeenCalled();
        capture.capture(true);
        expect(JSON.parse(await line())).toMatchObject({ type: "capture", generation: 1, edge: 0 });
        const body = Buffer.from([0, 0, 0, 1, 101, 3]);
        record({ type: "frame", keyframe: true, generation: 1, durationMs: 16 }, body);
        await vi.waitFor(() =>
          expect(packet).toHaveBeenCalledWith(expect.objectContaining({ annexB: body })),
        );
        const release = capture.input({ kind: "release" });
        expect(JSON.parse(await line())).toMatchObject({
          type: "input",
          serial: 1,
          input: { kind: "release" },
        });
        record({ type: "ack", serial: 1, ok: true });
        await expect(release).resolves.toBe(true);
        if (version === 1) capture.close();
        else if (version === 2) abort.abort();
        else adapter.dispose();
        await vi.waitFor(() => expect(bootout).toHaveBeenCalledOnce());
        expect((await iterator.next()).done).toBe(true);
        expect(event.mock.calls).toHaveLength(version === 1 ? 0 : 1);
        capture.close();
        expect(bootout).toHaveBeenCalledOnce();
      } finally {
        socket?.destroy();
        adapter.dispose();
      }
    },
  );
  it.skipIf(platform.value === "win32")(
    "retires the Aqua job on disposal before authentication",
    async () => {
      native.needsAquaBridge.mockResolvedValue(true);
      const bootout = vi.fn(async () => {});
      let file = "";
      native.aqua.mockImplementation(async ({ programArguments }) => {
        file = programArguments.at(-1);
        return { bootout };
      });
      const adapter = new MacOsScreenSharingAdapter();
      const result = open(adapter);
      await vi.waitFor(() => expect(file).not.toBe(""));
      expect(existsSync(file)).toBe(true);
      adapter.dispose();
      await expect(result).rejects.toThrow("disconnected");
      expect(bootout).toHaveBeenCalledOnce();
      expect(existsSync(dirname(file))).toBe(false);
    },
  );
  it("opens from the on-disk cache after restart without requiring a probe, sharing the lookup", async () => {
    const adapter = new MacOsScreenSharingAdapter();
    const first = open(adapter);
    const probe = adapter.probe();
    await expect(first).rejects.toThrow("fixture reached spawn");
    await expect(probe).resolves.toMatchObject({ state: "ready" });
    const file = native.spawn.mock.calls[0]![0];
    expect(file).toMatch(/[a-f0-9]{64}$/u);
    expect(native.execute.mock.calls.map(([path]) => path)).toEqual([
      "/usr/bin/xcode-select",
      "/usr/bin/xcrun",
      "/usr/bin/swiftc",
      file,
    ]);
    expect(native.execute.mock.calls[2]![1]).toEqual(["--version"]);
    adapter.dispose();
  });
  it.each([2, 3, 5] as const)(
    "isolates v%s capture and clipboard records across helper lock edges",
    async (version) => {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stdio: [null, null, null, new PassThrough()],
        kill: vi.fn(),
        exitCode: null,
        signalCode: null,
      });
      const record = (header: object, bytes: Buffer = Buffer.alloc(0)) => {
        proc.stdout.write(JSON.stringify({ ...header, bytes: bytes.length }) + "\n");
        if (bytes.length) {
          proc.stdout.write(bytes.subarray(0, 1));
          proc.stdout.write(bytes.subarray(1));
        }
      };
      const typed: Command[] = [];
      const typingProc = inputProcess((c) => {
        typed.push(c);
        return { ok: true, state: "ready" };
      });
      const adapter = new MacOsScreenSharingAdapter();
      const packet = vi.fn(),
        event = vi.fn();
      native.spawn.mockImplementationOnce(() => {
        queueMicrotask(() => {
          const peer = getDiffieHellman("modp14");
          record(
            { type: "challenge", generator: peer.getGenerator()[0] },
            fixtureChallenge(peer.getPrime(), peer.generateKeys()),
          );
          record({
            type: "ready",
            edge: 0,
            locked: false,
            utf8: true,
            consoleUUID: "same-console",
            ...(version >= 3
              ? { displays: [], activeDisplayId: "all", sourceWidth: 1280, sourceHeight: 800 }
              : {}),
          });
        });
        return proc;
      });
      native.launch.mockResolvedValueOnce(typingProc);
      try {
        const capture = await adapter.open(
          { username: "fixture", password: "sample" },
          { packet, event },
          new AbortController().signal,
          version,
        );
        expect(native.spawn.mock.calls[0]?.[1]).toEqual([
          "--desktop-v2",
          ...(version >= 3 ? ["--desktop-v3"] : []),
          ...(version === 5 ? ["--desktop-v5"] : []),
        ]);
        expect(capture.preciseScroll).toBe(false);
        expect(capture.layout?.activeDisplayId).toBe(version >= 3 ? "all" : undefined);
        expect(capture).toMatchObject({ locked: false, utf8: true });
        capture.capture(true, {
          maxHeight: 1440,
          bitrate: 8_000_000,
          fps: 60,
          refineBitrate: 14_400_000,
        });
        const enabled = capture.clipboardSync!(1);
        const commands = proc.stdin
          .read()
          .toString()
          .trim()
          .split("\n")
          .map((s: string) => JSON.parse(s));
        expect(commands).toMatchObject([
          {
            type: "capture",
            generation: 1,
            edge: 0,
            hd: true,
            maxHeight: 1440,
            bitrate: 8_000_000,
          },
          { type: "clipboard_sync", syncId: 1, edge: 0, serial: 1 },
        ]);
        record({ type: "ack", serial: 1, ok: true });
        await expect(enabled).resolves.toBe(true);
        await vi.waitFor(() => expect(capture.unicodeInput).toBe("ready"));
        expect(native.launch.mock.calls[0]?.[0]).toBe("/fixture/DEV Anywhere Aux.app");
        const edit = capture.typeUnicode!("中文🙂", () => true);
        expect(JSON.parse(proc.stdin.read().toString())).toEqual({
          type: "prepare_unicode",
          edge: 0,
          serial: 2,
        });
        expect(typed.map((c) => c.op)).toEqual(["preflight"]);
        record({ type: "ack", serial: 2, ok: true });
        await expect(edit).resolves.toBe(true);
        expect(typed.at(-1)).toMatchObject({
          op: "type",
          text: "中文🙂",
          consoleUUID: "same-console",
        });
        const cancelled = capture.typeUnicode!("控制权已过期", () => false);
        expect(JSON.parse(proc.stdin.read().toString())).toEqual({
          type: "prepare_unicode",
          edge: 0,
          serial: 3,
        });
        record({ type: "ack", serial: 3, ok: true });
        await expect(cancelled).resolves.toBe(false);
        expect(typed).toHaveLength(2);
        const clip = { type: "clipboard_text", edge: 0, syncId: 1 };
        record(clip, Buffer.from("样例"));
        record({ type: "lock", edge: 1, locked: true });
        expect(capture.locked).toBe(true);
        expect(typingProc.destroyed).toBe(true);
        expect(capture.unicodeInput).toBe("unavailable");
        await expect(capture.typeUnicode!("lock", () => true)).resolves.toBe(false);
        expect(proc.kill).not.toHaveBeenCalled();
        const frame = { type: "frame", keyframe: true, durationMs: 16, generation: 1 };
        record(frame, Buffer.from([0, 0, 1, 101]));
        record(clip, Buffer.from("discard"));
        record({ ...clip, edge: 1 }, Buffer.from("discard"));
        record({ type: "lock", edge: 2, locked: false });
        record(clip, Buffer.from("discard"));
        expect(packet).not.toHaveBeenCalled();
        expect(event.mock.calls).toEqual([
          [{ kind: "unicode_input", unicodeInput: "ready" }],
          [{ kind: "clipboard_text", syncId: 1, text: "样例" }],
          [{ kind: "lock", locked: true }],
          [{ kind: "lock", locked: false }],
        ]);
        capture.capture(false);
        expect(JSON.parse(proc.stdin.read().toString())).toMatchObject({
          type: "capture",
          edge: 2,
          generation: 4,
        });
        record({ ...frame, generation: 4 }, Buffer.from([0, 0, 1, 101]));
        expect(packet).toHaveBeenCalledOnce();
        if (version >= 3) {
          const displays = [
            { id: "42", label: "显示器 1", primary: true, width: 640, height: 800 },
            { id: "7", label: "显示器 2", primary: false, width: 640, height: 800 },
          ];
          const next = { displays, sourceWidth: 640, sourceHeight: 800, activeDisplayId: "42" };
          record({ type: "displays", edge: 3, ...next });
          expect(capture.layout).toEqual(next);
          expect(event).toHaveBeenLastCalledWith({ kind: "displays", layout: next });
          record({ ...frame, generation: 4 }, Buffer.from([0, 0, 1, 101]));
          expect(packet).toHaveBeenCalledOnce();
          const selection = capture.selectDisplay!("7");
          const command = JSON.parse(proc.stdin.read().toString());
          expect(command).toMatchObject({ type: "select_display", displayId: "7", edge: 3 });
          record({ type: "displays", edge: 4, ...next, activeDisplayId: "7" });
          record({ type: "ack", serial: command.serial, ok: true });
          expect(await selection).toBe(true);
          expect(capture.layout?.activeDisplayId).toBe("7");
        }
        expect(native.warn).not.toHaveBeenCalled();
        const now = vi.spyOn(performance, "now").mockReturnValue(10_000);
        try {
          const reject = async (reason: string, op: "input" | "clipboard_sync") => {
            const writing =
              op === "input"
                ? capture.input({ kind: "key", down: true, keysym: 65 })
                : capture.clipboardSync!(null);
            const { serial } = JSON.parse(proc.stdin.read().toString());
            record({ type: "ack", serial, ok: false, reason, op: "untrusted" });
            if (version >= 3 && op === "input") await expect(writing).rejects.toThrow("busy");
            else await expect(writing).resolves.toBe(false);
          };
          await reject("deadline", "input");
          now.mockReturnValue(11_999);
          await reject("edge", "input");
          expect(native.warn).toHaveBeenCalledOnce();
          now.mockReturnValue(12_000);
          await reject("arbitrary content", "clipboard_sync");
          expect(native.warn.mock.calls).toEqual([
            [{ reason: "deadline", op: "input" }, "Remote desktop helper rejected input"],
            [{ reason: "invalid", op: "clipboard_sync" }, "Remote desktop helper rejected input"],
          ]);
        } finally {
          now.mockRestore();
        }
        capture.close();
      } finally {
        proc.emit("close");
        adapter.dispose();
      }
    },
  );
  it("reports a real toolchain failure and retries a new lookup after installation", async () => {
    const adapter = new MacOsScreenSharingAdapter();
    native.execute.mockRejectedValueOnce(new Error("missing tools"));
    await expect(open(adapter)).rejects.toThrow("missing_tools");
    expect(native.spawn).not.toHaveBeenCalled();
    await expect(open(adapter)).rejects.toThrow("fixture reached spawn");
    adapter.dispose();
  });
  it.each([
    ["encoder_unavailable", "encode", -12903, "encoder_unavailable", "encode", -12903],
    ["encoder_unavailable", "idr_timeout", 0, "encoder_unavailable", "idr_timeout", 0],
    ["unknown raw message", "untrusted stage", "raw text", "protocol", undefined, undefined],
    ["protocol", "packetize", 2 ** 31, "protocol", "packetize", undefined],
  ])(
    "only logs safe diagnostics for %s / %s",
    async (code, stage, osStatus, expectedCode, expectedStage, expectedStatus) => {
      const adapter = new MacOsScreenSharingAdapter();
      native.spawn.mockImplementationOnce(() => {
        const proc = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stdio: [null, null, null, new PassThrough()],
          kill: vi.fn(),
          exitCode: null,
          signalCode: null,
        });
        queueMicrotask(() => {
          const header = { type: "error", bytes: 0, code, stage, osStatus, text: "private" };
          proc.stdout.write(JSON.stringify(header) + "\n");
          proc.emit("close");
        });
        return proc;
      });
      await expect(open(adapter)).rejects.toThrow(expectedCode);
      expect(native.warn.mock.calls).toStrictEqual([
        [
          { code: expectedCode, stage: expectedStage, osStatus: expectedStatus },
          "Remote desktop helper failed",
        ],
      ]);
      adapter.dispose();
    },
  );
  it("never spawns after cancellation during initialization or on other platforms", async () => {
    const adapter = new MacOsScreenSharingAdapter();
    const abort = new AbortController();
    const pending = open(adapter, abort.signal);
    abort.abort();
    await expect(pending).rejects.toThrow("disconnected");
    Object.defineProperty(process, "platform", { value: "linux" });
    await expect(adapter.probe()).resolves.toMatchObject({ state: "platform_unsupported" });
    await expect(open(adapter)).rejects.toThrow("platform_unsupported");
    expect(native.spawn).not.toHaveBeenCalled();
    adapter.dispose();
  });
});

// The synthetic peer owns its own key and never opens a socket. Check that
// the one-shot helper payload interoperates with the ARD 30 record format.
describe("macOS desktop authentication record", () => {
  it("keeps the synthetic challenge fixed-width when the public field is short", () => {
    expect(fixtureChallenge(Buffer.from([1, 2, 3]), Buffer.from([4, 5]))).toEqual(
      Buffer.from([1, 2, 3, 0, 4, 5]),
    );
  });
  it("frames the fixed-width UTF-8 fields and local public value for the test peer", () => {
    const fixture = getDiffieHellman("modp14");
    const prime = fixture.getPrime();
    const challenge = fixtureChallenge(prime, fixture.generateKeys());
    const fields = { username: "fixture", password: "例".repeat(21) };
    const response = ardResponse(fields, fixture.getGenerator()[0]!, challenge);
    expect(response.length).toBe(128 + prime.length);
    expect(response.includes(Buffer.from(fields.password))).toBe(false);
    const shared = fixture.computeSecret(response.subarray(128));
    const key = createHash("md5").update(shared).digest();
    const reader = createDecipheriv("aes-128-ecb", key, null).setAutoPadding(false);
    const record = Buffer.concat([reader.update(response.subarray(0, 128)), reader.final()]);
    for (const [offset, value] of [
      [0, fields.username],
      [64, fields.password],
    ] as const) {
      const field = record.subarray(offset, offset + 64);
      expect(field.indexOf(0)).toBe(Buffer.byteLength(value));
      expect(field.toString("utf8", 0, field.indexOf(0))).toBe(value);
    }
  });
  it("rejects invalid or oversized fields instead of truncating passwords at an ARD boundary", () => {
    const challenge = Buffer.alloc(256);
    for (const password of ["", "a\0b", "😀".repeat(16)]) {
      expect(() => ardResponse({ username: "fixture", password }, 2, challenge)).toThrow(
        "auth_failed",
      );
    }
    expect(() =>
      ardResponse({ username: "fixture", password: "sample" }, 2, Buffer.alloc(1)),
    ).toThrow("unsupported_server");
  });
});
