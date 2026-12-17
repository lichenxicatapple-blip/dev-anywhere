import { DEVICE_PREVIEW_FRAME_MAX_BYTES } from "@dev-anywhere/shared";
import type {
  DevicePreviewStreamFormat,
  DevicePreviewCapability,
  DevicePreviewInput,
  DevicePreviewTarget,
  DevicePreviewToolStatus,
} from "@dev-anywhere/shared";
import sharp from "sharp";
import { refreshLoginShellPath } from "../../common/login-shell-path.js";
import { serviceLogger } from "../../common/logger.js";
import { AndroidEmulatorAdapter, type AndroidEmulatorInput } from "./android-adapter.js";
import { hasManagedIdbCompanion } from "./idb-companion.js";
import { ScrcpyVideoAdapter } from "./scrcpy-video-adapter.js";
import {
  IosSimulatorAdapter,
  type IosSimulatorInput,
  type IosSimulatorOrientation,
} from "./ios-adapter.js";
import type { DevicePreviewBackend, DevicePreviewFrame } from "./types.js";

import { IOS_ENCODERS, type CaptureProfile } from "./capture-profile.js";
import { IosH264Stream } from "./ios-h264.js";

// idb has already scaled and compressed the JPEG. Re-encode only when the
// actual result exceeds the wire limit, preserving resolution where possible.
async function boundedJpeg(jpeg: Buffer, profile: CaptureProfile) {
  const image = sharp(jpeg, { limitInputPixels: 32_768 * 32_768 });
  const { width, height } = await image.metadata();
  if (jpeg.length <= DEVICE_PREVIEW_FRAME_MAX_BYTES && Math.max(width, height) <= 3072)
    return { data: jpeg, info: { width, height } };
  const quality = Math.round(IOS_ENCODERS[profile.tier].compressionQuality * 100);
  for (const edge of [3072, 2048, 1280]) {
    const output = await image
      .clone()
      .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality, optimiseCoding: true })
      .toBuffer({ resolveWithObject: true });
    if (output.data.length <= DEVICE_PREVIEW_FRAME_MAX_BYTES) return output;
  }
  throw new Error("iOS 模拟器画面超过传输大小限制");
}

interface IosRuntimeTarget {
  platform: "ios";
  nativeId: string;
  adapter: IosSimulatorAdapter;
}

interface ActiveIosCaptureBinding {
  outputs: Map<DevicePreviewStreamFormat, AbortSignal>;
  profile: CaptureProfile;
  nativeId: string;
  adapter: IosSimulatorAdapter;
}

interface ActiveAndroidCaptureBinding extends AndroidRuntimeTarget {
  signal: AbortSignal;
}

interface AndroidRuntimeTarget {
  platform: "android";
  nativeId: string;
  transportId?: string;
  bootId?: string;
  adapter: AndroidEmulatorAdapter;
  videoAdapter: ScrcpyVideoAdapter;
}

type RuntimeTarget = IosRuntimeTarget | AndroidRuntimeTarget;

type DevicePlatform = RuntimeTarget["platform"];

interface PlatformDiscoverySnapshot {
  platform: DevicePlatform;
  authoritative: boolean;
  targets: DevicePreviewTarget[];
  runtimeTargets: Map<string, RuntimeTarget>;
}

interface PlatformDiscoveryFailure {
  platform: DevicePlatform;
  error: unknown;
}

type PlatformDiscoveryResult =
  | { status: "fulfilled"; snapshot: PlatformDiscoverySnapshot }
  | { status: "rejected"; failure: PlatformDiscoveryFailure };

