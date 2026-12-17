import { describe, expect, it, vi } from "vitest";
import { IosSimulatorAdapter, type ExecFileRunner } from "#src/serve/device-preview/ios-adapter.js";
import type { IdbSession } from "#src/serve/device-preview/ios-idb.js";

const UDID = "C1D764B8-79ED-4C88-84CA-43131CF8191C";
const SHUTDOWN = "144A7034-667E-4367-A54A-F8FB8F11CCF7";
const DEVICE = {
  name: "iPhone 18 Pro",
  deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro",
  udid: UDID.toLowerCase(),
  state: "Booted",
  isAvailable: true,
};

const inventory = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
      DEVICE,
      { ...DEVICE, udid: UDID },
      { ...DEVICE, state: "Shutdown", udid: SHUTDOWN },
      { ...DEVICE, udid: "invalid" },
    ],
    "com.apple.CoreSimulator.SimRuntime.tvOS-27-2": [
      { ...DEVICE, udid: "34B27C35-6828-4D22-B80E-9AB0AA3F2AE8" },
    ],
  },
});

const display = `Connected Screens:
    (1) LCD:
        Device Name: primary
        Pixel Size: {1206, 2622}
        Preferred UI Scale: 3
        UI Orientation: Landscape Left
    (2) TVOut:
        Device Name: secondary
        Pixel Size: {720, 480}
        Preferred UI Scale: 1
        UI Orientation: Portrait
`;

function fakeSession() {
  return {
    describe: vi.fn<IdbSession["describe"]>(async () => ({
      portraitPointSize: { width: 402, height: 874 },
      orientation: "portrait",
    })),
    frames: vi.fn<IdbSession["frames"]>(async function* () {
      yield Buffer.from("first frame");
      yield Buffer.from("second frame");
    }),
    configureVideo: vi.fn<IdbSession["configureVideo"]>(),
    requestKeyframe: vi.fn(),
    touch: vi.fn<IdbSession["touch"]>(),
    releaseTouch: vi.fn<IdbSession["releaseTouch"]>(),
    home: vi.fn<IdbSession["home"]>(),
    rotate: vi.fn<IdbSession["rotate"]>(),
    paste: vi.fn<IdbSession["paste"]>(),
    close: vi.fn<IdbSession["close"]>(),
  } satisfies IdbSession;
}

function fixture() {
  const session = fakeSession();
  const open = vi.fn(async () => session);
  const ensure = vi.fn(async () => "/cache/idb_companion");
  const xcrun = vi.fn<ExecFileRunner>(async (_cmd, args) => ({
    stdout:
      args[0] === "xcodebuild"
        ? "Xcode 27.2\nBuild version 19X1"
        : args[1] === "list"
          ? inventory
          : display,
    stderr: "",
  }));
  const host = vi.fn(() => true);
  const adapter = new IosSimulatorAdapter({
    env: { PATH: "/tools" },
    xcrunCommand: "/usr/bin/xcrun",
    supportsHost: host,
    execFile: xcrun,
    openSession: open,
    ensureCompanion: ensure,
  });
  return { adapter, session, open, ensure, xcrun, host };
}

