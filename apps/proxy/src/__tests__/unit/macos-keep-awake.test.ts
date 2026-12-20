import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMacKeepAwake } from "#src/common/macos-keep-awake.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    pid: 4096,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
}

describe("macOS AC keep-awake", () => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const defaults = {
    profileName: "default",
    relayUrl: "wss://relay.example.com",
    platform: "darwin",
    packagedRuntime: true,
    logger,
  } as const;
  let children: ReturnType<typeof fakeChild>[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("CI", undefined);
    vi.stubEnv("DEV_ANYWHERE_KEEP_AWAKE_ON_AC", undefined);
    children = [];
    vi.mocked(spawn).mockImplementation(() => {
      const child = fakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it.each([
    "ws://localhost:3100",
    "ws://LOCALHOST.:3100",
    "ws://127.18.6.32:3100",
    "ws://127.1",
    "ws://[::1]",
    "ws://[::ffff:127.0.0.1]",
  ])("does not hold an AC assertion for loopback %s by default", (relayUrl) => {
    expect(startMacKeepAwake({ ...defaults, relayUrl })).toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("defaults off for development, quick tunnels and test runners and never runs on other platforms", () => {
    startMacKeepAwake({ ...defaults, packagedRuntime: false });
    startMacKeepAwake({ ...defaults, profileName: "quick-tunnel" });
    startMacKeepAwake({ ...defaults, platform: "linux", keepAwakeOnAc: true });
    vi.stubEnv("CI", "true");
    startMacKeepAwake(defaults);
    vi.stubEnv("CI", undefined);
    vi.stubEnv("VITEST", "1");
    startMacKeepAwake(defaults);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["ws://192.168.1.2", "ws://[fd00::a]", "wss://127.example.net"])(
    "owns exactly one PID-bound AC assertion for %s",
    (relayUrl) => {
      const handle = startMacKeepAwake({ ...defaults, relayUrl });
      expect(spawn).toHaveBeenCalledExactlyOnceWith(
        "/usr/bin/caffeinate",
        ["-s", "-w", String(process.pid)],
        { stdio: "ignore", detached: false },
      );
      expect(children[0].unref).toHaveBeenCalledTimes(1);
      children[0].emit("spawn");
      handle?.dispose();
      handle?.dispose();
      expect(children[0].kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    },
  );

  it("prefers explicit environment values, warns and falls back for invalid ones", () => {
    startMacKeepAwake({ ...defaults, keepAwakeOnAc: false });
    vi.stubEnv("DEV_ANYWHERE_KEEP_AWAKE_ON_AC", "0");
    startMacKeepAwake({ ...defaults, keepAwakeOnAc: true });
    expect(spawn).not.toHaveBeenCalled();
    vi.stubEnv("DEV_ANYWHERE_KEEP_AWAKE_ON_AC", "true");
    startMacKeepAwake({ ...defaults, keepAwakeOnAc: false })?.dispose();
    expect(logger.info).toHaveBeenCalledWith({ enabled: true, source: "env" }, expect.any(String));
    vi.stubEnv("DEV_ANYWHERE_KEEP_AWAKE_ON_AC", "wrong");
    startMacKeepAwake({ ...defaults, keepAwakeOnAc: true, packagedRuntime: false })?.dispose();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith({ enabled: true, source: "file" }, expect.any(String));
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("tolerates missing or inaccessible binaries and does not retry them", () => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    startMacKeepAwake(defaults);
    startMacKeepAwake(defaults);
    children[0].emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }));
    children[0].emit("close", -2, null);
    vi.advanceTimersByTime(60_000);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("deduplicates error/close and caps retries at 1s, 5s and 30s", () => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error("resource shortage");
    });
    startMacKeepAwake(defaults);
    for (const [index, delay] of [1_000, 5_000, 30_000].entries()) {
      vi.advanceTimersByTime(delay - 1);
      expect(children).toHaveLength(index);
      vi.advanceTimersByTime(1);
      expect(children).toHaveLength(index + 1);
      children[index].emit("error", new Error("failed"));
      children[index].emit("close", 1, null);
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(4);
  });

  it("resets the retry budget after a stable run and cancels a pending retry on stop", () => {
    const handle = startMacKeepAwake(defaults);
    children[0].emit("close", 0, null);
    vi.advanceTimersByTime(1_000 + 10 * 60_000);
    children[1].emit("close", null, "SIGTERM");
    vi.advanceTimersByTime(1_000);
    expect(children).toHaveLength(3);
    children[2].emit("close", 1, null);
    handle?.dispose();
    vi.advanceTimersByTime(60_000);
    expect(children).toHaveLength(3);
    expect(children[2].kill).not.toHaveBeenCalled();
  });

  it("does not rearm or kill a successor on late events from a stopped daemon", () => {
    const previous = startMacKeepAwake(defaults);
    previous?.dispose();
    const next = startMacKeepAwake(defaults);
    children[0].emit("error", new Error("late"));
    children[0].emit("close", null, "SIGTERM");
    vi.advanceTimersByTime(60_000);
    expect(children).toHaveLength(2);
    expect(children[1].kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    next?.dispose();
    expect(children[1].kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });
});