interface DefaultDevicePreviewBackendOptions {
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  refreshPath?: typeof refreshLoginShellPath;
  createAndroidAdapter?: (options: { env: NodeJS.ProcessEnv }) => AndroidEmulatorAdapter;
  createScrcpyVideoAdapter?: (options: {
    adbCommand: string;
    env: NodeJS.ProcessEnv;
  }) => ScrcpyVideoAdapter;
  createIosAdapter?: (options: { env: NodeJS.ProcessEnv }) => IosSimulatorAdapter;
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function iosVersion(runtimeIdentifier: string): string | undefined {
  const match = /\.iOS-(\d+(?:-\d+)*)(?:-[A-Za-z][\w-]*)?$/u.exec(runtimeIdentifier);
  return match?.[1]?.replaceAll("-", ".");
}

function iosOrientation(
  orientation: DevicePreviewInput & { kind: "orientation" },
): IosSimulatorOrientation {
  switch (orientation.orientation) {
    case "portrait":
      return "portrait";
    case "portrait_upside_down":
      return "portrait-upside-down";
    case "landscape_left":
      return "landscape-left";
    case "landscape_right":
      return "landscape-right";
    case "auto":
      throw new Error("iOS 模拟器不支持自动旋转");
  }
}

function toIosInput(input: DevicePreviewInput): IosSimulatorInput {
  switch (input.kind) {
    case "touch":
      return {
        type: "touch",
        phase: input.phase,
        x: input.x,
        y: input.y,
      };
    case "text":
      return { type: "text", text: input.text };
    case "button":
      if (input.button === "back") throw new Error("iOS 模拟器没有返回键");
      return { type: "home" };
    case "orientation":
      return { type: "orientation", orientation: iosOrientation(input) };
  }
}

type AndroidNonStreamInput = Exclude<DevicePreviewInput, { kind: "text" | "touch" }>;

function toAndroidInput(input: AndroidNonStreamInput): AndroidEmulatorInput {
  switch (input.kind) {
    case "button":
      return { type: input.button };
    case "orientation":
      switch (input.orientation) {
        case "portrait":
          return { type: "rotate", rotation: 0 };
        case "landscape_left":
          return { type: "rotate", rotation: 90 };
        case "portrait_upside_down":
          return { type: "rotate", rotation: 180 };
        case "landscape_right":
          return { type: "rotate", rotation: 270 };
        case "auto":
          return { type: "free" };
      }
  }
}

export class DefaultDevicePreviewBackend implements DevicePreviewBackend {
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly refreshPath: typeof refreshLoginShellPath;
  private readonly createAndroidAdapter: NonNullable<
    DefaultDevicePreviewBackendOptions["createAndroidAdapter"]
  >;
  private readonly createIosAdapter: NonNullable<
    DefaultDevicePreviewBackendOptions["createIosAdapter"]
  >;
  private readonly createScrcpyVideoAdapter: NonNullable<
    DefaultDevicePreviewBackendOptions["createScrcpyVideoAdapter"]
  >;
  private readonly iosAdapters = new Set<IosSimulatorAdapter>();
  private readonly retiredIosAdapters = new Set<IosSimulatorAdapter>();
  private readonly iosAdapterActivity = new Map<IosSimulatorAdapter, number>();
  private readonly publishedTargetIosAdapters = new Set<IosSimulatorAdapter>();
  private readonly activeAndroidCaptures = new Map<string, ActiveAndroidCaptureBinding>();
  private readonly activeIosCaptures = new Map<string, ActiveIosCaptureBinding>();
  private readonly runtimeTargets = new Map<string, RuntimeTarget>();
  private readonly publicTargets = new Map<string, DevicePreviewTarget>();
  private androidAdapter?: AndroidEmulatorAdapter;
  private iosAdapter?: IosSimulatorAdapter;
  private configuredEnv: NodeJS.ProcessEnv = {};
  private configuredPath?: string;
  private configurationVersion = 0;
  private discoveryGeneration = 0;
  private configured = false;
  private configurationQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: DefaultDevicePreviewBackendOptions = {}) {
    this.baseEnv = { ...(options.baseEnv ?? process.env) };
    this.platform = options.platform ?? process.platform;
    this.refreshPath = options.refreshPath ?? refreshLoginShellPath;
    this.createAndroidAdapter =
      options.createAndroidAdapter ??
      ((adapterOptions) => new AndroidEmulatorAdapter(adapterOptions));
    this.createIosAdapter =
      options.createIosAdapter ?? ((options) => new IosSimulatorAdapter(options));
    this.createScrcpyVideoAdapter =
      options.createScrcpyVideoAdapter ??
      ((adapterOptions) => new ScrcpyVideoAdapter(adapterOptions));
  }

