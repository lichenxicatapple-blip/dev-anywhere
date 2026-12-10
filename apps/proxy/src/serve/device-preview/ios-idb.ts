import { execFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Client, credentials, type ClientDuplexStream, type ServiceError } from "@grpc/grpc-js";
import protobuf from "protobufjs";
import type { IosSimulatorOrientation } from "./ios-adapter.js";
import type { DevicePreviewTouchPhase } from "@dev-anywhere/shared";

const run = promisify(execFile);
const SERVICE = "/idb.CompanionService/";
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const INPUT_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 15_000;
const UDID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/iu;

type Message = Record<string, unknown>;

// Wire-compatible subset of Meta idb 1.8.0's public proto/idb.proto.
// Only these RPCs are exposed by the preview client.
const schema = protobuf.parse(`
  syntax = "proto3";
  message Empty {}
  message Point { double x = 1; double y = 2; }
  message Screen { uint64 widthPoints = 4; uint64 heightPoints = 5; }
  message Target { string udid = 1; Screen screenDimensions = 3; }
  message Describe { Target targetDescription = 1; }
  message Orientation { int32 orientation = 1; }
  message Touch { Point point = 1; }
  message Button { int32 button = 1; }
  message Key { uint64 keycode = 1; }
  message Action { Touch touch = 1; Button button = 2; Key key = 3; }
  message Press { Action action = 1; int32 direction = 2; }
  message Event { Press press = 1; }
  message AXRequest { uint32 format = 3; uint32 matchKey = 5; repeated string keys = 7; uint32 backend = 8; string match = 11; }
  message AXResponse { string json = 1; }
  message VideoStart { uint64 fps = 2; int32 format = 3; double compressionQuality = 4; double scaleFactor = 5; }
  message VideoRequest { VideoStart start = 1; Empty stop = 2; }
  message Payload { bytes data = 2; }
  message VideoResponse { Payload payload = 2; }
`).root;

function encode(name: string) {
  const type = schema.lookupType(name);
  return (message: Message) => Buffer.from(type.encode(message).finish());
}

function decode<T>(name: string) {
  const type = schema.lookupType(name);
  return (bytes: Buffer): T =>
    type.toObject(type.decode(bytes), { longs: Number, defaults: true }) as T;
}

