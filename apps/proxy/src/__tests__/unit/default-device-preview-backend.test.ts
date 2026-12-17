import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { DefaultDevicePreviewBackend } from "#src/serve/device-preview/default-device-preview-backend.js";
import { DevicePreviewManager } from "#src/serve/device-preview/device-preview-manager.js";
import type { AndroidEmulatorAdapter } from "#src/serve/device-preview/android-adapter.js";
import type { IosSimulatorAdapter } from "#src/serve/device-preview/ios-adapter.js";
import type { ScrcpyVideoAdapter } from "#src/serve/device-preview/scrcpy-video-adapter.js";
import type {
  DevicePreviewJpegFrame,
  DevicePreviewStreamTransport,
} from "#src/serve/device-preview/types.js";

const androidProfile = { format: "h264_annex_b", tier: "smooth", fps: 30 } as const;
const jpegProfile = { format: "jpeg", tier: "smooth", fps: 30 } as const;
const IOS_UDID = "8A9E7E48-71B5-48C1-BD3F-E29CDBDC7A21";

const ANDROID_BOOT_ID = "ab123456-1234-4321-8765-123456789abc";

function androidAdapterFake() {
  return {
    inspect: vi.fn(async () => ({
      available: true,
      command: "/sdk/platform-tools/adb",
      version: "Android Debug Bridge version 1.0.41",
    })),
    discover: vi.fn(async () => [
      {
        platform: "android" as const,
        serial: "emulator-5554",
        transportId: "1",
        bootId: ANDROID_BOOT_ID,
        model: "Pixel 9 Pro",
        apiLevel: 35,
        release: "15",
        width: 1080,
        height: 2400,
        rotation: 0 as const,
      },
    ]),
    getDevice: vi.fn(),
    shutdownDevice: vi.fn(async () => undefined),
    sendInput: vi.fn(async () => undefined),
  } as unknown as AndroidEmulatorAdapter;
}