  streamFormat(
    target: DevicePreviewTarget,
    requested: DevicePreviewStreamFormat,
  ): DevicePreviewStreamFormat {
    return target.platform === "android" ? "h264_annex_b" : requested;
  }

  isPreparingTargetTool(targetId: string): boolean {
    return targetId.startsWith("ios:") && !hasManagedIdbCompanion();
  }

  async inspectCapabilities(refreshPath = false): Promise<DevicePreviewCapability> {
    await this.configure(refreshPath);
    const configurationVersion = this.configurationVersion;
    const androidAdapter = this.androidAdapter!;
    const iosAdapter = this.iosAdapter!;
    this.retainIosAdapter(iosAdapter);
    let android: DevicePreviewToolStatus;
    let ios: DevicePreviewToolStatus;
    try {
      android = await this.androidCapability(androidAdapter);
      ios = await this.iosCapability(iosAdapter);
    } finally {
      this.releaseIosAdapter(iosAdapter);
    }
    // A refresh can replace the adapters while the tool probes above are still running. Do not
    // return a mixed or already-retired capability snapshot to the caller.
    if (configurationVersion !== this.configurationVersion) {
      return this.inspectCapabilities(false);
    }
    return { ios, android };
  }

  async discoverTargets(refresh = false): Promise<DevicePreviewTarget[]> {
    await this.configure(refresh);
    const configurationVersion = this.configurationVersion;
    const discoveryGeneration = ++this.discoveryGeneration;
    const android = this.androidAdapter!;
    const ios = this.iosAdapter!;
    const configuredEnv = this.configuredEnv;
    const discoveries = [
      this.settlePlatformDiscovery("android", this.discoverAndroidTargets(android, configuredEnv)),
    ];
    if (this.platform === "darwin") {
      discoveries.push(this.settlePlatformDiscovery("ios", this.discoverIosTargets(ios)));
    }
    const results = await Promise.all(discoveries);

    // The request that started last owns publication. An older request may finish after a faster
    // request using the same PATH, or after a PATH refresh replaced its adapters. In both cases it
    // observes the current committed snapshot without mutating either routing table.
    if (
      configurationVersion !== this.configurationVersion ||
      discoveryGeneration !== this.discoveryGeneration
    ) {
      return this.publishedTargetsSnapshot();
    }

    const failures = results
      .filter(
        (result): result is Extract<PlatformDiscoveryResult, { status: "rejected" }> =>
          result.status === "rejected",
      )
      .map((result) => result.failure);
    if (failures.length === results.length) {
      throw new AggregateError(
        failures.map(({ platform, error }) =>
          error instanceof Error
            ? error
            : new Error(`${platform} discovery failed: ${String(error)}`),
        ),
        "无法刷新设备列表",
      );
    }

    const snapshots = new Map<DevicePlatform, PlatformDiscoverySnapshot>();
    for (const result of results) {
      if (result.status === "fulfilled") snapshots.set(result.snapshot.platform, result.snapshot);
    }
    const targets: DevicePreviewTarget[] = [];
    const runtimeTargets = new Map<string, RuntimeTarget>();
    for (const platform of ["android", "ios"] as const) {
      const snapshot = snapshots.get(platform);
      if (snapshot?.authoritative) {
        targets.push(...snapshot.targets);
        for (const [targetId, runtime] of snapshot.runtimeTargets) {
          runtimeTargets.set(targetId, runtime);
        }
        continue;
      }
      // Neither a failed probe nor a temporarily unavailable prerequisite proves that every device
      // on the platform disappeared. Preserve the last complete routing/public snapshot while
      // committing authoritative enumeration results from other platforms.
      for (const target of this.publicTargets.values()) {
        if (target.platform !== platform) continue;
        const runtime = this.runtimeTargets.get(target.targetId);
        if (!runtime) continue;
        targets.push({ ...target });
        runtimeTargets.set(target.targetId, runtime);
      }
    }

    this.publishTargets(runtimeTargets, targets);
    return targets.map((target) => ({ ...target }));
  }

