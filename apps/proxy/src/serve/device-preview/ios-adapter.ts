import { execFile as nodeExecFile } from "node:child_process";
import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { CaptureProfile } from "./capture-profile.js";
import type {
  DevicePreviewStreamFormat,
  DevicePreviewToolStatus,
  DevicePreviewTouchPhase,
} from "@dev-anywhere/shared";
import {
  IDB_COMPANION_VERSION,
  ensureIdbCompanion,
  supportsManagedIdbCompanion,
} from "./idb-companion.js";
import { openIdbSession, type IdbSession } from "./ios-idb.js";

const execFileAsync = promisify(nodeExecFile);
const SIMCTL_TIMEOUT_MS = 10_000;
const SIMCTL_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;
const MAX_SIMULATOR_COUNT = 1_024;
const MAX_LOGICAL_POINT_EDGE = 16_384;
const MAX_INPUT_TEXT_BYTES = 64 * 1024;
// UIKit's 300 ms interface transition can discard HID events even after the first rotated frame.
const ROTATION_SETTLE_MS = 400;
const ROTATED_FRAME_TIMEOUT_MS = 800;
const IOS_RUNTIME_PATTERN = /(?:^|\.)iOS(?:-|$)/i;
const IOS_DEVICE_TYPE_PREFIX = "com.apple.CoreSimulator.SimDeviceType.";

const IOS_SIMULATOR_UDID_PATTERN =
  /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

export type IosSimulatorOrientation =
  | "portrait"
  | "portrait-upside-down"
  | "landscape-left"
  | "landscape-right";

type IosSimulatorState = "booted" | "shutdown" | "transitioning";

interface LogicalPointSize {
  width: number;
  height: number;
}

interface IosSimulatorDevice {
  platform: "ios";
  udid: string;
  name: string;
  model: string;
  runtimeIdentifier: string;
  rawState: string;
  state: IosSimulatorState;
  booted: boolean;
  interactive: boolean;
  logicalPointSize?: LogicalPointSize;
  orientation?: IosSimulatorOrientation;
}

export type IosSimulatorInput =
  | {
      type: "touch";
      phase: DevicePreviewTouchPhase;
      x: number;
      y: number;
    }
  | {
      type: "text";
      text: string;
    }
  | {
      type: "home";
    }
  | {
      type: "orientation";
      orientation: IosSimulatorOrientation;
    };

export interface ExecFileRunnerOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBufferBytes: number;
  signal?: AbortSignal;
}

export interface ExecFileRunnerResult {
  stdout: string;
  stderr: string;
}

export type ExecFileRunner = (
  command: string,
  args: readonly string[],
  options: ExecFileRunnerOptions,
) => Promise<ExecFileRunnerResult>;

interface IosSimulatorAdapterOptions {
  env?: NodeJS.ProcessEnv;
  xcrunCommand?: string;
  execFile?: ExecFileRunner;
  supportsHost?: typeof supportsManagedIdbCompanion;
  ensureCompanion?: typeof ensureIdbCompanion;
  openSession?: typeof openIdbSession;
}

interface Capture {
  stop: AbortController;
  signal: AbortSignal;
  ready: Promise<IdbSession>;
  close(): Promise<void>;
  session?: IdbSession;
  profile: CaptureProfile;
  outputs: Set<DevicePreviewStreamFormat>;
  rotation?: Promise<void>;
  frameSizeChanged?: () => void;
  lastFrame?: Buffer;
  metadata?: StoredTargetMetadata;
}

interface StoredDevice {
  udid: string;
  name: string;
  model: string;
  runtimeIdentifier: string;
  rawState: string;
  state: IosSimulatorState;
  booted: boolean;
}

interface StoredTargetMetadata {
  framePointSize?: LogicalPointSize;
  portraitPointSize: LogicalPointSize;
  orientation: IosSimulatorOrientation;
}

interface SimctlDeviceRecord {
  udid?: unknown;
  name?: unknown;
  deviceTypeIdentifier?: unknown;
  state?: unknown;
  isAvailable?: unknown;
}