function iosAdapterFake() {
  return {
    inspectCapability: vi.fn(async () => ({
      supported: true,
      available: true,
      interactive: true,
      command: "idb_companion",
      version: "1.8.0",
    })),
    discoverDevices: vi.fn(async () => [
      {
        platform: "ios" as const,
        udid: IOS_UDID,
        name: "iPhone 17 Pro",
        model: "iPhone 17 Pro",
        runtimeIdentifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
        rawState: "Booted",
        state: "booted" as const,
        booted: true,
        interactive: true,
        logicalPointSize: { width: 402, height: 874 },
        orientation: "portrait" as const,
      },
      {
        platform: "ios" as const,
        udid: "117F8F48-A899-469B-A544-8B1D7DF8AB31",
        name: "iPhone Air",
        model: "iPhone Air",
        runtimeIdentifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
        rawState: "Shutdown",
        state: "shutdown" as const,
        booted: false,
        interactive: false,
      },
    ]),
    updateFrameSize: vi.fn(),
    shutdownDevice: vi.fn(async () => undefined),
    streamVideo: vi.fn(),
    requestKeyframe: vi.fn(),
    setCaptureProfile: vi.fn(async () => undefined),
    sendInput: vi.fn(async () => undefined),
    releaseTouch: vi.fn(async () => undefined),
    closeTarget: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IosSimulatorAdapter;
}

function scrcpyVideoAdapterFake() {
  return {
    inspect: vi.fn(async () => ({
      available: true,
      version: "4.1",
      serverPath: "/package/assets/scrcpy/scrcpy-server-v4.1",
    })),
    stream: vi.fn(),
    requestVideoReset: vi.fn(async () => undefined),
    pasteText: vi.fn(async () => undefined),
    sendTouch: vi.fn(async () => undefined),
    releaseTouch: vi.fn(async () => undefined),
  } as unknown as ScrcpyVideoAdapter;
}

describe("DefaultDevicePreviewBackend", () => {
  it("routes shutdown only to a published simulator and drops its route after success", async () => {
    const android = androidAdapterFake();
    const ios = iosAdapterFake();
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => ios,
    });
    await backend.discoverTargets();
    await expect(backend.shutdownTarget("android:USB-DEVICE")).rejects.toThrow("没有运行");
    await expect(backend.shutdownTarget("ios:all")).rejects.toThrow("没有运行");
    vi.mocked(ios.shutdownDevice).mockRejectedValueOnce(new Error("simctl busy"));
    await expect(backend.shutdownTarget(`ios:${IOS_UDID}`)).rejects.toThrow("simctl busy");
    await backend.shutdownTarget(`ios:${IOS_UDID}`);
    expect(ios.shutdownDevice).toHaveBeenCalledTimes(2);
    await expect(backend.shutdownTarget(`ios:${IOS_UDID}`)).rejects.toThrow("没有运行");
    expect(android.shutdownDevice).not.toHaveBeenCalled();
    await expect(
      backend.shutdownTarget("android:emulator-5554", "bc234567-2345-4321-8765-123456789abc"),
    ).rejects.toThrow("实例已变更");
    expect(android.shutdownDevice).not.toHaveBeenCalled();
    await backend.shutdownTarget("android:emulator-5554", ANDROID_BOOT_ID);
    expect(android.shutdownDevice).toHaveBeenCalledExactlyOnceWith(
      "emulator-5554",
      ANDROID_BOOT_ID,
    );
    await backend.dispose();
  });
  it("preserves a replacement AVD discovered while its predecessor is shutting down", async () => {
    const android = androidAdapterFake();
    const backend = new DefaultDevicePreviewBackend({
      platform: "linux",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
    });
    const id = "android:emulator-5554";
    await backend.discoverTargets();
    const devices = await android.discover();
    let stopped!: () => void;
    vi.mocked(android.shutdownDevice).mockReturnValueOnce(
      new Promise((resolve) => {
        stopped = resolve;
      }),
    );
    const shutdown = backend.shutdownTarget(id, ANDROID_BOOT_ID);
    const replacementBoot = "bc234567-2345-4321-8765-123456789abc";
    vi.mocked(android.discover).mockResolvedValue([
      { ...devices[0]!, transportId: "2", bootId: replacementBoot },
    ]);
    await backend.discoverTargets();
    stopped();
    await shutdown;
    expect(backend.getAndroidBootId(id)).toBe(replacementBoot);
    expect(android.shutdownDevice).toHaveBeenCalledExactlyOnceWith(
      "emulator-5554",
      ANDROID_BOOT_ID,
    );
    await expect(backend.shutdownTarget(id, ANDROID_BOOT_ID)).rejects.toThrow("实例已变更");
    expect(android.shutdownDevice).toHaveBeenCalledTimes(1);
    await backend.dispose();
  });

  it("fails closed when the bundled Android preview component is missing", async () => {
    const android = androidAdapterFake();
    const scrcpy = scrcpyVideoAdapterFake();
    vi.mocked(scrcpy.inspect).mockResolvedValue({
      available: false,
      error: "The bundled Android preview component is unavailable",
    });
    const backend = new DefaultDevicePreviewBackend({
      platform: "linux",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpy,
      createIosAdapter: () => iosAdapterFake(),
    });

    await expect(backend.inspectCapabilities()).resolves.toMatchObject({
      android: {
        supported: true,
        available: false,
        interactive: false,
        command: "/sdk/platform-tools/adb",
        version: "Android Debug Bridge version 1.0.41",
        error: "Android 模拟器预览组件缺失，请重新安装 DEV Anywhere",
      },
    });
    await expect(backend.discoverTargets()).resolves.toEqual([]);
    expect(android.discover).not.toHaveBeenCalled();
  });

  it("returns only currently running Android and Booted iOS targets", async () => {
    const android = androidAdapterFake();
    const ios = iosAdapterFake();
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      baseEnv: { PATH: "/tools:/sdk/platform-tools" },
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => ios,
    });

    await expect(backend.discoverTargets()).resolves.toEqual([
      {
        targetId: "android:emulator-5554",
        platform: "android",
        name: "Pixel 9 Pro",
        model: "Pixel 9 Pro",
        osVersion: "15",
        width: 1080,
        height: 2400,
        interactive: true,
      },
      {
        targetId: `ios:${IOS_UDID}`,
        platform: "ios",
        name: "iPhone 17 Pro",
        model: "iPhone 17 Pro",
        osVersion: "26.5",
        width: 402,
        height: 874,
        interactive: true,
      },
    ]);
    expect(ios.discoverDevices).toHaveBeenCalledOnce();
  });

  it("preserves the last Android snapshot when only Android discovery fails", async () => {
    const android = androidAdapterFake();
    const ios = iosAdapterFake();
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => ios,
    });
    await backend.discoverTargets();
    vi.mocked(android.discover).mockRejectedValueOnce(new Error("adb server unavailable"));
    vi.mocked(ios.discoverDevices).mockResolvedValueOnce([]);

    await expect(backend.discoverTargets()).resolves.toEqual([
      expect.objectContaining({
        targetId: "android:emulator-5554",
        name: "Pixel 9 Pro",
      }),
    ]);

    await backend.sendInput(
      "android:emulator-5554",
      { kind: "orientation", orientation: "auto" },
      new AbortController().signal,
    );
    expect(android.sendInput).toHaveBeenCalledWith("emulator-5554", { type: "free" }, "1");
  });

  it("rejects a fully failed discovery without discarding published routes", async () => {
    const android = androidAdapterFake();
    const ios = iosAdapterFake();
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => ios,
    });
    await backend.discoverTargets();
    vi.mocked(android.discover).mockRejectedValueOnce(new Error("adb server unavailable"));
    vi.mocked(ios.discoverDevices).mockRejectedValueOnce(new Error("simctl unavailable"));

    await expect(backend.discoverTargets()).rejects.toThrow("无法刷新设备列表");

    const signal = new AbortController().signal;
    await backend.sendInput(
      "android:emulator-5554",
      { kind: "orientation", orientation: "auto" },
      signal,
    );
    await backend.sendInput(`ios:${IOS_UDID}`, { kind: "button", button: "home" }, signal);
    expect(android.sendInput).toHaveBeenCalledWith("emulator-5554", { type: "free" }, "1");
    expect(ios.sendInput).toHaveBeenCalledWith(IOS_UDID, { type: "home" }, { signal });
  });

  it("keeps an active preview while its video component is unavailable but disconnects after an empty enumeration", async () => {
    const android = androidAdapterFake();
    const scrcpy = scrcpyVideoAdapterFake();
    let markStreamStarted!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      markStreamStarted = resolve;
    });
    let captureAborted = false;
    vi.mocked(scrcpy.stream).mockImplementation(async (_serial, signal) => {
      markStreamStarted();
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          captureAborted = true;
          resolve();
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            captureAborted = true;
            resolve();
          },
          { once: true },
        );
      });
    });
    const backend = new DefaultDevicePreviewBackend({
      platform: "linux",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpy,
      createIosAdapter: () => iosAdapterFake(),
    });
    const transport: DevicePreviewStreamTransport = {
      sendFrame: vi.fn(),
      sendH264Packet: vi.fn(),
      sendComplete: vi.fn(),
    };
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    await manager.discoverTargets();
    const preview = await manager.create("android:emulator-5554");
    await manager.startStream({
      controlMode: "controller",
      grantEpoch: 1,
      streamId: "stream-1",
      leaseId: "lease-1",
      previewId: preview.previewId,
      format: "h264_annex_b",
    });
    await streamStarted;
    vi.mocked(scrcpy.inspect).mockResolvedValueOnce({
      available: false,
      error: "Android video component temporarily unavailable",
    });

    await expect(manager.discoverTargets()).resolves.toEqual([
      expect.objectContaining({ targetId: "android:emulator-5554" }),
    ]);
    expect(manager.list().previews).toEqual([
      expect.objectContaining({ previewId: preview.previewId, state: "ready" }),
    ]);
    expect(captureAborted).toBe(false);
    expect(transport.sendComplete).not.toHaveBeenCalled();

    vi.mocked(android.discover).mockResolvedValueOnce([]);
    await expect(manager.discoverTargets()).resolves.toEqual([]);
    await vi.waitFor(() => expect(captureAborted).toBe(true));
    expect(manager.list().previews).toEqual([
      expect.objectContaining({ previewId: preview.previewId, state: "disconnected" }),
    ]);
    expect(transport.sendComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: "stream-1",
        success: false,
        error: "设备已离线",
      }),
    );
    await manager.shutdown();
  });

  it("captures Android through Scrcpy H.264", async () => {
    const android = androidAdapterFake();
    const scrcpy = scrcpyVideoAdapterFake();
    vi.mocked(scrcpy.stream).mockImplementation(async (_serial, _signal, onPacket) => {
      await onPacket({
        kind: "frame",
        keyframe: true,
        durationMs: 33,
        data: Buffer.from([0, 0, 0, 1, 0x65]),
      });
    });
    const backend = new DefaultDevicePreviewBackend({
      platform: "linux",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpy,
      createIosAdapter: () => iosAdapterFake(),
    });
    await backend.discoverTargets();
    const onFrame = vi.fn();

    await backend.capture(
      "android:emulator-5554",
      new AbortController().signal,
      onFrame,
      androidProfile,
    );

    expect(scrcpy.stream).toHaveBeenCalledWith(
      "emulator-5554",
      expect.any(AbortSignal),
      expect.any(Function),
      "1",
      30,
      "smooth",
    );
    expect(onFrame).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "h264_annex_b",
        kind: "frame",
        keyframe: true,
      }),
    );
  });

  it("requests a keyframe from the Scrcpy capture that owns the Android target", async () => {
    const android = androidAdapterFake();
    const scrcpy = scrcpyVideoAdapterFake();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    vi.mocked(scrcpy.stream).mockImplementation(async (_serial, signal) => {
      markStarted();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    const backend = new DefaultDevicePreviewBackend({
      platform: "linux",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpy,
      createIosAdapter: () => iosAdapterFake(),
    });
    await backend.discoverTargets();

    await expect(backend.requestKeyframe("android:emulator-5554")).rejects.toThrow("尚未开始采集");
    const abort = new AbortController();
    const capture = backend.capture("android:emulator-5554", abort.signal, vi.fn(), androidProfile);
    await started;

    await backend.requestKeyframe("android:emulator-5554");
    expect(scrcpy.requestVideoReset).toHaveBeenCalledWith("emulator-5554");

    abort.abort();
    await capture;
    await expect(backend.requestKeyframe("android:emulator-5554")).rejects.toThrow("尚未开始采集");
  });

  it("hands an aborted Android capture over without waiting for Scrcpy cleanup", async () => {
    const android = androidAdapterFake();
    const scrcpy = scrcpyVideoAdapterFake();
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let finishFirstCleanup!: () => void;
    const firstCleanup = new Promise<void>((resolve) => {
      finishFirstCleanup = resolve;
    });
    let markSecondStarted!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });
    let streamCall = 0;
    vi.mocked(scrcpy.stream).mockImplementation(async (_serial, signal) => {
      streamCall += 1;
      if (streamCall === 1) {
        markFirstStarted();
        await firstCleanup;
        return;
      }
      markSecondStarted();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    const backend = new DefaultDevicePreviewBackend({
      platform: "linux",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpy,
      createIosAdapter: () => iosAdapterFake(),
    });
    await backend.discoverTargets();

    const firstAbort = new AbortController();
    const firstCapture = backend.capture(
      "android:emulator-5554",
      firstAbort.signal,
      vi.fn(),
      androidProfile,
    );
    await firstStarted;
    firstAbort.abort();

    const secondAbort = new AbortController();
    const secondCapture = backend.capture(
      "android:emulator-5554",
      secondAbort.signal,
      vi.fn(),
      androidProfile,
    );
    await secondStarted;
    expect(scrcpy.stream).toHaveBeenCalledTimes(2);
    await backend.requestKeyframe("android:emulator-5554");
    expect(scrcpy.requestVideoReset).toHaveBeenCalledWith("emulator-5554");

    secondAbort.abort();
    await secondCapture;
    finishFirstCleanup();
    await firstCapture;
  });

  it("supports interactive simulator discovery before logical dimensions are available", async () => {
    const ios = iosAdapterFake();
    vi.mocked(ios.discoverDevices).mockResolvedValueOnce([
      {
        platform: "ios",
        udid: IOS_UDID,
        name: "iPhone 17 Pro",
        model: "iPhone 17 Pro",
        runtimeIdentifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4",
        rawState: "Booted",
        state: "booted",
        booted: true,
        interactive: true,
      },
    ]);
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      createAndroidAdapter: () => androidAdapterFake(),
      createIosAdapter: () => ios,
    });

    const targets = await backend.discoverTargets();
    expect(targets.find((target) => target.platform === "ios")).toMatchObject({
      targetId: `ios:${IOS_UDID}`,
      osVersion: "27.2",
      interactive: true,
    });
  });

  it("routes native iOS H.264 without JPEG conversion and updates HID geometry before sending each IDR", async () => {
    const ios = iosAdapterFake();
    const id = `ios:${IOS_UDID}`;
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      createAndroidAdapter: () => androidAdapterFake(),
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => ios,
    });
    const profile = { format: "h264_annex_b", tier: "auto", fps: 60 } as const;
    vi.mocked(ios.streamVideo).mockImplementation(async function* (request) {
      expect(request).toMatchObject({ format: "h264_annex_b", profile: { fps: 60, tier: "auto" } });
      yield Buffer.from("0000000167640034ace804c0149e6a4000000168ce060000016580", "hex");
      await backend.requestKeyframe(id);
      yield Buffer.from("00000167420029f4029026f52200000168ce060000016581", "hex");
    });
    await backend.discoverTargets();
    const packets = vi.fn();
    await backend.capture(id, new AbortController().signal, packets, profile);
    expect(ios.requestKeyframe).toHaveBeenCalledExactlyOnceWith(IOS_UDID);
    expect(vi.mocked(ios.updateFrameSize).mock.calls).toEqual([
      [IOS_UDID, 1206, 2622],
      [IOS_UDID, 1310, 602],
    ]);
    expect(packets.mock.calls.map(([packet]) => packet.kind)).toEqual([
      "configuration",
      "frame",
      "configuration",
      "frame",
    ]);
    expect(vi.mocked(ios.updateFrameSize).mock.invocationCallOrder[1]).toBeLessThan(
      packets.mock.invocationCallOrder[2]!,
    );
    await backend.dispose();
  });

  it("passes native JPEGs through and compresses only oversize frames before publication", async () => {
    const ios = iosAdapterFake();
    const jpeg = await sharp({
      create: { width: 900, height: 1800, channels: 3, background: "#4477aa" },
    })
      .jpeg()
      .toBuffer();
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      createAndroidAdapter: () => androidAdapterFake(),
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => ios,
    });
    const id = `ios:${IOS_UDID}`;
    const hd = { tier: "hd", fps: 60 } as const;
    vi.mocked(ios.setCaptureProfile).mockRejectedValueOnce(new Error("unavailable"));
    vi.mocked(ios.streamVideo).mockImplementation(async function* () {
      yield jpeg;
      await expect(backend.setIosCaptureProfile(id, hd)).rejects.toThrow("unavailable");
      await backend.setIosCaptureProfile(id, hd);
      yield Buffer.concat([jpeg, Buffer.alloc(2 * 1024 * 1024)]);
    });
    await backend.discoverTargets();
    const outputs: Buffer[] = [];
    await backend.capture(
      id,
      new AbortController().signal,
      (frame) => {
        if (frame.format === "jpeg") outputs.push(frame.jpeg);
      },
      jpegProfile,
    );
    expect(outputs).toHaveLength(2);
    expect(outputs[0]).toBe(jpeg);
    expect(outputs[1]!.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(await sharp(outputs[1]!).metadata()).toMatchObject({ width: 900, height: 1800 });
    await backend.dispose();
  });

  it("preserves native landscape frames and passes their onscreen dimensions to the input adapter", async () => {
    const ios = iosAdapterFake();
    const landscapeJpeg = await sharp({
      create: { width: 80, height: 40, channels: 3, background: "#4477aa" },
    })
      .jpeg()
      .toBuffer();
    vi.mocked(ios.streamVideo).mockImplementation(async function* () {
      yield landscapeJpeg;
    });
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      createAndroidAdapter: () => androidAdapterFake(),
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => ios,
    });
    await backend.discoverTargets();
    let received: DevicePreviewJpegFrame | undefined;

    await backend.capture(
      `ios:${IOS_UDID}`,
      new AbortController().signal,
      (frame) => {
        if (frame.format !== "h264_annex_b") received = frame;
      },
      jpegProfile,
    );

    expect(ios.updateFrameSize).toHaveBeenCalledWith(IOS_UDID, 80, 40);
    expect(received).toMatchObject({ format: "jpeg" });
    expect(await sharp(received!.jpeg).metadata()).toMatchObject({ width: 80, height: 40 });
  });

  it("reports a missing compatible Xcode toolchain", async () => {
    const ios = iosAdapterFake();
    vi.mocked(ios.inspectCapability).mockResolvedValue({
      available: false,
      supported: true,
      interactive: false,
      error: "iOS 模拟器预览需要安装并选择 Xcode 26 或更高版本",
    });
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      createAndroidAdapter: () => androidAdapterFake(),
      createIosAdapter: () => ios,
    });

    await expect(backend.inspectCapabilities()).resolves.toMatchObject({
      ios: {
        supported: true,
        available: false,
        interactive: false,
        error: "iOS 模拟器预览需要安装并选择 Xcode 26 或更高版本",
      },
    });
  });

  it("maps shared input onto platform adapters without any simulator lifecycle commands", async () => {
    const android = androidAdapterFake();
    const scrcpy = scrcpyVideoAdapterFake();
    const ios = iosAdapterFake();
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpy,
      createIosAdapter: () => ios,
    });
    await backend.discoverTargets();
    const androidInputAbort = new AbortController();

    await backend.sendInput(
      "android:emulator-5554",
      {
        kind: "orientation",
        orientation: "auto",
      },
      androidInputAbort.signal,
    );
    await backend.sendInput(
      "android:emulator-5554",
      {
        kind: "text",
        text: "你好 👋🏽",
      },
      androidInputAbort.signal,
    );
    await backend.sendInput(
      `ios:${IOS_UDID}`,
      { kind: "text", text: "你好" },
      androidInputAbort.signal,
    );
    await backend.sendInput(
      `ios:${IOS_UDID}`,
      {
        kind: "touch",
        phase: "move",
        x: 0.5,
        y: 0.6,
      },
      androidInputAbort.signal,
    );

    expect(android.sendInput).toHaveBeenCalledWith("emulator-5554", { type: "free" }, "1");
    expect(scrcpy.pasteText).toHaveBeenCalledWith(
      "emulator-5554",
      "你好 👋🏽",
      androidInputAbort.signal,
    );
    expect(ios.sendInput).toHaveBeenCalledWith(
      IOS_UDID,
      { type: "text", text: "你好" },
      { signal: androidInputAbort.signal },
    );
    expect(ios.sendInput).toHaveBeenCalledWith(
      IOS_UDID,
      { type: "touch", phase: "move", x: 0.5, y: 0.6 },
      { signal: androidInputAbort.signal },
    );
    await backend.sendInput(
      "android:emulator-5554",
      {
        kind: "touch",
        phase: "down",
        x: 0.5,
        y: 0.9,
      },
      androidInputAbort.signal,
    );
    expect(scrcpy.sendTouch).toHaveBeenCalledWith(
      "emulator-5554",
      {
        phase: "down",
        x: 0.5,
        y: 0.9,
      },
      androidInputAbort.signal,
    );
    expect(android.sendInput).toHaveBeenCalledOnce();

    await backend.releaseInput(`ios:${IOS_UDID}`);
    await backend.releaseInput("android:emulator-5554");
    expect(ios.releaseTouch).toHaveBeenCalledOnce();
    expect(ios.releaseTouch).toHaveBeenCalledWith(IOS_UDID);
    expect(scrcpy.releaseTouch).toHaveBeenCalledOnce();
    expect(scrcpy.releaseTouch).toHaveBeenCalledWith("emulator-5554");

    backend.releaseTarget(`ios:${IOS_UDID}`);
    expect(ios.closeTarget).toHaveBeenCalledWith(IOS_UDID);
    expect(ios.dispose).not.toHaveBeenCalled();
  });

  it("serializes concurrent configuration and keeps the refreshed login-shell PATH", async () => {
    const oldAndroid = androidAdapterFake();
    const freshAndroid = androidAdapterFake();
    const createdWithPaths: Array<string | undefined> = [];
    let releaseRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let finishRefresh!: () => void;
    const refreshBlocked = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const backend = new DefaultDevicePreviewBackend({
      platform: "linux",
      baseEnv: { PATH: "/inherited" },
      refreshPath: vi.fn(async () => {
        releaseRefresh();
        await refreshBlocked;
        return { source: "login-shell" as const, path: "/login-shell" };
      }),
      createAndroidAdapter: ({ env }) => {
        createdWithPaths.push(env.PATH);
        return env.PATH === "/login-shell" ? freshAndroid : oldAndroid;
      },
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => iosAdapterFake(),
    });

    const refreshedTargets = backend.discoverTargets(true);
    await refreshStarted;
    const concurrentCapability = backend.inspectCapabilities(false);
    finishRefresh();
    await Promise.all([refreshedTargets, concurrentCapability]);
    await backend.discoverTargets(false);

    expect(createdWithPaths).toEqual(["/login-shell"]);
    expect(freshAndroid.discover).toHaveBeenCalledTimes(2);
    expect(oldAndroid.inspect).not.toHaveBeenCalled();
  });

  it("finishes on the refreshed adapter when capability and target requests start together", async () => {
    const inheritedAndroid = androidAdapterFake();
    const refreshedAndroid = androidAdapterFake();
    const createdWithPaths: Array<string | undefined> = [];
    const backend = new DefaultDevicePreviewBackend({
      platform: "linux",
      baseEnv: { PATH: "/inherited" },
      refreshPath: vi.fn(async () => ({
        source: "login-shell" as const,
        path: "/login-shell",
      })),
      createAndroidAdapter: ({ env }) => {
        createdWithPaths.push(env.PATH);
        return env.PATH === "/login-shell" ? refreshedAndroid : inheritedAndroid;
      },
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => iosAdapterFake(),
    });

    await Promise.all([backend.inspectCapabilities(false), backend.discoverTargets(true)]);
    await backend.discoverTargets(false);

    expect(createdWithPaths).toEqual(["/inherited", "/login-shell"]);
    expect(refreshedAndroid.discover).toHaveBeenCalledTimes(2);
    expect(inheritedAndroid.discover).not.toHaveBeenCalled();
  });

  it("reuses the iOS adapter when a PATH refresh resolves to the same configuration", async () => {
    const ios = iosAdapterFake();
    const createIosAdapter = vi.fn(() => ios);
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      baseEnv: { PATH: "/tools" },
      refreshPath: vi.fn(async () => ({ source: "login-shell" as const, path: "/tools" })),
      createAndroidAdapter: () => androidAdapterFake(),
      createIosAdapter,
    });

    await backend.discoverTargets();
    await backend.discoverTargets(true);

    expect(createIosAdapter).toHaveBeenCalledOnce();
    expect(ios.dispose).not.toHaveBeenCalled();
    await backend.dispose();
    expect(ios.dispose).toHaveBeenCalledOnce();
  });

  it("keeps a replaced iOS adapter alive until captures and its published routes are gone", async () => {
    const oldIos = iosAdapterFake();
    const freshIos = iosAdapterFake();
    let markStreamStarted!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      markStreamStarted = resolve;
    });
    vi.mocked(oldIos.streamVideo).mockImplementation(async function* ({ signal }) {
      markStreamStarted();
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      if (!signal?.aborted) yield Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    });
    const createIosAdapter = vi
      .fn<(options: { env: NodeJS.ProcessEnv }) => IosSimulatorAdapter>()
      .mockReturnValueOnce(oldIos)
      .mockReturnValueOnce(freshIos);
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      baseEnv: { PATH: "/old" },
      refreshPath: vi.fn(async () => ({ source: "login-shell" as const, path: "/fresh" })),
      createAndroidAdapter: () => androidAdapterFake(),
      createIosAdapter,
    });
    await backend.discoverTargets();
    const abort = new AbortController();
    const capture = backend.capture(`ios:${IOS_UDID}`, abort.signal, vi.fn(), jpegProfile);
    await streamStarted;
    await expect(
      backend.capture(`ios:${IOS_UDID}`, new AbortController().signal, vi.fn(), jpegProfile),
    ).rejects.toThrow("已在采集中");

    await backend.inspectCapabilities(true);
    await backend.discoverTargets();
    expect(oldIos.dispose).not.toHaveBeenCalled();

    // Target discovery now publishes the fresh adapter, but input must stay on the adapter that
    // owns the live capture WebSocket until that capture exits.
    const inputSignal = new AbortController().signal;
    await backend.sendInput(`ios:${IOS_UDID}`, { kind: "button", button: "home" }, inputSignal);
    expect(oldIos.sendInput).toHaveBeenCalledWith(
      IOS_UDID,
      { type: "home" },
      { signal: inputSignal },
    );
    expect(freshIos.sendInput).not.toHaveBeenCalled();
    abort.abort();
    await capture;

    expect(oldIos.dispose).toHaveBeenCalledOnce();
    expect(freshIos.dispose).not.toHaveBeenCalled();
    await backend.dispose();
    expect(freshIos.dispose).toHaveBeenCalledOnce();
  });

  it("keeps the published iOS route when a refreshed Xcode toolchain is unavailable", async () => {
    const oldIos = iosAdapterFake();
    const freshIos = iosAdapterFake();
    vi.mocked(freshIos.inspectCapability).mockResolvedValue({
      available: false,
      supported: true,
      interactive: false,
      error: "工具链不可用",
    });
    const createIosAdapter = vi
      .fn<(options: { env: NodeJS.ProcessEnv }) => IosSimulatorAdapter>()
      .mockReturnValueOnce(oldIos)
      .mockReturnValueOnce(freshIos);
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      baseEnv: { PATH: "/old" },
      refreshPath: vi.fn(async () => ({ source: "login-shell" as const, path: "/fresh" })),
      createAndroidAdapter: () => androidAdapterFake(),
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter,
    });
    await backend.discoverTargets();

    await expect(backend.discoverTargets(true)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ targetId: `ios:${IOS_UDID}` })]),
    );
    const signal = new AbortController().signal;
    await backend.sendInput(`ios:${IOS_UDID}`, { kind: "button", button: "home" }, signal);

    expect(oldIos.sendInput).toHaveBeenCalledWith(IOS_UDID, { type: "home" }, { signal });
    expect(freshIos.sendInput).not.toHaveBeenCalled();
    expect(oldIos.dispose).not.toHaveBeenCalled();
    await backend.dispose();
    expect(oldIos.dispose).toHaveBeenCalledOnce();
    expect(freshIos.dispose).toHaveBeenCalledOnce();
  });

  it("never publishes a slow discovery result from a retired configuration", async () => {
    const oldIos = iosAdapterFake();
    const freshIos = iosAdapterFake();
    let markOldDiscoveryStarted!: () => void;
    const oldDiscoveryStarted = new Promise<void>((resolve) => {
      markOldDiscoveryStarted = resolve;
    });
    let finishOldDiscovery!: () => void;
    const oldDiscoveryBlocked = new Promise<void>((resolve) => {
      finishOldDiscovery = resolve;
    });
    const oldDevices = await oldIos.discoverDevices();
    vi.mocked(oldIos.discoverDevices).mockClear();
    vi.mocked(oldIos.discoverDevices).mockImplementationOnce(async () => {
      markOldDiscoveryStarted();
      await oldDiscoveryBlocked;
      return oldDevices;
    });
    vi.mocked(freshIos.discoverDevices).mockResolvedValue(
      oldDevices.map((device) =>
        device.udid === IOS_UDID ? { ...device, name: "Fresh iPhone" } : device,
      ),
    );
    const createIosAdapter = vi
      .fn<(options: { env: NodeJS.ProcessEnv }) => IosSimulatorAdapter>()
      .mockReturnValueOnce(oldIos)
      .mockReturnValueOnce(freshIos);
    const backend = new DefaultDevicePreviewBackend({
      platform: "darwin",
      baseEnv: { PATH: "/old" },
      refreshPath: vi.fn(async () => ({ source: "login-shell" as const, path: "/fresh" })),
      createAndroidAdapter: () => androidAdapterFake(),
      createIosAdapter,
    });

    const slowOldTargets = backend.discoverTargets();
    await oldDiscoveryStarted;
    await expect(backend.discoverTargets(true)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Fresh iPhone" })]),
    );
    finishOldDiscovery();
    await expect(slowOldTargets).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Fresh iPhone" })]),
    );

    await backend.sendInput(
      `ios:${IOS_UDID}`,
      { kind: "button", button: "home" },
      new AbortController().signal,
    );
    expect(freshIos.sendInput).toHaveBeenCalledOnce();
    expect(oldIos.sendInput).not.toHaveBeenCalled();
    expect(oldIos.dispose).toHaveBeenCalledOnce();
    await backend.dispose();
  });

  it("never publishes a slow older discovery from the same configuration", async () => {
    const android = androidAdapterFake();
    const originalDevice = (await android.discover())[0]!;
    vi.mocked(android.discover).mockClear();
    let markSlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });
    let finishSlow!: () => void;
    const slowBlocked = new Promise<void>((resolve) => {
      finishSlow = resolve;
    });
    vi.mocked(android.discover)
      .mockImplementationOnce(async () => {
        markSlowStarted();
        await slowBlocked;
        return [{ ...originalDevice, model: "Slow stale Pixel" }];
      })
      .mockResolvedValue([{ ...originalDevice, model: "Fast current Pixel" }]);
    const backend = new DefaultDevicePreviewBackend({
      platform: "linux",
      createAndroidAdapter: () => android,
      createScrcpyVideoAdapter: () => scrcpyVideoAdapterFake(),
      createIosAdapter: () => iosAdapterFake(),
    });

    const slowTargets = backend.discoverTargets();
    await slowStarted;
    await expect(backend.discoverTargets()).resolves.toEqual([
      expect.objectContaining({ name: "Fast current Pixel" }),
    ]);
    finishSlow();

    await expect(slowTargets).resolves.toEqual([
      expect.objectContaining({ name: "Fast current Pixel" }),
    ]);
  });
});