const orientations = [
  "portrait",
  "portrait-upside-down",
  "landscape-left",
  "landscape-right",
] as const;
type Point = { x: number; y: number };
type Size = { width: number; height: number };
type VideoResponse = { payload?: { data?: Buffer } };
export interface IdbSession {
  describe(
    fallbackOrientation?: IosSimulatorOrientation,
  ): Promise<{ portraitPointSize: Size; orientation: IosSimulatorOrientation }>;
  frames(signal?: AbortSignal): AsyncIterable<Buffer>;
  setFrameRate(fps: number): void;
  touch(
    phase: DevicePreviewTouchPhase | "cancel",
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<void>;
  releaseTouch(): Promise<void>;
  home(signal?: AbortSignal): Promise<void>;
  rotate(orientation: IosSimulatorOrientation, signal?: AbortSignal): Promise<void>;
  paste(text: string, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

interface IdbOptions {
  command: string;
  udid: string;
  env?: NodeJS.ProcessEnv;
  xcrunCommand?: string;
  signal?: AbortSignal;
}

// Minicap is idb's length-prefixed MJPEG encoding. A gRPC response can contain
// only a prefix, part of a JPEG, or several records. Keep at most one unfinished frame.
export class IdbJpegDecoder {
  private prefix = Buffer.alloc(24);
  private offset = 0;
  private header = true;
  private frame?: Buffer;

  push(data: Buffer, emit: (jpeg: Buffer) => void): void {
    let read = 0;
    while (read < data.length) {
      const dest = this.frame ?? this.prefix;
      const copied = data.copy(dest, this.offset, read, read + dest.length - this.offset);
      this.offset += copied;
      read += copied;
      if (this.offset < dest.length) continue;
      this.offset = 0;
      if (this.frame) {
        if (!isJpeg(this.frame)) throw new Error("idb returned an invalid JPEG");
        emit(this.frame);
        this.frame = undefined;
      } else if (this.header) {
        if (dest[0] !== 1 || dest[1] !== 24) throw new Error("Invalid idb Minicap stream header");
        this.header = false;
        this.prefix = Buffer.alloc(4);
      } else {
        const length = dest.readUInt32LE(0);
        if (length < 4 || length > MAX_FRAME_BYTES) throw new Error("Invalid idb JPEG frame size");
        this.frame = Buffer.allocUnsafe(length);
      }
    }
  }
}

function isJpeg(bytes: Buffer): boolean {
  return (
    bytes.length >= 4 &&
    bytes.readUInt16BE(0) === 0xffd8 &&
    bytes.readUInt16BE(bytes.length - 2) === 0xffd9
  );
}

function press(action: Message, up = false): Message {
  return { press: { action, direction: up ? 1 : 0 } };
}

interface PasteLabels {
  paste: Set<string>;
  dismiss: Set<string>;
}
interface MenuElement {
  type?: string;
  AXLabel?: string;
  traits?: string[];
  frame?: { x: number; y: number; width: number; height: number };
}

async function loadPasteLabels(options: IdbOptions): Promise<PasteLabels> {
  const { stdout } = await run(
    options.xcrunCommand ?? "xcrun",
    ["simctl", "getenv", options.udid, "SIMULATOR_ROOT"],
    { env: options.env, timeout: INPUT_TIMEOUT_MS },
  );
  const library = join(stdout.trim(), "System/Library");
  async function translations(bundle: string, file: string, key: string) {
    const folders = (await readdir(bundle)).filter((name) => name.endsWith(".lproj"));
    if (!folders.length) throw new Error("Missing simulator UI translations");
    const files = folders.map((name) => join(bundle, name, file));
    const result = await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", ...files], {
      timeout: INPUT_TIMEOUT_MS,
    });
    return new Set(result.stdout.trim().split(/\r?\n/u).filter(Boolean));
  }
  // A simulator app can use a different language from the device. Look up the
  // native strings shipped with this runtime for every installed localization.
  const [paste, dismiss] = await Promise.all([
    translations(
      join(library, "PrivateFrameworks/UIKitCore.framework"),
      "Localizable.strings",
      "Paste",
    ),
    translations(
      join(library, "AccessibilityBundles/UIKit.axbundle"),
      "Accessibility.strings",
      "context\\.menu\\.dismiss",
    ),
  ]);
  return { paste, dismiss };
}

export function findPasteMenuItem(
  elements: MenuElement[],
  labels: PasteLabels,
): MenuElement | undefined {
  // Never act on an alert. Match the standard edit-menu item, or its equivalent
  // button only while UIKit exposes its context-menu dismiss control.
  if (elements.some((e) => e.type === "Alert" || e.type === "Sheet")) return;
  const contextMenu = elements.some(
    (e) => e.type === "Button" && labels.dismiss.has(e.AXLabel ?? ""),
  );
  const candidates = elements.filter((e) => {
    const box = e.frame;
    return (
      labels.paste.has(e.AXLabel ?? "") &&
      (e.traits?.includes("MenuItem") || (contextMenu && e.type === "Button")) &&
      box &&
      [box.x, box.y, box.width, box.height].every(Number.isFinite) &&
      box.width > 0 &&
      box.height > 0
    );
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

class Companion implements IdbSession {
  private fps = 15;
  private videoGeneration = 0;
  private pasteLabels?: Promise<PasteLabels>;
  private lastTouch?: Point;
  private activeVideo?: ClientDuplexStream<Message, VideoResponse>;
  private consumingVideo = false;
  private closing?: Promise<void>;

  constructor(
    private readonly client: Client,
    private readonly child: ChildProcess,
    private readonly exited: Promise<void>,
    private readonly directory: string,
    private readonly options: IdbOptions,
  ) {}

  private unary<T>(
    method: string,
    request: string,
    response: string,
    value: Message = {},
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      this.client.makeUnaryRequest(
        SERVICE + method,
        encode(request),
        decode<T>(response),
        value,
        { deadline: Date.now() + INPUT_TIMEOUT_MS },
        (error, result) => {
          if (error) reject(error);
          else if (result === undefined) reject(new Error(`idb ${method} returned no response`));
          else resolve(result);
        },
      );
    });
  }

  async describe(fallbackOrientation: IosSimulatorOrientation = "portrait") {
    const [description, rotation] = await Promise.all([
      this.unary<{
        targetDescription?: {
          udid: string;
          screenDimensions?: { widthPoints: number; heightPoints: number };
        };
      }>("describe", "Empty", "Describe"),
      this.unary<{ orientation: number }>("get_orientation", "Empty", "Orientation"),
    ]);
    const target = description.targetDescription;
    const size = target?.screenDimensions;
    if (
      target?.udid?.toUpperCase() !== this.options.udid.toUpperCase() ||
      !size ||
      ![size.widthPoints, size.heightPoints].every(
        (n) => Number.isSafeInteger(n) && n > 0 && n <= 16_384,
      )
    ) {
      throw new Error("idb returned unexpected simulator identity or geometry");
    }
    const orientation = orientations[rotation.orientation - 1] ?? fallbackOrientation;
    return {
      portraitPointSize: {
        width: Math.min(size.widthPoints, size.heightPoints),
        height: Math.max(size.widthPoints, size.heightPoints),
      },
      orientation,
    };
  }

  setFrameRate(fps: number): void {
    if (!Number.isInteger(fps) || fps < 1 || fps > 60)
      throw new Error("Invalid idb preview frame rate");
    if (this.fps === fps) return;
    this.fps = fps;
    this.videoGeneration++;
    this.stopVideo();
  }

  private stopVideo() {
    const video = this.activeVideo;
    if (video && !video.writableEnded && !video.destroyed) video.end({ stop: {} });
  }

  async *frames(signal?: AbortSignal): AsyncIterable<Buffer> {
    signal?.throwIfAborted();
    if (this.consumingVideo) throw new Error("An idb video stream is already open");
    this.consumingVideo = true;
    try {
      while (!signal?.aborted && !this.closing) {
        const fps = this.fps;
        const generation = this.videoGeneration;
        const stream = this.client.makeBidiStreamRequest(
          SERVICE + "video_stream",
          encode("VideoRequest"),
          decode<VideoResponse>("VideoResponse"),
        );
        const decoder = new IdbJpegDecoder();
        const wake = new EventEmitter();
        // idb seeds each new video subscription with a raw framebuffer. The
        // compositor supplies display-oriented JPEGs from the next frame on.
        let bootstrapFrame = true;
        let latest: Buffer | undefined;
        let done = false;
        let failure: Error | undefined;
        const finish = (error?: Error) => {
          done = true;
          failure ??= error;
          wake.emit("next");
        };
        const cancel = () => stream.cancel();
        const timer = setTimeout(() => {
          finish(new Error("idb did not deliver a preview frame"));
          cancel();
        }, START_TIMEOUT_MS);
        stream.on("data", (message: VideoResponse) => {
          try {
            if (message.payload?.data)
              decoder.push(message.payload.data, (frame) => {
                if (bootstrapFrame) {
                  bootstrapFrame = false;
                  return;
                }
                latest = frame;
                clearTimeout(timer);
                wake.emit("next");
              });
          } catch (error) {
            finish(error as Error);
            cancel();
          }
        });
        stream.on("error", finish);
        stream.on("end", () => finish());
        this.activeVideo = stream;
        signal?.addEventListener("abort", cancel, { once: true });
        stream.write({ start: { fps, format: 3, scaleFactor: 0.5, compressionQuality: 0.8 } });
        try {
          while (!done && !signal?.aborted && !this.closing) {
            if (!latest) await once(wake, "next");
            if (latest && !signal?.aborted && !this.closing) {
              const frame = latest;
              latest = undefined;
              yield frame;
            }
          }
          if (signal?.aborted || this.closing) return;
          if (failure) throw failure;
          if (generation === this.videoGeneration)
            throw new Error("idb video stream ended unexpectedly");
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          this.activeVideo = undefined;
          cancel();
        }
      }
    } finally {
      this.consumingVideo = false;
    }
  }

  // One RPC per UI phase. The companion shares its native HID connection across
  // RPCs. Completion confirms dispatch and flush; a local gRPC write does not.
  private hid(events: Message[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const stream = this.client.makeClientStreamRequest(
        SERVICE + "hid",
        encode("Event"),
        decode("Empty"),
        { deadline: Date.now() + INPUT_TIMEOUT_MS },
        (error: ServiceError | null) => {
          if (error) reject(error);
          else resolve();
        },
      );
      stream.on("error", reject);
      for (const event of events) stream.write(event);
      stream.end();
    });
  }

  async touch(
    phase: DevicePreviewTouchPhase | "cancel",
    x: number,
    y: number,
    signal?: AbortSignal,
  ) {
    if (![x, y].every((n) => Number.isFinite(n) && n >= 0))
      throw new Error("Invalid idb touch coordinates");
    if (phase === "down" && this.lastTouch) await this.releaseTouch();
    signal?.throwIfAborted();
    if (phase !== "down" && !this.lastTouch) return;
    const up = phase === "up" || phase === "cancel";
    this.lastTouch = { x, y };
    await this.hid([press({ touch: { point: this.lastTouch } }, up)]);
    if (up) this.lastTouch = undefined;
  }

  async releaseTouch() {
    if (this.lastTouch) await this.touch("cancel", this.lastTouch.x, this.lastTouch.y);
  }

  async home(signal?: AbortSignal) {
    await this.releaseTouch();
    signal?.throwIfAborted();
    const home = { button: { button: 1 } };
    await this.hid([press(home), press(home, true)]);
  }

  async rotate(orientation: IosSimulatorOrientation, signal?: AbortSignal) {
    const index = orientations.indexOf(orientation);
    if (index < 0) throw new Error("Invalid idb simulator orientation");
    await this.releaseTouch();
    signal?.throwIfAborted();
    await this.unary("set_orientation", "Orientation", "Empty", { orientation: index });
  }

  private copyText(args: string[], text: string, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.xcrunCommand ?? "xcrun", args, {
        env: { ...this.options.env, LC_ALL: "en_US.UTF-8" },
        signal,
        stdio: ["pipe", "ignore", "ignore"],
        timeout: INPUT_TIMEOUT_MS,
      });
      child.once("error", reject);
      // A tool without this subcommand may close stdin before reading it.
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") reject(error);
      });
      child.once("close", (code) => resolve(code === 0));
      child.stdin.end(text, "utf8");
    });
  }

  private async editMenu(): Promise<MenuElement[]> {
    // Request only the labels, bounds and traits needed to recognize system edit controls.
    const { json } = await this.unary<{ json: string }>(
      "accessibility_info",
      "AXRequest",
      "AXResponse",
      {
        backend: 1,
        keys: ["type", "frame", "AXLabel", "traits"],
      },
    );
    const elements: unknown = JSON.parse(json);
    return Array.isArray(elements) ? elements.filter((e) => e && typeof e === "object") : [];
  }

  private async pasteFromMenu(signal?: AbortSignal): Promise<void> {
    const failure = "文字已复制到模拟器。请在目标输入框中点“粘贴”。";
    let item: MenuElement | undefined;
    try {
      const labels = await (this.pasteLabels ??= loadPasteLabels(this.options));
      let elements = await this.editMenu();
      if (!findPasteMenuItem(elements, labels)) {
        // The context-menu key preserves the user's caret and selection. A tap on
        // the field to summon a menu could move the caret or replace selected text.
        if (!elements.some((e) => e.traits?.includes("IsEditing"))) throw new Error(failure);
        signal?.throwIfAborted();
        const menu = { key: { keycode: 101 } };
        await this.hid([press(menu), press(menu, true)]);
      }
      // UIKit publishes menu bounds before the menu has finished moving.
      await delay(1_000, undefined, { signal });
      elements = await this.editMenu();
      item = findPasteMenuItem(elements, labels);
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error(failure, { cause: error });
    }
    signal?.throwIfAborted();
    if (!item?.frame) throw new Error(failure);
    const { x, y, width, height } = item.frame;
    const point = { x: x + width / 2, y: y + height / 2 };
    const action = { touch: { point } };
    await this.hid([press(action), press(action, true)]);
  }

  async paste(text: string, signal?: AbortSignal) {
    signal =
      this.options.signal && signal
        ? AbortSignal.any([this.options.signal, signal])
        : (signal ?? this.options.signal);
    signal?.throwIfAborted();
    await this.releaseTouch();
    signal?.throwIfAborted();
    const udid = this.options.udid;
    // Xcode 27's simctl pbcopy can exit successfully with an empty pasteboard.
    // Use CoreDevice's writer and the actual simulator edit menu once.
    if (
      await this.copyText(
        ["devicectl", "device", "pasteboard", "copy", "--device", udid],
        text,
        signal,
      )
    ) {
      return this.pasteFromMenu(signal);
    }
    // Older Xcodes paste through the hardware keyboard and simctl.
    signal?.throwIfAborted();
    if (!(await this.copyText(["simctl", "pbcopy", udid], text, signal)))
      throw new Error("Failed to copy text to the simulator pasteboard");
    const { stdout } = await run(
      this.options.xcrunCommand ?? "xcrun",
      ["simctl", "pbpaste", udid],
      {
        env: { ...this.options.env, LC_ALL: "en_US.UTF-8" },
        timeout: INPUT_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
        encoding: "utf8",
        signal,
      },
    );
    if (stdout !== text) throw new Error("The simulator pasteboard did not accept the text");
    signal?.throwIfAborted();
    const cmd = { key: { keycode: 0xe3 } };
    const v = { key: { keycode: 0x19 } };
    await this.hid([press(cmd), press(v), press(v, true), press(cmd, true)]);
  }

  close(): Promise<void> {
    return (this.closing ??= this.closeOnce());
  }

  private async closeOnce() {
    this.stopVideo();
    try {
      await this.releaseTouch();
    } catch {
      /* A disconnected target has no live contact to release. */
    }
    this.client.close();
    this.child.kill("SIGTERM");
    const force = setTimeout(() => this.child.kill("SIGKILL"), 1_000);
    try {
      await this.exited;
    } finally {
      clearTimeout(force);
      await rm(this.directory, { recursive: true, force: true });
    }
  }
}