async function defaultExecFileRunner(
  command: string,
  args: readonly string[],
  options: ExecFileRunnerOptions,
): Promise<ExecFileRunnerResult> {
  const result = await execFileAsync(command, [...args], {
    env: options.env,
    timeout: options.timeoutMs,
    maxBuffer: options.maxBufferBytes,
    windowsHide: true,
    encoding: "utf8",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return {
    stdout: String(result.stdout),
    stderr: String(result.stderr),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeUdid(value: string): string {
  if (typeof value !== "string" || !IOS_SIMULATOR_UDID_PATTERN.test(value)) {
    throw new Error("Invalid iOS Simulator UDID");
  }
  return value.toUpperCase();
}

function simulatorModel(deviceTypeIdentifier: string): string | undefined {
  if (!deviceTypeIdentifier.startsWith(IOS_DEVICE_TYPE_PREFIX)) return undefined;
  const model = deviceTypeIdentifier.slice(IOS_DEVICE_TYPE_PREFIX.length).replaceAll("-", " ");
  if (!model || model.length > 256 || containsControlCharacter(model)) return undefined;
  return model;
}

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateLogicalPointSize(size: LogicalPointSize): LogicalPointSize {
  if (
    !size ||
    typeof size !== "object" ||
    !Number.isSafeInteger(size.width) ||
    !Number.isSafeInteger(size.height) ||
    size.width <= 0 ||
    size.height <= 0 ||
    size.width > MAX_LOGICAL_POINT_EDGE ||
    size.height > MAX_LOGICAL_POINT_EDGE
  ) {
    throw new Error("Invalid iOS Simulator logical point size");
  }
  return { width: size.width, height: size.height };
}

function validateOrientation(value: unknown): IosSimulatorOrientation {
  if (
    value !== "portrait" &&
    value !== "portrait-upside-down" &&
    value !== "landscape-left" &&
    value !== "landscape-right"
  ) {
    throw new Error("Invalid iOS Simulator orientation");
  }
  return value;
}

function isLandscape(orientation: IosSimulatorOrientation): boolean {
  return orientation === "landscape-left" || orientation === "landscape-right";
}

function logicalSizeFor(metadata: StoredTargetMetadata): LogicalPointSize {
  if (metadata.framePointSize) return { ...metadata.framePointSize };
  const { portraitPointSize, orientation } = metadata;
  return isLandscape(orientation)
    ? { width: portraitPointSize.height, height: portraitPointSize.width }
    : { ...portraitPointSize };
}

function normalizeState(rawState: string): IosSimulatorState {
  if (rawState === "Booted") return "booted";
  if (rawState === "Shutdown") return "shutdown";
  return "transitioning";
}

function validateNormalizedCoordinate(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be a finite number between 0 and 1`);
  }
  return value;
}

function parseSimctlDevices(output: string): StoredDevice[] {
  if (Buffer.byteLength(output, "utf8") > SIMCTL_OUTPUT_LIMIT_BYTES) {
    throw new Error("simctl response exceeded the size limit");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output) as unknown;
  } catch {
    throw new Error("simctl returned invalid JSON");
  }

  if (!isRecord(parsed) || !isRecord(parsed.devices)) {
    throw new Error("simctl response is missing devices");
  }

  const devices: StoredDevice[] = [];
  const seen = new Set<string>();
  for (const [runtimeIdentifier, records] of Object.entries(parsed.devices)) {
    if (!IOS_RUNTIME_PATTERN.test(runtimeIdentifier) || !Array.isArray(records)) continue;
    for (const candidate of records) {
      if (devices.length >= MAX_SIMULATOR_COUNT) {
        throw new Error("simctl returned too many devices");
      }
      if (!isRecord(candidate)) continue;
      const record = candidate as SimctlDeviceRecord;
      if (
        typeof record.udid !== "string" ||
        typeof record.name !== "string" ||
        typeof record.deviceTypeIdentifier !== "string" ||
        typeof record.state !== "string" ||
        record.name.length === 0 ||
        record.name.length > 512 ||
        record.isAvailable === false
      ) {
        continue;
      }

      const model = simulatorModel(record.deviceTypeIdentifier);
      if (!model) continue;

      let udid: string;
      try {
        udid = normalizeUdid(record.udid);
      } catch {
        continue;
      }
      if (seen.has(udid)) continue;
      seen.add(udid);
      const state = normalizeState(record.state);
      devices.push({
        udid,
        name: record.name,
        model,
        runtimeIdentifier,
        rawState: record.state,
        state,
        booted: state === "booted",
      });
    }
  }
  return devices;
}

// Tool preparation is shared across profiles. A viewer leaving should abandon its own wait
// without cancelling the install for another viewer or leaving an idle capture holding the target.
async function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let listener: ReturnType<typeof addAbortListener> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      }),
    ]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

function displayMetadata(output: string): StoredTargetMetadata | undefined {
  const primary = output
    .split(/^\s*\(\d+\) [^\n]+:\s*$/m)
    .find((screen) => /^\s*Device Name: primary\s*$/m.test(screen));
  if (!primary) return;
  const pixels = /^\s*Pixel Size:\s*\{(\d+),\s*(\d+)\}/m.exec(primary);
  const scale = Number(/^\s*Preferred UI Scale:\s*([\d.]+)\s*$/m.exec(primary)?.[1]);
  if (!pixels || !Number.isFinite(scale) || scale <= 0) return;
  const portraitPointSize = validateLogicalPointSize({
    width: Math.round(Number(pixels[1]) / scale),
    height: Math.round(Number(pixels[2]) / scale),
  });
  const rotation = /^\s*UI Orientation:\s*([^\r\n]+)/m
    .exec(primary)?.[1]
    ?.trim()
    .toLowerCase()
    .replace(/[\s_-]/g, "");
  const orientations: Record<string, IosSimulatorOrientation> = {
    portrait: "portrait",
    portraitupsidedown: "portrait-upside-down",
    // simctl describes UIKit interface orientation, idb describes physical orientation.
    landscapeleft: "landscape-right",
    landscaperight: "landscape-left",
  };
  return { portraitPointSize, orientation: orientations[rotation ?? ""] ?? "portrait" };
}

export class IosSimulatorAdapter {
  private readonly env: NodeJS.ProcessEnv;
  private readonly xcrunCommand: string;
  private readonly execFile: ExecFileRunner;
  private readonly supportsHost: typeof supportsManagedIdbCompanion;
  private readonly ensureCompanion: typeof ensureIdbCompanion;
  private readonly openSession: typeof openIdbSession;
  private devices = new Map<string, StoredDevice>();
  private readonly displays = new Map<string, StoredTargetMetadata>();
  private readonly captures = new Map<string, Capture>();
  private discoveryGeneration = 0;
  private disposed = false;

  constructor(options: IosSimulatorAdapterOptions = {}) {
    this.env = { ...(options.env ?? process.env) };
    this.xcrunCommand = options.xcrunCommand ?? "xcrun";
    this.execFile = options.execFile ?? defaultExecFileRunner;
    this.supportsHost = options.supportsHost ?? supportsManagedIdbCompanion;
    this.ensureCompanion = options.ensureCompanion ?? ensureIdbCompanion;
    this.openSession = options.openSession ?? openIdbSession;
  }

  async inspectCapability(): Promise<DevicePreviewToolStatus> {
    if (!this.supportsHost()) {
      return {
        supported: false,
        available: false,
        interactive: false,
        error: "iOS 模拟器预览需要 Apple 芯片和 macOS 15 或更高版本",
      };
    }
    const version = await this.xcrun(["xcodebuild", "-version"]).catch(() => undefined);
    const major = Number(/^Xcode (\d+)\b/m.exec(version?.stdout ?? "")?.[1]);
    if (!(major >= 26)) {
      return {
        supported: true,
        available: false,
        interactive: false,
        error: "iOS 模拟器预览需要安装并选择 Xcode 26 或更高版本",
      };
    }
    return {
      supported: true,
      available: true,
      interactive: true,
      command: "idb_companion",
      version: IDB_COMPANION_VERSION,
    };
  }

  private xcrun(args: string[]): Promise<ExecFileRunnerResult> {
    return this.execFile(this.xcrunCommand, args, {
      env: this.env,
      timeoutMs: SIMCTL_TIMEOUT_MS,
      maxBufferBytes: SIMCTL_OUTPUT_LIMIT_BYTES,
    });
  }

  async discoverDevices(): Promise<IosSimulatorDevice[]> {
    const generation = ++this.discoveryGeneration;
    const { stdout } = await this.xcrun(["simctl", "list", "devices", "available", "--json"]);
    const devices = parseSimctlDevices(stdout);
    const displays = new Map<string, StoredTargetMetadata>();
    for (const device of devices) {
      if (!device.booted) continue;
      const capture = this.captures.get(device.udid);
      if (capture?.metadata) {
        displays.set(device.udid, capture.metadata);
        continue;
      }
      try {
        const { stdout } = await this.xcrun(["simctl", "io", device.udid, "enumerate"]);
        const display = displayMetadata(stdout);
        if (display) displays.set(device.udid, display);
      } catch {
        // Older runtimes omit display properties. The companion describes the live framebuffer on attach.
      }
    }
    if (this.disposed) throw new Error("iOS 模拟器预览已关闭");
    if (this.discoveryGeneration === generation) {
      this.devices = new Map(devices.map((d) => [d.udid, d]));
      this.displays.clear();
      for (const [udid, display] of displays) this.displays.set(udid, display);
      for (const udid of this.captures.keys()) {
        if (!this.devices.get(udid)?.booted) this.closeTarget(udid);
      }
    }
    return devices.map((device) => {
      const display = displays.get(device.udid);
      return {
        ...device,
        platform: "ios",
        interactive: device.booted,
        ...(display && {
          logicalPointSize: logicalSizeFor(display),
          orientation: display.orientation,
        }),
      };
    });
  }

  async shutdownDevice(udid: string): Promise<void> {
    const id = normalizeUdid(udid);
    if (this.disposed || !this.devices.get(id)?.booted) throw new Error("iOS 模拟器没有运行");
    await this.xcrun(["simctl", "shutdown", id]);
    ++this.discoveryGeneration;
    this.devices.delete(id);
    this.displays.delete(id);
  }

  updateFrameSize(udid: string, width: number, height: number): void {
    const capture = this.captures.get(normalizeUdid(udid));
    const display = capture?.metadata;
    if (!capture || !display) return;
    const portrait = display.portraitPointSize;
    const prior = display.framePointSize;
    const landscape = width > height;
    const wasLandscape = prior && prior.width > prior.height;
    if (prior && wasLandscape !== landscape && capture.session?.touchActive) {
      // The host can also rotate Simulator without sending us an orientation command.
      void capture.session.releaseTouch().catch(() => {});
    }
    display.framePointSize = landscape
      ? { width: portrait.height, height: portrait.width }
      : portrait;
    capture.frameSizeChanged?.();
  }

  private async waitForRotation(capture: Capture, landscape: boolean): Promise<void> {
    const matches = () => {
      const size = capture.metadata?.framePointSize;
      return !!size && (landscape ? size.width > size.height : size.width <= size.height);
    };
    if (!matches()) {
      const timeout = AbortSignal.timeout(ROTATED_FRAME_TIMEOUT_MS);
      try {
        const frame = new Promise<void>((resolve) => {
          capture.frameSizeChanged = () => {
            if (matches()) resolve();
          };
        });
        await untilAborted(frame, AbortSignal.any([timeout, capture.signal]));
      } catch (error) {
        capture.signal.throwIfAborted();
        // Portrait-locked apps can decline rotation. Continue using the displayed geometry.
        if (timeout.aborted) return;
        throw error;
      } finally {
        capture.frameSizeChanged = undefined;
      }
    }
    await delay(ROTATION_SETTLE_MS, undefined, { signal: capture.signal });
  }

  private openCapture(udid: string, profile: CaptureProfile, previous?: Capture): Capture {
    const stop = new AbortController();
    const signal = stop.signal;
    // Finish releasing the previous native finger and video subscription before attaching again.
    const connection = (async () => {
      await previous?.close();
      signal.throwIfAborted();
      return this.startSession(udid, signal);
    })();
    let closing: Promise<void> | undefined;
    const capture: Capture = {
      stop,
      signal,
      profile,
      outputs: new Set(),
      close: () =>
        (closing ??= connection.then(
          (session) => session.close(),
          () => undefined,
        )),
      ready: connection.then(async (session) => {
        signal.throwIfAborted();
        const metadata = await session.describe(this.displays.get(udid)?.orientation);
        signal.throwIfAborted();
        capture.metadata = {
          portraitPointSize: validateLogicalPointSize(metadata.portraitPointSize),
          orientation: validateOrientation(metadata.orientation),
        };
        this.displays.set(udid, capture.metadata);
        // A second viewer can change the target while the companion starts.
        session.configureVideo(capture.profile);
        capture.session = session;
        return session;
      }),
    };
    this.captures.set(udid, capture);
    addAbortListener(signal, () => {
      void capture.close().catch(() => undefined);
    });
    return capture;
  }

  async *streamVideo(options: {
    udid: string;
    signal?: AbortSignal;
    profile?: CaptureProfile;
    format?: DevicePreviewStreamFormat;
  }): AsyncGenerator<Buffer> {
    const udid = normalizeUdid(options.udid);
    if (this.disposed || !this.devices.get(udid)?.booted) throw new Error("iOS 模拟器没有运行");
    options.signal?.throwIfAborted();
    const format = options.format ?? "jpeg";
    const previous = this.captures.get(udid);
    // A JPEG-only browser can coexist with an H.264 viewer. Share the companion,
    // HID stream and orientation metadata, but never mix frame dependencies.
    const capture =
      previous && !previous.signal.aborted
        ? previous
        : this.openCapture(udid, options.profile ?? { fps: 15, tier: "smooth" }, previous);
    if (capture.outputs.has(format)) throw new Error("该 iOS 模拟器画面已在采集中");
    capture.outputs.add(format);
    const signal = options.signal
      ? AbortSignal.any([options.signal, capture.signal])
      : capture.signal;
    const release = () => {
      if (capture.outputs.delete(format) && !capture.outputs.size) capture.stop.abort();
    };
    const aborted = options.signal && addAbortListener(options.signal, release);
    try {
      const session = await untilAborted(capture.ready, signal);
      let lastDelivery = 0;
      for await (const frame of session.frames(signal, format)) {
        signal.throwIfAborted();
        if (format === "jpeg") {
          const now = performance.now();
          if (capture.lastFrame?.equals(frame) && now - lastDelivery < 1000) continue;
          capture.lastFrame = capture.profile.fps > 15 ? frame : undefined;
          lastDelivery = now;
        }
        yield frame;
      }
    } finally {
      aborted?.[Symbol.dispose]();
      if (!options.signal?.aborted) release();
      if (capture.signal.aborted) {
        try {
          await capture.close();
        } finally {
          if (this.captures.get(udid) === capture) this.captures.delete(udid);
        }
      }
    }
  }

  private async startSession(udid: string, signal: AbortSignal): Promise<IdbSession> {
    const command = await untilAborted(this.ensureCompanion(this.env), signal);
    signal.throwIfAborted();
    return this.openSession({
      command,
      udid,
      env: this.env,
      xcrunCommand: this.xcrunCommand,
      signal,
    });
  }

  private activeCapture(udid: string): Capture {
    const capture = this.captures.get(normalizeUdid(udid));
    if (!capture || capture.signal.aborted) throw new Error("iOS 模拟器预览尚未连接");
    return capture;
  }

  async setCaptureProfile(udid: string, profile: CaptureProfile): Promise<void> {
    const capture = this.activeCapture(udid);
    capture.session?.configureVideo(profile);
    capture.profile = profile;
    capture.lastFrame = undefined;
  }

  requestKeyframe(udid: string): void {
    this.activeCapture(udid).session?.requestKeyframe();
  }

  async sendInput(
    udid: string,
    input: IosSimulatorInput,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<void> {
    signal?.throwIfAborted();
    const capture = this.activeCapture(udid);
    const session = signal ? await untilAborted(capture.ready, signal) : await capture.ready;
    signal?.throwIfAborted();
    capture.signal.throwIfAborted();
    if (capture.rotation) {
      if (signal) await untilAborted(capture.rotation, signal);
      else await capture.rotation;
      signal?.throwIfAborted();
      capture.signal.throwIfAborted();
    }
    switch (input.type) {
      case "touch": {
        const display = capture.metadata;
        if (!display) throw new Error("iOS 模拟器画面尚未就绪");
        const x = validateNormalizedCoordinate(input.x, "x");
        const y = validateNormalizedCoordinate(input.y, "y");
        // Unlike the raw framebuffer, HID uses the current orientation's UIKit points.
        const { width, height } = logicalSizeFor(display);
        await session.touch(
          input.phase,
          Math.min(x * width, width - 1),
          Math.min(y * height, height - 1),
          signal,
        );
        break;
      }
      case "home":
        await session.home(signal);
        break;
      case "text":
        if (!input.text || Buffer.byteLength(input.text, "utf8") > MAX_INPUT_TEXT_BYTES)
          throw new Error("无效的 iOS 模拟器输入文本");
        await session.paste(input.text, signal);
        break;
      case "orientation": {
        const orientation = validateOrientation(input.orientation);
        await session.rotate(orientation, signal);
        if (capture.metadata) capture.metadata.orientation = orientation;
        capture.lastFrame = undefined;
        const rotation = this.waitForRotation(capture, isLandscape(orientation));
        capture.rotation = rotation;
        // An input lease may end while UIKit is still rotating. Keep the transition gate for a
        // subsequent controller while promptly releasing the original caller.
        const clear = () => {
          if (capture.rotation === rotation) capture.rotation = undefined;
        };
        void rotation.then(clear, clear);
        if (signal) await untilAborted(rotation, signal);
        else await rotation;
        break;
      }
    }
    signal?.throwIfAborted();
  }

  isTouchActive(udid: string): boolean | undefined {
    return this.captures.get(normalizeUdid(udid))?.session?.touchActive;
  }

  async releaseTouch(udid: string): Promise<void> {
    await this.captures.get(normalizeUdid(udid))?.session?.releaseTouch();
  }

  closeTarget(udid: string): void {
    const id = normalizeUdid(udid);
    const capture = this.captures.get(id);
    capture?.stop.abort();
  }

  dispose(): void {
    this.disposed = true;
    for (const udid of this.captures.keys()) this.closeTarget(udid);
  }
}