  /*
   * Keep target discovery above as one atomic configuration snapshot. The iOS adapter is retained
   * for the complete probe so a concurrent PATH refresh cannot dispose it from underneath xcrun.
   */

  async capture(
    targetId: string,
    signal: AbortSignal,
    onFrame: (frame: DevicePreviewFrame) => void | Promise<void>,
    options: CaptureProfile & { format: DevicePreviewStreamFormat },
  ): Promise<void> {
    const runtime = this.runtimeTargets.get(targetId);
    if (!runtime) throw new Error("模拟器没有运行");
    if (runtime.platform === "android") {
      const previousCapture = this.activeAndroidCaptures.get(targetId);
      if (previousCapture && !previousCapture.signal.aborted) {
        throw new Error("该 Android 模拟器画面已在采集中");
      }
      const binding: ActiveAndroidCaptureBinding = { ...runtime, signal };
      this.activeAndroidCaptures.set(targetId, binding);
      try {
        await runtime.videoAdapter.stream(
          runtime.nativeId,
          signal,
          async (packet) => {
            await onFrame({
              format: "h264_annex_b",
              ...packet,
            });
          },
          runtime.transportId,
          options.fps > 30 ? 60 : 30,
          options.tier,
        );
      } finally {
        if (this.activeAndroidCaptures.get(targetId) === binding) {
          this.activeAndroidCaptures.delete(targetId);
        }
      }
      return;
    }

    const { format } = options;
    const active = this.activeIosCaptures.get(targetId);
    const binding =
      active && [...active.outputs.values()].some((output) => !output.aborted)
        ? active
        : {
            outputs: new Map<DevicePreviewStreamFormat, AbortSignal>(),
            profile: { fps: options.fps, tier: options.tier },
            nativeId: runtime.nativeId,
            adapter: runtime.adapter,
          };
    const previous = binding.outputs.get(format);
    if (previous && !previous.aborted) throw new Error("该 iOS 模拟器画面已在采集中");
    const { adapter, nativeId } = binding;
    this.retainIosAdapter(adapter);
    binding.outputs.set(format, signal);
    this.activeIosCaptures.set(targetId, binding);
    const h264 =
      format === "h264_annex_b"
        ? new IosH264Stream((width, height) => adapter.updateFrameSize(nativeId, width, height))
        : undefined;
    try {
      for await (const data of adapter.streamVideo({
        udid: nativeId,
        signal,
        profile: binding.profile,
        format,
      })) {
        throwIfAborted(signal);
        if (h264) {
          for (const packet of h264.parse(data, binding.profile.fps)) {
            throwIfAborted(signal);
            await onFrame(packet);
          }
        } else {
          const frame = await boundedJpeg(data, binding.profile);
          throwIfAborted(signal);
          if (!binding.outputs.has("h264_annex_b"))
            adapter.updateFrameSize(nativeId, frame.info.width, frame.info.height);
          await onFrame({ format: "jpeg", jpeg: frame.data });
        }
      }
    } finally {
      if (binding.outputs.get(format) === signal) binding.outputs.delete(format);
      if (!binding.outputs.size && this.activeIosCaptures.get(targetId) === binding)
        this.activeIosCaptures.delete(targetId);
      this.releaseIosAdapter(adapter);
    }
  }