describe("iOS simulator discovery and control", () => {
  it("shuts down only the discovered, booted UDID without invoking the preview helper", async () => {
    const { adapter, xcrun, ensure, open } = fixture();
    await expect(adapter.shutdownDevice(UDID)).rejects.toThrow("没有运行");
    await adapter.discoverDevices();
    await expect(adapter.shutdownDevice("all")).rejects.toThrow();
    await expect(adapter.shutdownDevice(SHUTDOWN)).rejects.toThrow("没有运行");
    await adapter.shutdownDevice(UDID.toLowerCase());
    await expect(adapter.shutdownDevice(UDID)).rejects.toThrow("没有运行");
    expect(xcrun.mock.calls.map(([, args]) => args).filter((a) => a[1] === "shutdown")).toEqual([
      ["simctl", "shutdown", UDID],
    ]);
    expect(ensure).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
  it("discovers available iOS simulators and their primary displays without preparing any helper", async () => {
    const { adapter, xcrun, ensure, open } = fixture();
    expect(await adapter.inspectCapability()).toMatchObject({
      supported: true,
      available: true,
      interactive: true,
      command: "idb_companion",
    });
    const devices = await adapter.discoverDevices();
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({
      udid: UDID,
      model: "iPhone 18 Pro",
      booted: true,
      interactive: true,
      logicalPointSize: { width: 874, height: 402 },
      orientation: "landscape-right",
    });
    expect(devices[1]).toMatchObject({ udid: SHUTDOWN, booted: false, interactive: false });
    expect(xcrun.mock.calls.map(([, args]) => args)).toEqual([
      ["xcodebuild", "-version"],
      ["simctl", "list", "devices", "available", "--json"],
      ["simctl", "io", UDID, "enumerate"],
    ]);
    await expect(adapter.streamVideo({ udid: SHUTDOWN }).next()).rejects.toThrow("没有运行");
    expect(ensure).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("requires a supported host and selected Xcode", async () => {
    const { adapter, xcrun, ensure, host } = fixture();
    host.mockReturnValueOnce(false);
    expect(await adapter.inspectCapability()).toMatchObject({ supported: false, available: false });
    expect(xcrun).not.toHaveBeenCalled();
    xcrun.mockResolvedValueOnce({ stdout: "Xcode 16.4", stderr: "" });
    expect(await adapter.inspectCapability()).toMatchObject({
      supported: true,
      available: false,
      error: expect.stringContaining("Xcode 26"),
    });
    xcrun.mockRejectedValueOnce(new Error("Command Line Tools"));
    expect(await adapter.inspectCapability()).toMatchObject({
      supported: true,
      available: false,
      interactive: false,
    });
    expect(ensure).not.toHaveBeenCalled();
  });

  it("validates the simulator inventory and defers missing geometry to the companion", async () => {
    const { adapter, xcrun } = fixture();
    xcrun.mockResolvedValueOnce({ stdout: "{}", stderr: "" });
    await expect(adapter.discoverDevices()).rejects.toThrow("missing devices");
    xcrun
      .mockResolvedValueOnce({ stdout: inventory, stderr: "" })
      .mockRejectedValueOnce(new Error("no display data"));
    const [target] = await adapter.discoverDevices();
    expect(target).toMatchObject({ udid: UDID, interactive: true });
    expect(target).not.toHaveProperty("logicalPointSize");
    const frames = adapter.streamVideo({ udid: UDID });
    await frames.next();
    expect((await adapter.discoverDevices())[0]?.logicalPointSize).toEqual({
      width: 402,
      height: 874,
    });
    await frames.return(undefined);
  });

  it("uses a single companion for video, gestures, text, Home and orientation", async () => {
    const { adapter, ensure, open, session } = fixture();
    await adapter.discoverDevices();
    const lease = new AbortController().signal;
    const frames = adapter.streamVideo({ udid: UDID.toLowerCase() });
    await expect(frames.next()).resolves.toMatchObject({ value: Buffer.from("first frame") });
    expect(session.describe).toHaveBeenCalledWith("landscape-right");
    expect(ensure).toHaveBeenCalledExactlyOnceWith({ PATH: "/tools" });
    expect(open).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        command: "/cache/idb_companion",
        udid: UDID,
        xcrunCommand: "/usr/bin/xcrun",
        signal: expect.any(AbortSignal),
      }),
    );
    await expect(adapter.streamVideo({ udid: UDID }).next()).rejects.toThrow("已在采集");
    await adapter.sendInput(
      UDID,
      { type: "touch", phase: "down", x: 0.25, y: 0.5 },
      { signal: lease },
    );
    await adapter.sendInput(
      UDID,
      { type: "touch", phase: "move", x: 0.5, y: 0.5 },
      { signal: lease },
    );
    await adapter.sendInput(UDID, { type: "touch", phase: "up", x: 1, y: 1 }, { signal: lease });
    expect(session.touch.mock.calls).toEqual([
      ["down", 100.5, 437, lease],
      ["move", 201, 437, lease],
      ["up", 401, 873, lease],
    ]);
    await adapter.releaseTouch(UDID);
    expect(session.releaseTouch).toHaveBeenCalledOnce();
    await adapter.sendInput(
      UDID,
      { type: "orientation", orientation: "landscape-right" },
      { signal: lease },
    );
    expect(session.rotate).toHaveBeenCalledWith("landscape-right", lease);
    adapter.updateFrameSize(UDID, 720, 331);
    expect((await adapter.discoverDevices())[0]?.logicalPointSize).toEqual({
      width: 874,
      height: 402,
    });
    await adapter.sendInput(
      UDID,
      { type: "touch", phase: "down", x: 1, y: 0.5 },
      { signal: lease },
    );
    expect(session.touch).toHaveBeenLastCalledWith("down", 873, 201, lease);
    // An app that ignores a requested rotation still expects points in its visible landscape UI.
    await adapter.sendInput(UDID, { type: "orientation", orientation: "portrait-upside-down" });
    await adapter.sendInput(
      UDID,
      { type: "touch", phase: "up", x: 0.5, y: 0.5 },
      { signal: lease },
    );
    expect(session.touch).toHaveBeenLastCalledWith("up", 437, 201, lease);
    await adapter.sendInput(UDID, { type: "text", text: "你好\n👋" }, { signal: lease });
    await adapter.sendInput(UDID, { type: "home" }, { signal: lease });
    await adapter.setCaptureProfile(UDID, { fps: 30, tier: "smooth" });
    expect(session.paste).toHaveBeenCalledWith("你好\n👋", lease);
    expect(session.home).toHaveBeenCalledWith(lease);
    expect(session.configureVideo).toHaveBeenCalledWith({ fps: 30, tier: "smooth" });
    await frames.return(undefined);
    expect(session.close).toHaveBeenCalledOnce();
    await expect(adapter.sendInput(UDID, { type: "home" })).rejects.toThrow("尚未连接");
    expect(open).toHaveBeenCalledOnce();
  });

  it("shares the HID connection across codecs without discarding duplicate H.264 packets", async () => {
    const { adapter, open, session } = fixture();
    await adapter.discoverDevices();
    session.frames.mockImplementation(async function* (_signal, format) {
      yield Buffer.from(format!);
      yield Buffer.from(format!);
    });
    const profile = { fps: 60, tier: "auto" } as const;
    const h264 = adapter.streamVideo({ udid: UDID, profile, format: "h264_annex_b" });
    const jpeg = adapter.streamVideo({ udid: UDID, profile, format: "jpeg" });
    expect((await h264.next()).value?.toString()).toBe("h264_annex_b");
    expect((await jpeg.next()).value?.toString()).toBe("jpeg");
    expect((await h264.next()).value?.toString()).toBe("h264_annex_b");
    expect(open).toHaveBeenCalledOnce();
    expect(session.configureVideo).toHaveBeenCalledExactlyOnceWith(profile);
    adapter.requestKeyframe(UDID);
    expect(session.requestKeyframe).toHaveBeenCalledOnce();
    await jpeg.return(undefined);
    expect(session.close).not.toHaveBeenCalled();
    await adapter.setCaptureProfile(UDID, { fps: 60, tier: "hd" });
    await adapter.sendInput(UDID, { type: "home" });
    expect(session.home).toHaveBeenCalledOnce();
    await h264.return(undefined);
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("merges a higher rate requested during startup before opening the first subscription", async () => {
    const { adapter, session } = fixture();
    await adapter.discoverDevices();
    const frames = adapter.streamVideo({ udid: UDID, profile: { fps: 30, tier: "smooth" } });
    const first = frames.next();
    await adapter.setCaptureProfile(UDID, { fps: 60, tier: "smooth" });
    await first;
    expect(session.configureVideo.mock.calls).toEqual([[{ fps: 60, tier: "smooth" }]]);
    expect(session.configureVideo.mock.invocationCallOrder[0]).toBeLessThan(
      session.frames.mock.invocationCallOrder[0],
    );
    await frames.return(undefined);
  });

  it("skips duplicate JPEGs at high FPS but refreshes unchanged pixels for a new orientation", async () => {
    const { adapter, session } = fixture();
    await adapter.discoverDevices();
    session.frames.mockImplementation(async function* () {
      for (const frame of ["initial", "static", "static", "changed", "changed"]) {
        yield Buffer.from(frame);
      }
    });
    const frames = adapter.streamVideo({ udid: UDID });
    expect((await frames.next()).value?.toString()).toBe("initial");
    await adapter.setCaptureProfile(UDID, { fps: 30, tier: "smooth" });
    expect((await frames.next()).value?.toString()).toBe("static");
    expect((await frames.next()).value?.toString()).toBe("changed");
    await adapter.sendInput(UDID, { type: "orientation", orientation: "landscape-left" });
    expect((await frames.next()).value?.toString()).toBe("changed");
    await frames.return(undefined);
  });

  it("releases a native contact if the host rotates an active display", async () => {
    const { adapter, session } = fixture();
    await adapter.discoverDevices();
    const frames = adapter.streamVideo({ udid: UDID });
    await frames.next();
    Object.assign(session, { touchActive: true });
    session.releaseTouch.mockResolvedValue(undefined);
    adapter.updateFrameSize(UDID, 402, 874);
    adapter.updateFrameSize(UDID, 402, 874);
    expect(session.releaseTouch).not.toHaveBeenCalled();
    adapter.updateFrameSize(UDID, 874, 402);
    expect(session.releaseTouch).toHaveBeenCalledOnce();
    await frames.return(undefined);
  });

  it("holds the first tap through the visible rotation, including a handover during the transition", async () => {
    const { adapter, session } = fixture();
    await adapter.discoverDevices();
    const frames = adapter.streamVideo({ udid: UDID });
    await frames.next();
    adapter.updateFrameSize(UDID, 402, 874);
    const lease = new AbortController();
    const rotating = adapter.sendInput(
      UDID,
      { type: "orientation", orientation: "landscape-left" },
      { signal: lease.signal },
    );
    await vi.waitFor(() => expect(session.rotate).toHaveBeenCalledOnce());
    lease.abort();
    await expect(rotating).rejects.toThrow();
    const tap = adapter.sendInput(UDID, { type: "touch", phase: "down", x: 0.5, y: 0.5 });
    adapter.updateFrameSize(UDID, 874, 402);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(session.touch).not.toHaveBeenCalled();
    await tap;
    expect(session.touch).toHaveBeenCalledExactlyOnceWith("down", 437, 201, undefined);
    await frames.return(undefined);
  });

  it("rejects invalid coordinates and input from a revoked controller", async () => {
    const { adapter, session } = fixture();
    await adapter.discoverDevices();
    const frames = adapter.streamVideo({ udid: UDID });
    await frames.next();
    await expect(
      adapter.sendInput(UDID, { type: "touch", phase: "down", x: NaN, y: 1 }),
    ).rejects.toThrow("between 0 and 1");
    await expect(adapter.sendInput(UDID, { type: "text", text: "" })).rejects.toThrow();
    await expect(
      adapter.sendInput(UDID, { type: "home" }, { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(session.touch).not.toHaveBeenCalled();
    expect(session.home).not.toHaveBeenCalled();
    expect(session.paste).not.toHaveBeenCalled();
    await frames.return(undefined);
  });

  it("abandons an in-progress tool installation when the last viewer leaves, then retries", async () => {
    const { adapter, ensure, open, session } = fixture();
    await adapter.discoverDevices();
    let resolveInstall!: (cmd: string) => void;
    ensure.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInstall = resolve;
      }),
    );
    const abort = new AbortController();
    const firstFrame = adapter.streamVideo({ udid: UDID, signal: abort.signal }).next();
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    abort.abort();
    await expect(firstFrame).rejects.toThrow();
    const retry = adapter.streamVideo({ udid: UDID });
    await retry.next();
    resolveInstall("/cache/idb_companion");
    await retry.return(undefined);
    expect(open).toHaveBeenCalledOnce();
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("closes an aborted capture while its reader is paused, then preserves the next session", async () => {
    const { adapter, open, session } = fixture();
    await adapter.discoverDevices();
    const first = adapter.streamVideo({ udid: UDID });
    await first.next();
    const replacement = fakeSession();
    open.mockResolvedValueOnce(replacement);
    let finishTeardown!: () => void;
    session.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishTeardown = resolve;
        }),
    );
    adapter.closeTarget(UDID);
    const second = adapter.streamVideo({ udid: UDID });
    const firstReplacementFrame = second.next();
    await vi.waitFor(() => expect(session.close).toHaveBeenCalledOnce());
    expect(open).toHaveBeenCalledOnce();
    finishTeardown();
    await firstReplacementFrame;
    await first.return(undefined);
    await adapter.sendInput(UDID, { type: "home" });
    expect(replacement.home).toHaveBeenCalledOnce();
    expect(replacement.close).not.toHaveBeenCalled();
    await second.return(undefined);
    expect(replacement.close).toHaveBeenCalledOnce();
  });

  it("releases a revoked input queue even while the companion is being prepared", async () => {
    const { adapter, ensure, session } = fixture();
    await adapter.discoverDevices();
    let installed!: (command: string) => void;
    ensure.mockReturnValueOnce(
      new Promise((resolve) => {
        installed = resolve;
      }),
    );
    const frames = adapter.streamVideo({ udid: UDID });
    const starting = frames.next();
    const lease = new AbortController();
    const input = adapter.sendInput(UDID, { type: "home" }, { signal: lease.signal });
    lease.abort();
    await expect(input).rejects.toThrow();
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    installed("/cache/idb_companion");
    await starting;
    expect(session.home).not.toHaveBeenCalled();
    await frames.return(undefined);
  });

  it("closes an unusable helper and lets a subsequent viewer retry", async () => {
    const { adapter, session, ensure } = fixture();
    await adapter.discoverDevices();
    ensure.mockRejectedValueOnce(new Error("could not download idb"));
    await expect(adapter.streamVideo({ udid: UDID }).next()).rejects.toThrow(
      "could not download idb",
    );
    session.describe.mockRejectedValueOnce(new Error("lost simulator"));
    await expect(adapter.streamVideo({ udid: UDID }).next()).rejects.toThrow("lost simulator");
    expect(session.close).toHaveBeenCalledOnce();
    const retry = adapter.streamVideo({ udid: UDID });
    await retry.next();
    await retry.return(undefined);
    expect(session.close).toHaveBeenCalledTimes(2);
  });
});