export async function openIdbSession(options: IdbOptions): Promise<IdbSession> {
  if (!UDID.test(options.udid)) throw new Error("Invalid iOS simulator UDID");
  options.signal?.throwIfAborted();
  // Darwin limits sockaddr_un.sun_path to 104 bytes. User TMPDIRs can already exceed that.
  const directory = await mkdtemp("/tmp/da-idb-");
  const socket = join(directory, "companion.sock");
  const child = spawn(
    options.command,
    ["--udid", options.udid, "--grpc-domain-sock", socket, "--idle-shutdown-time", "60"],
    {
      env: options.env,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (data: Buffer) => {
    stderr = (stderr + data.toString("utf8")).slice(-1500);
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const client = new Client("unix:" + socket, credentials.createInsecure(), {
    "grpc.max_receive_message_length": MAX_FRAME_BYTES + 1024,
    "grpc.initial_reconnect_backoff_ms": 60,
  });
  const session = new Companion(client, child, exited, directory, options);
  let startingError: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => {
    startingError = reject;
  });
  const stop = () => startingError(new Error("idb startup was cancelled"));
  const earlyExit = () =>
    startingError(new Error(`idb companion exited during startup: ${stderr.trim()}`));
  child.on("error", startingError!);
  child.once("close", earlyExit);
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    options.signal?.throwIfAborted();
    await Promise.race([
      stopped,
      new Promise<void>((resolve, reject) =>
        client.waitForReady(Date.now() + START_TIMEOUT_MS, (error) =>
          error ? reject(error) : resolve(),
        ),
      ),
    ]);
    return session;
  } catch (error) {
    await session.close();
    throw error;
  } finally {
    child.removeListener("close", earlyExit);
    child.removeListener("error", startingError!);
    options.signal?.removeEventListener("abort", stop);
  }
}