  async setIosCaptureProfile(targetId: string, profile: CaptureProfile): Promise<void> {
    const capture = this.activeIosCaptures.get(targetId);
    if (!capture) throw new Error("iOS 模拟器画面尚未开始采集");
    await capture.adapter.setCaptureProfile(capture.nativeId, profile);
    capture.profile = profile;
  }

  async requestKeyframe(targetId: string): Promise<void> {
    const ios = this.activeIosCaptures.get(targetId);
    if (ios) {
      ios.adapter.requestKeyframe(ios.nativeId);
      return;
    }
    const capture = this.activeAndroidCaptures.get(targetId);
    if (!capture) throw new Error("Android 模拟器画面尚未开始采集");
    await capture.videoAdapter.requestVideoReset(capture.nativeId);
  }

  async sendInput(targetId: string, input: DevicePreviewInput, signal: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const activeIosCapture = this.activeIosCaptures.get(targetId);
    const runtime = activeIosCapture
      ? { platform: "ios" as const, ...activeIosCapture }
      : (this.activeAndroidCaptures.get(targetId) ?? this.runtimeTargets.get(targetId));
    if (!runtime) throw new Error("模拟器没有运行");
    if (runtime.platform === "android") {
      if (input.kind === "text" || input.kind === "touch") {
        const { videoAdapter, nativeId } = runtime;
        if (input.kind === "text") {
          await videoAdapter.pasteText(nativeId, input.text, signal);
        } else {
          await videoAdapter.sendTouch(
            nativeId,
            {
              phase: input.phase,
              x: input.x,
              y: input.y,
            },
            signal,
          );
        }
        throwIfAborted(signal);
        return;
      }
      await runtime.adapter.sendInput(runtime.nativeId, toAndroidInput(input), runtime.transportId);
      throwIfAborted(signal);
      return;
    }
    this.retainIosAdapter(runtime.adapter);
    try {
      await runtime.adapter.sendInput(runtime.nativeId, toIosInput(input), { signal });
    } finally {
      this.releaseIosAdapter(runtime.adapter);
    }
  }

  isTouchActive(targetId: string): boolean | undefined {
    const capture = this.activeIosCaptures.get(targetId);
    return capture?.adapter.isTouchActive(capture.nativeId);
  }

