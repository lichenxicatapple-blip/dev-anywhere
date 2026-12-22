import { createDecipheriv, createHash, getDiffieHellman } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MacUnicodeInput } from "#src/serve/remote-desktop/mac-unicode-input.js";
import { ardResponse, MacOsScreenSharingAdapter } from "#src/serve/remote-desktop/mac-helper.js";

// Exercise the cache hit without consulting the developer's toolchain or
// launching a screen-sharing connection on any test platform.
const native = vi.hoisted(() => ({
  execute: vi.fn(),
  spawn: vi.fn(),
  warn: vi.fn(),
  mkdtemp: vi.fn(),
  link: vi.fn(),
  rm: vi.fn(),
  unicodeCache: new Set<string>(),
  bridge: "fixture",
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
  mkdtemp: native.mkdtemp,
  link: native.link,
  rm: native.rm,
  mkdir: vi.fn(),
  chmod: vi.fn(),
  lstat: async (path: string) => {
    const input = path.endsWith("desktop-unicode-input");
    if (input && !native.unicodeCache.has(path))
      throw Object.assign(new Error(), { code: "ENOENT" });
    return {
      isDirectory: () => path.endsWith("remote-desktop") || /unicode-[a-f0-9]{64}$/u.test(path),
      isFile: () => input || /[a-f0-9]{64}$/u.test(path),
      uid: process.getuid?.(),
      mode: 0o700,
      size: 10,
    };
  },
}));

