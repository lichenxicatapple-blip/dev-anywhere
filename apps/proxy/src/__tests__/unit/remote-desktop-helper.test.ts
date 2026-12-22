import { createDecipheriv, createHash, getDiffieHellman } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ardResponse, MacOsScreenSharingAdapter } from "#src/serve/remote-desktop/mac-helper.js";

// Exercise the cache hit without consulting the developer's toolchain or
// launching a screen-sharing connection on any test platform.
const native = vi.hoisted(() => ({ execute: vi.fn(), spawn: vi.fn(), warn: vi.fn() }));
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
  readFile: async () => Buffer.from("fixture"),
  mkdir: vi.fn(),
  chmod: vi.fn(),
  lstat: async (path: string) => ({
    isDirectory: () => path.endsWith("remote-desktop"),
    isFile: () => /[a-f0-9]{64}$/u.test(path),
    uid: process.getuid?.(),
    mode: 0o700,
    size: 10,
  }),
}));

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