  async releaseInput(targetId: string): Promise<void> {
    const activeAndroidCapture = this.activeAndroidCaptures.get(targetId);
    if (activeAndroidCapture) {
      await activeAndroidCapture.videoAdapter.releaseTouch(activeAndroidCapture.nativeId);
      return;
    }
    const activeIosCapture = this.activeIosCaptures.get(targetId);
    const runtime = activeIosCapture
      ? { platform: "ios" as const, ...activeIosCapture }
      : this.runtimeTargets.get(targetId);
    if (runtime?.platform === "android") {
      await runtime.videoAdapter.releaseTouch(runtime.nativeId);
      return;
    }
    if (runtime?.platform === "ios") {
      this.retainIosAdapter(runtime.adapter);
      try {
        await runtime.adapter.releaseTouch(runtime.nativeId);
      } finally {
        this.releaseIosAdapter(runtime.adapter);
      }
      return;
    }

    const nativeId = targetId.startsWith("ios:") ? targetId.slice("ios:".length) : undefined;
    if (!nativeId) return;
    const adapters = [...this.iosAdapters];
    for (const adapter of adapters) this.retainIosAdapter(adapter);
    try {
      const results = await Promise.allSettled(
        adapters.map((adapter) => adapter.releaseTouch(nativeId)),
      );
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failed) throw failed.reason;
    } finally {
      for (const adapter of adapters) this.releaseIosAdapter(adapter);
    }
  }

  releaseTarget(targetId: string): void {
    const runtime = this.runtimeTargets.get(targetId);
    const nativeId =
      runtime?.platform === "ios"
        ? runtime.nativeId
        : targetId.startsWith("ios:")
          ? targetId.slice("ios:".length)
          : undefined;
    // Discovery intentionally publishes only live devices. Fall back to the namespaced target ID
    // so a device that just went offline can still have its persistent helper closed.
    if (!nativeId) return;
    for (const adapter of this.iosAdapters) {
      try {
        adapter.closeTarget(nativeId);
      } catch (error) {
        serviceLogger.warn(
          { targetId, error: String(error) },
          "Could not release iOS Simulator session",
        );
      }
    }
  }

  getAndroidBootId(targetId: string): string | undefined {
    const runtime = this.runtimeTargets.get(targetId);
    return runtime?.platform === "android" ? runtime.bootId : undefined;
  }

  async shutdownTarget(targetId: string, expectedAndroidBootId?: string): Promise<void> {
    const runtime = this.runtimeTargets.get(targetId);
    if (!runtime) throw new Error("模拟器没有运行");
    if (runtime.platform === "ios") this.retainIosAdapter(runtime.adapter);
    try {
      if (runtime.platform === "android") {
        if (!expectedAndroidBootId || expectedAndroidBootId !== runtime.bootId)
          throw new Error("Android 模拟器的启动实例已变更，请重新创建设备预览");
        await runtime.adapter.shutdownDevice(runtime.nativeId, expectedAndroidBootId);
        if (this.getAndroidBootId(targetId) !== expectedAndroidBootId) return;
      } else {
        await runtime.adapter.shutdownDevice(runtime.nativeId);
      }
      // A discovery started before shutdown may still return its booted snapshot.
      ++this.discoveryGeneration;
      const remaining = new Map(this.runtimeTargets);
      remaining.delete(targetId);
      this.publishTargets(
        remaining,
        this.publishedTargetsSnapshot().filter((t) => t.targetId !== targetId),
      );
    } finally {
      if (runtime.platform === "ios") this.releaseIosAdapter(runtime.adapter);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.configurationQueue;
    for (const adapter of this.publishedTargetIosAdapters) this.releaseIosAdapter(adapter);
    this.publishedTargetIosAdapters.clear();
    for (const adapter of this.iosAdapters) this.disposeIosAdapter(adapter);
    this.iosAdapters.clear();
    this.retiredIosAdapters.clear();
    this.iosAdapterActivity.clear();
    this.activeIosCaptures.clear();
    this.runtimeTargets.clear();
    this.publicTargets.clear();
  }

  private async configure(refreshPath: boolean): Promise<void> {
    if (this.disposed) throw new Error("设备预览 Backend 已停止");
    const operation = this.configurationQueue.then(async () => {
      // A non-refreshing request queued behind any completed configuration must reuse it. This is
      // important when capability detection and target refresh arrive concurrently: the older
      // inherited PATH must never replace an adapter built from the refreshed login-shell PATH.
      if (this.configured && !refreshPath) return;

      const env = { ...this.baseEnv };
      if (refreshPath) {
        const refreshed = await this.refreshPath({ env });
        if (refreshed.path === undefined) delete env.PATH;
        else env.PATH = refreshed.path;
      }

      // Build the next configuration into locals, then publish it atomically. If refresh or adapter
      // construction fails, active captures keep using the last complete configuration.
      const androidAdapter = this.createAndroidAdapter({ env });
      const previousIosAdapter = this.iosAdapter;
      const canReuseIosAdapter =
        this.configured && previousIosAdapter !== undefined && this.configuredPath === env.PATH;
      const iosAdapter = canReuseIosAdapter ? previousIosAdapter : this.createIosAdapter({ env });

      this.androidAdapter = androidAdapter;
      this.iosAdapter = iosAdapter;
      this.configuredEnv = env;
      this.configuredPath = env.PATH;
      this.iosAdapters.add(iosAdapter);
      this.configured = true;
      this.configurationVersion += 1;
      if (previousIosAdapter && previousIosAdapter !== iosAdapter) {
        this.retireIosAdapter(previousIosAdapter);
      }
    });
    // A failed refresh is observable by its caller but must not poison later configuration attempts.
    this.configurationQueue = operation.catch(() => undefined);
    return operation;
  }

  private async androidCapability(
    adapter: AndroidEmulatorAdapter,
  ): Promise<DevicePreviewToolStatus> {
    const adb = await adapter.inspect();
    if (!adb.available || !adb.command) {
      return {
        supported: true,
        available: false,
        interactive: false,
        ...(adb.command ? { command: adb.command } : {}),
        ...(adb.version ? { version: adb.version.slice(0, 256) } : {}),
        error: adb.error ?? "未找到 Android Debug Bridge (adb)",
      };
    }
    const scrcpy = await this.createConfiguredScrcpyVideoAdapter(adb.command).inspect();
    if (!scrcpy.available) {
      return {
        supported: true,
        available: false,
        interactive: false,
        command: adb.command,
        ...(adb.version ? { version: adb.version.slice(0, 256) } : {}),
        error: "Android 模拟器预览组件缺失，请重新安装 DEV Anywhere",
      };
    }
    return {
      supported: true,
      available: true,
      interactive: true,
      command: adb.command,
      ...(adb.version ? { version: adb.version.slice(0, 256) } : {}),
    };
  }

  private createConfiguredScrcpyVideoAdapter(adbCommand: string): ScrcpyVideoAdapter {
    return this.createScrcpyVideoAdapter({
      adbCommand,
      env: this.configuredEnv,
    });
  }

  private async iosCapability(adapter: IosSimulatorAdapter): Promise<DevicePreviewToolStatus> {
    if (this.platform !== "darwin") {
      return {
        supported: false,
        available: false,
        interactive: false,
        error: "iOS 模拟器仅支持 macOS 开发机",
      };
    }
    return adapter.inspectCapability();
  }

  private async settlePlatformDiscovery(
    platform: DevicePlatform,
    discovery: Promise<PlatformDiscoverySnapshot>,
  ): Promise<PlatformDiscoveryResult> {
    try {
      return { status: "fulfilled", snapshot: await discovery };
    } catch (error) {
      serviceLogger.warn(
        { platform, error: String(error) },
        platform === "android"
          ? "Android Emulator discovery failed"
          : "iOS Simulator discovery failed",
      );
      return { status: "rejected", failure: { platform, error } };
    }
  }

  private async discoverAndroidTargets(
    adapter: AndroidEmulatorAdapter,
    env: NodeJS.ProcessEnv,
  ): Promise<PlatformDiscoverySnapshot> {
    const targets: DevicePreviewTarget[] = [];
    const runtimeTargets = new Map<string, RuntimeTarget>();
    const capability = await adapter.inspect();
    if (!capability.available || !capability.command) {
      return { platform: "android", authoritative: false, targets, runtimeTargets };
    }
    const videoAdapter = this.createScrcpyVideoAdapter({
      adbCommand: capability.command,
      env,
    });
    const videoCapability = await videoAdapter.inspect();
    if (!videoCapability.available) {
      return { platform: "android", authoritative: false, targets, runtimeTargets };
    }
    for (const device of await adapter.discover()) {
      if (device.width > 16_384 || device.height > 16_384) continue;
      const targetId = `android:${device.serial}`;
      targets.push({
        targetId,
        platform: "android",
        name: device.model.slice(0, 256),
        model: device.model.slice(0, 256),
        osVersion: device.release.slice(0, 256),
        width: device.width,
        height: device.height,
        interactive: true,
      });
      runtimeTargets.set(targetId, {
        platform: "android",
        nativeId: device.serial,
        transportId: device.transportId,
        bootId: device.bootId,
        adapter,
        videoAdapter,
      });
    }
    return { platform: "android", authoritative: true, targets, runtimeTargets };
  }

  private async discoverIosTargets(
    adapter: IosSimulatorAdapter,
  ): Promise<PlatformDiscoverySnapshot> {
    const targets: DevicePreviewTarget[] = [];
    const runtimeTargets = new Map<string, RuntimeTarget>();
    this.retainIosAdapter(adapter);
    try {
      if (!(await adapter.inspectCapability()).available) {
        return { platform: "ios", authoritative: false, targets, runtimeTargets };
      }
      const devices = await adapter.discoverDevices();
      for (const device of devices) {
        if (!device.booted) continue;
        const osVersion = iosVersion(device.runtimeIdentifier);
        if (!osVersion) continue;
        const targetId = `ios:${device.udid}`;
        const target = {
          targetId,
          platform: "ios" as const,
          name: device.name.slice(0, 256),
          model: device.model.slice(0, 256),
          osVersion,
          interactive: device.interactive,
        };
        targets.push(device.logicalPointSize ? { ...target, ...device.logicalPointSize } : target);
        runtimeTargets.set(targetId, {
          platform: "ios",
          nativeId: device.udid,
          adapter,
        });
      }
      return { platform: "ios", authoritative: true, targets, runtimeTargets };
    } finally {
      this.releaseIosAdapter(adapter);
    }
  }

  private publishedTargetsSnapshot(): DevicePreviewTarget[] {
    return [...this.publicTargets.values()].map((target) => ({ ...target }));
  }

  private publishTargets(
    runtimeTargets: Map<string, RuntimeTarget>,
    targets: DevicePreviewTarget[],
  ): void {
    if (this.disposed) throw new Error("设备预览 Backend 已停止");
    const nextIosAdapters = new Set<IosSimulatorAdapter>();
    for (const runtime of runtimeTargets.values()) {
      if (runtime.platform === "ios") nextIosAdapters.add(runtime.adapter);
    }

    // runtimeTargets itself is a live routing table. Hold every adapter referenced by the next
    // table before publishing it, swap both maps synchronously, then release the old table's
    // holds. A concurrent PATH refresh can therefore retire an adapter, but cannot dispose it in
    // the window where capture/input still route through the previous table.
    for (const adapter of nextIosAdapters) this.retainIosAdapter(adapter);
    const previousIosAdapters = [...this.publishedTargetIosAdapters];
    this.runtimeTargets.clear();
    for (const [targetId, runtime] of runtimeTargets) this.runtimeTargets.set(targetId, runtime);
    this.publicTargets.clear();
    for (const target of targets) this.publicTargets.set(target.targetId, { ...target });
    this.publishedTargetIosAdapters.clear();
    for (const adapter of nextIosAdapters) this.publishedTargetIosAdapters.add(adapter);
    for (const adapter of previousIosAdapters) this.releaseIosAdapter(adapter);
  }

  private retainIosAdapter(adapter: IosSimulatorAdapter): void {
    this.iosAdapterActivity.set(adapter, (this.iosAdapterActivity.get(adapter) ?? 0) + 1);
  }

  private releaseIosAdapter(adapter: IosSimulatorAdapter): void {
    const remaining = (this.iosAdapterActivity.get(adapter) ?? 1) - 1;
    if (remaining > 0) {
      this.iosAdapterActivity.set(adapter, remaining);
      return;
    }
    this.iosAdapterActivity.delete(adapter);
    if (this.retiredIosAdapters.has(adapter)) this.finalizeRetiredIosAdapter(adapter);
  }

  private retireIosAdapter(adapter: IosSimulatorAdapter): void {
    this.retiredIosAdapters.add(adapter);
    if (!this.iosAdapterActivity.has(adapter)) this.finalizeRetiredIosAdapter(adapter);
  }

  private finalizeRetiredIosAdapter(adapter: IosSimulatorAdapter): void {
    this.retiredIosAdapters.delete(adapter);
    this.iosAdapters.delete(adapter);
    this.disposeIosAdapter(adapter);
  }

  private disposeIosAdapter(adapter: IosSimulatorAdapter): void {
    try {
      adapter.dispose();
    } catch (error) {
      serviceLogger.warn({ error: String(error) }, "Could not dispose iOS Simulator adapter");
    }
  }
}