type Command = { serial: number; op: string; consoleUUID: string; text?: string };
function inputProcess(onCommand: (command: Command) => { ok: boolean; state: string } | undefined) {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
    exitCode: null,
    signalCode: null,
  });
  proc.kill.mockImplementation(() => {
    queueMicrotask(() => proc.emit("close"));
    return true;
  });
  proc.stdin.on("data", (chunk: Buffer) => {
    const message: Command = JSON.parse(chunk.toString());
    const reply = onCommand(message);
    if (reply) proc.stdout.write(JSON.stringify({ serial: message.serial, ...reply }) + "\n");
  });
  return proc;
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
    native.spawn.mockReturnValueOnce(refused).mockReturnValueOnce(granted);
    const input = new MacUnicodeInput(tool, "fixture-uuid", changed);
    input.resume();
    input.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.availability).toBe("permission_required");
    expect(calls).toEqual([{ op: "preflight", consoleUUID: "fixture-uuid", serial: 1 }]);
    await expect(input.type("未发送")).rejects.toThrow("permission_required");
    await expect(input.requestAccess()).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(8999);
    expect(native.spawn).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(refused.kill).toHaveBeenCalledWith("SIGTERM");
    expect(native.spawn).toHaveBeenCalledTimes(2);
    expect(input.availability).toBe("ready");
    expect(changed.mock.calls).toEqual([["permission_required"], ["ready"]]);
    expect(calls.filter((c) => c.op === "request")).toHaveLength(1);
    expect(calls.some((c) => c.text)).toBe(false);
    refused.stdout.write("stale\n");
    await expect(input.type("当前🙂")).resolves.toBe(true);
    expect(calls.at(-1)).toMatchObject({ op: "type", consoleUUID: "fixture-uuid", text: "当前🙂" });
    expect(native.spawn).toHaveBeenLastCalledWith(
      "/fixture/input",
      [],
      expect.objectContaining({ stdio: ["pipe", "pipe", "ignore"] }),
    );
    await vi.advanceTimersByTimeAsync(22000);
    const count = calls.length;
    await vi.advanceTimersByTimeAsync(90000);
    expect(calls).toHaveLength(count);
    input.pause();
    expect(granted.kill).toHaveBeenCalledOnce();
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
    native.spawn.mockReturnValueOnce(fake).mockReturnValueOnce(stalled).mockReturnValueOnce(next);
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
    expect(stalled.kill).toHaveBeenCalledOnce();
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
    native.spawn.mockReturnValueOnce(first).mockReturnValueOnce(next);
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
    expect(native.spawn).toHaveBeenCalledTimes(2);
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
    expect(native.spawn).not.toHaveBeenCalled();
    const calls: string[] = [];
    native.spawn.mockReturnValue(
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
    native.unicodeCache.clear();
    native.mkdtemp.mockImplementation(async (prefix: string) => prefix + "unique");
    native.link.mockImplementation(async (_temp: string, path: string) => {
      native.unicodeCache.add(path);
    });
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
  it("isolates v2 capture and clipboard records across helper lock edges", async () => {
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
    native.spawn
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          const peer = getDiffieHellman("modp14");
          record(
            { type: "challenge", generator: peer.getGenerator()[0] },
            Buffer.concat([peer.getPrime(), peer.generateKeys()]),
          );
          record({
            type: "ready",
            edge: 0,
            locked: false,
            utf8: true,
            consoleUUID: "same-console",
          });
        });
        return proc;
      })
      .mockReturnValueOnce(typingProc);
    try {
      const capture = await adapter.open(
        { username: "fixture", password: "sample" },
        { packet, event },
        new AbortController().signal,
        2,
      );
      expect(native.spawn.mock.calls[0]?.[1]).toEqual(["--desktop-v2"]);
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
        { type: "capture", generation: 1, edge: 0, hd: true, maxHeight: 1440, bitrate: 8_000_000 },
        { type: "clipboard_sync", syncId: 1, edge: 0, serial: 1 },
      ]);
      record({ type: "ack", serial: 1, ok: true });
      await expect(enabled).resolves.toBe(true);
      await vi.waitFor(() => expect(capture.unicodeInput).toBe("ready"));
      expect(native.spawn.mock.calls[1]?.[0]).toMatch(
        /unicode-[a-f0-9]{64}[/\\]desktop-unicode-input$/u,
      );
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
      expect(typingProc.kill).toHaveBeenCalledWith("SIGTERM");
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
      expect(native.warn).not.toHaveBeenCalled();
      capture.close();
    } finally {
      proc.emit("close");
      adapter.dispose();
    }
  });
  it("publishes a stable input binary once and reuses it across RFB source changes", async () => {
    async function run() {
      const adapter = new MacOsScreenSharingAdapter();
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stdio: [null, null, null, new PassThrough()],
        kill: vi.fn(),
        exitCode: null,
        signalCode: null,
      });
      native.spawn
        .mockImplementationOnce(() => {
          queueMicrotask(() => {
            const peer = getDiffieHellman("modp14");
            const payload = Buffer.concat([peer.getPrime(), peer.generateKeys()]);
            proc.stdout.write(
              JSON.stringify({
                type: "challenge",
                generator: peer.getGenerator()[0],
                bytes: payload.length,
              }) + "\n",
            );
            proc.stdout.write(payload);
            proc.stdout.write(
              JSON.stringify({
                type: "ready",
                edge: 0,
                locked: false,
                utf8: true,
                consoleUUID: "fixture-uuid",
                bytes: 0,
              }) + "\n",
            );
          });
          return proc;
        })
        .mockReturnValueOnce(inputProcess(() => ({ state: "ready", ok: true })));
      try {
        const capture = await adapter.open(
          { username: "fixture", password: "sample" },
          { packet: vi.fn(), event: vi.fn() },
          new AbortController().signal,
          2,
        );
        await vi.waitFor(() => expect(capture.unicodeInput).toBe("ready"));
        capture.close();
      } finally {
        proc.emit("close");
        adapter.dispose();
      }
    }
    await run();
    native.bridge = "changed source";
    await run();
    const paths = native.spawn.mock.calls.map(([path]) => path);
    expect(paths[0]).not.toEqual(paths[2]);
    expect(paths[1]).toEqual(paths[3]);
    expect(native.link).toHaveBeenCalledOnce();
    expect(native.link.mock.calls[0]?.[1]).toBe(paths[1]);
    const staging = native.mkdtemp.mock.calls[0]![0] + "unique";
    const compiles = native.execute.mock.calls.filter(([, args]) => args.includes("-o"));
    expect(compiles).toHaveLength(1);
    expect(compiles[0]![1].at(-1)).toMatch(/\.compile-unique[/\\]desktop-unicode-input$/u);
    expect(native.rm).toHaveBeenCalledWith(staging, { force: true, recursive: true });
  });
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
  it("frames the fixed-width UTF-8 fields and local public value for the test peer", () => {
    const fixture = getDiffieHellman("modp14");
    const prime = fixture.getPrime();
    const challenge = Buffer.concat([prime, fixture.generateKeys()]);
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
