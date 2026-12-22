import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createCipheriv, createDiffieHellman, createHash, randomBytes } from "node:crypto";
import { readFile, chmod, link, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import { userInfo } from "node:os";
import {
  DEVICE_PREVIEW_FRAME_MAX_BYTES,
  RemoteDesktopFailure,
  RemoteDesktopDisplaysSchema,
  validDesktopText,
  type RemoteDesktopInput,
  type DesktopVersion,
} from "@dev-anywhere/shared";
import { z } from "zod";
import { PROXY_PACKAGE_ROOT } from "../../version.js";
import { installUnicodeAux } from "./mac-aux-app.js";
import { hasAquaSession, launchInAquaGui, needsAquaBridge, toolEnv } from "./mac-aqua-launch.js";
import { openMacChannel } from "./mac-private-channel.js";
import { MacUnicodeInput } from "./mac-unicode-input.js";
import { serviceLogger } from "../../common/logger.js";
import { APP_DIR } from "../../common/paths.js";
import {
  DesktopError,
  type RemoteDesktopAdapter,
  type DesktopCapture,
  type DesktopCallbacks,
  type DesktopCredentials,
  type DesktopProbe,
  type DesktopLayout,
} from "./adapter.js";

const execute = promisify(execFile);
const compiler = "/usr/bin/swiftc";
const flags = ["-O", "-swift-version", "5"];
async function compile(signal: AbortSignal) {
  const name = "rfb-vt-bridge";
  const source = join(PROXY_PACKAGE_ROOT, "assets", "macos", name + ".swift");
  const opts = { env: toolEnv, timeout: 5000, signal, maxBuffer: 128 * 1024 };
  const version = await (async () => {
    await execute("/usr/bin/xcode-select", ["-p"], opts);
    await execute("/usr/bin/xcrun", ["--find", "swiftc"], opts);
    return (await execute(compiler, ["--version"], opts)).stdout;
  })().catch(() => {
    throw new DesktopError("missing_tools");
  });
  const hash = createHash("sha256")
    .update(await readFile(source))
    .update(JSON.stringify({ arch: process.arch, flags, version }))
    .digest("hex");
  const dir = join(APP_DIR, "cache", "remote-desktop");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.())
    throw new DesktopError("compile_failed");
  await chmod(dir, 0o700);
  const file = join(dir, hash);
  async function cached() {
    const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!stat) return false;
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o700 ||
      !stat.size
    )
      throw new DesktopError("compile_failed");
    return true;
  }
  if (await cached()) return file;
  const staging = await mkdtemp(join(dir, ".compile-"));
  const temp = join(staging, name);
  try {
    await execute(compiler, [...flags, source, "-o", temp], { ...opts, timeout: 75000 });
    await chmod(temp, 0o700);
    try {
      await link(temp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await cached())) throw error;
    }
    return file;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// ARD security type 30 fixes the wire format. Keep the legacy suite local
// to this handshake. The helper receives no reusable password or private key.
export function ardResponse(
  credentials: DesktopCredentials,
  generator: number,
  challenge: Buffer,
): Buffer {
  const length = challenge.byteLength / 2;
  const fields = [credentials.username, credentials.password];
  if (fields.some((v) => !v || v.includes("\0") || Buffer.byteLength(v) > 63))
    throw new DesktopError("auth_failed");
  if (
    !Number.isInteger(length) ||
    length < 64 ||
    length > 512 ||
    !Number.isInteger(generator) ||
    generator < 2 ||
    generator > 65535
  )
    throw new DesktopError("unsupported_server");
  const exchange = createDiffieHellman(challenge.subarray(0, length), generator);
  const publicKey = exchange.generateKeys();
  const secret = exchange.computeSecret(challenge.subarray(length));
  const key = createHash("md5").update(secret).digest();
  secret.fill(0);
  const plain = randomBytes(128);
  try {
    fields.forEach((value, i) => {
      const offset = i * 64;
      plain[offset + plain.write(value, offset, 63, "utf8")] = 0;
    });
    const cipher = createCipheriv("aes-128-ecb", key, null).setAutoPadding(false);
    return Buffer.concat([
      cipher.update(plain),
      cipher.final(),
      Buffer.alloc(length - publicKey.length),
      publicKey,
    ]);
  } finally {
    key.fill(0);
    plain.fill(0);
  }
}

// Never log raw helper headers, text, credentials or binary payloads.
const helperFailure = z.object({
  code: RemoteDesktopFailure.catch("protocol"),
  stage: z
    .enum(["create", "checked", "encode", "packetize", "idr_timeout"])
    .optional()
    .catch(undefined),
  osStatus: z.int32().optional().catch(undefined),
});

const rejection = z
  .enum(["edge", "paused", "deadline", "paste", "locked", "invalid"])
  .catch("invalid");
type Rejection = z.infer<typeof rejection>;
type InputOp = "input" | "prepare_unicode" | "clipboard_sync" | "select_display";

type Header = {
  preciseScroll?: unknown;
  displays?: unknown;
  activeDisplayId?: unknown;
  reason?: unknown;
  type: string;
  consoleUUID?: string;
  bytes: number;
  generator: number;
  generation: number;
  locked: boolean;
  edge: number;
  syncId: number;
  serial: number;
  ok: boolean;
  utf8: boolean;
  keyframe: boolean;
  durationMs: number;
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
};
function readLayout(header: Header): DesktopLayout | undefined {
  const { displays, activeDisplayId, sourceWidth, sourceHeight } = header;
  const layout = RemoteDesktopDisplaysSchema.safeParse({ displays, activeDisplayId });
  if (
    !layout.success ||
    ![sourceWidth, sourceHeight].every((n) => Number.isInteger(n) && n >= 2 && n <= 65535) ||
    sourceWidth * sourceHeight > 36_000_000
  )
    return;
  const active = layout.data.displays.find((d) => d.id === activeDisplayId);
  if (active && (active.width !== sourceWidth || active.height !== sourceHeight)) return;
  return { ...layout.data, sourceWidth, sourceHeight };
}
class NativeReader {
  private line = Buffer.alloc(0);
  private header?: Header;
  private body: Buffer = Buffer.alloc(0);
  private offset = 0;
  push(chunk: Buffer, handle: (header: Header, body: Buffer) => void) {
    while (chunk.byteLength) {
      if (!this.header) {
        const i = chunk.indexOf(10);
        const n = i < 0 ? chunk.length : i;
        if (this.line.length + n > 4096) throw new DesktopError("protocol");
        this.line = Buffer.concat([this.line, chunk.subarray(0, n)]);
        if (i < 0) return;
        const header = JSON.parse(this.line.toString()) as Header;
        this.line = Buffer.alloc(0);
        if (
          !Number.isInteger(header.bytes) ||
          header.bytes < 0 ||
          header.bytes > DEVICE_PREVIEW_FRAME_MAX_BYTES
        )
          throw new DesktopError("protocol");
        this.header = header;
        this.body = Buffer.allocUnsafe(header.bytes);
        this.offset = 0;
        chunk = chunk.subarray(i + 1);
      }
      const n = chunk.copy(this.body, this.offset);
      this.offset += n;
      chunk = chunk.subarray(n);
      if (this.offset === this.body.length) {
        const header = this.header;
        this.header = undefined;
        handle(header, this.body);
      }
    }
  }
}

export class MacOsScreenSharingAdapter implements RemoteDesktopAdapter {
  readonly resumable = true;
  readonly legacyResumable = false;
  private readonly stop = new AbortController();
  private tool?: Promise<string>;
  private unicodeTool?: Promise<string>;
  private readonly inputs = new Set<MacUnicodeInput>();
  private ensureUnicodeTool() {
    this.unicodeTool ??= installUnicodeAux(this.stop.signal).catch((error) => {
      this.unicodeTool = undefined;
      throw error;
    });
    return this.unicodeTool;
  }
  private readonly active = new Set<ChildProcess>();
  // The login form can outlive the Proxy process that answered the probe.
  private ensureTool() {
    if (this.stop.signal.aborted) throw new DesktopError("disconnected");
    if (process.platform !== "darwin") throw new DesktopError("platform_unsupported");
    this.tool ??= compile(this.stop.signal).catch((error) => {
      this.tool = undefined;
      throw error instanceof DesktopError ? error : new DesktopError("compile_failed");
    });
    return this.tool;
  }
  async probe(): Promise<DesktopProbe> {
    const { username, uid } = userInfo();
    try {
      const file = await this.ensureTool();
      const { stdout } = await execute(file, ["--probe"], {
        signal: this.stop.signal,
        timeout: 6500,
        maxBuffer: 8192,
        env: toolEnv,
      });
      if (JSON.parse(stdout).type !== "probe") throw new DesktopError("protocol");
      if ((await needsAquaBridge()) && !(await hasAquaSession(uid, this.stop.signal)))
        return { kind: "probe", username, state: "desktop_login_required" };
      return { kind: "probe", username, state: "ready" };
    } catch (error) {
      if (
        error instanceof DesktopError &&
        (error.code === "missing_tools" || error.code === "platform_unsupported")
      )
        return { kind: "probe", state: error.code, username };
      if (error instanceof DesktopError) throw error;
      const state = (error as { stdout?: string }).stdout?.includes("unsupported_server")
        ? "unsupported_server"
        : "setup_required";
      return { kind: "probe", state, username };
    }
  }

  async open(
    credentials: DesktopCredentials,
    callbacks: DesktopCallbacks,
    signal: AbortSignal,
    version: DesktopVersion = 1,
  ): Promise<DesktopCapture> {
    signal = AbortSignal.any([signal, this.stop.signal]);
    const args = version >= 2 ? ["--desktop-v2"] : [];
    if (version >= 3) args.push("--desktop-v3");
    if (version >= 5) args.push("--desktop-v5");
    let bridge: Awaited<ReturnType<typeof openMacChannel>> | undefined;
    let path: string;
    try {
      signal.throwIfAborted();
      const aqua = await needsAquaBridge();
      if (aqua && !(await hasAquaSession(userInfo().uid, signal))) {
        signal.throwIfAborted();
        throw new DesktopError("desktop_login_required");
      }
      signal.throwIfAborted();
      path = await this.ensureTool();
      signal.throwIfAborted();
      if (aqua) {
        bridge = await openMacChannel("bridge", signal, (bootstrap, opening) =>
          launchInAquaGui({
            labelPrefix: "top.vita-tools.dev-anywhere.desktop",
            programArguments: [path, ...args, "--bootstrap", bootstrap],
            env: toolEnv,
            signal: opening,
          }),
        );
        signal.throwIfAborted();
        if (bridge.socket.destroyed) throw new DesktopError("disconnected");
      }
    } catch (error) {
      credentials.password = credentials.username = "";
      bridge?.socket.destroy();
      void bridge?.job?.bootout();
      throw error instanceof DesktopError ? error : new DesktopError("disconnected");
    }
    return new Promise((resolve, reject) => {
      const proc = bridge
        ? undefined
        : spawn(path, args, {
            env: toolEnv,
            stdio: ["pipe", "pipe", "ignore", "pipe"],
          });
      if (proc) this.active.add(proc);
      const pipe = proc?.stdio[3] as Writable | null | undefined;
      const stdin = bridge?.socket ?? proc?.stdin,
        stdout = bridge?.socket ?? proc?.stdout;
      const reader = new NativeReader();
      let lastRejection = -Infinity;
      const pending = new Map<
        number,
        { op: InputOp; done: (ok: boolean, reason?: Rejection) => void; timer: NodeJS.Timeout }
      >();
      let ready = false,
        preciseScroll = false,
        closed = false,
        locked = false,
        utf8 = false,
        edge = 0,
        serial = 0,
        generation = 0,
        answered = false;
      let unicode: MacUnicodeInput | undefined;
      let layout: DesktopLayout | undefined;
      const authTimer = setTimeout(() => finish("timeout"), 15_000).unref();
      const abort = () => finish("disconnected");
      const finish = (code: DesktopError["code"], notify = true) => {
        if (closed) return;
        closed = true;
        clearTimeout(authTimer);
        signal.removeEventListener("abort", abort);
        for (const p of pending.values()) {
          clearTimeout(p.timer);
          p.done(false);
        }
        pending.clear();
        if (unicode) {
          this.inputs.delete(unicode);
          unicode.pause();
        }
        credentials.password = "";
        credentials.username = "";
        stdin?.destroy();
        pipe?.destroy();
        if (proc) this.terminate(proc);
        void bridge?.job?.bootout();
        if (!ready) reject(new DesktopError(code));
        else if (notify) callbacks.event({ kind: "closed", code });
      };
      if (proc) {
        proc.once("error", abort);
        proc.once("close", () => {
          this.active.delete(proc);
          abort();
        });
        for (const stream of [stdin, stdout, pipe]) stream?.on("error", abort);
      } else {
        bridge?.socket.once("error", abort);
        bridge?.socket.once("close", abort);
      }
      if (!stdin || !stdout || (!bridge && !pipe)) return finish("disconnected");
      const write = (command: unknown) => {
        if (closed || !stdin.writable || stdin.writableLength > 128 * 1024) {
          finish("disconnected");
          return;
        }
        stdin.write(JSON.stringify(command) + "\n");
      };
      const acknowledged = (command: {
        type: InputOp;
        input?: RemoteDesktopInput;
        displayId?: string;
        syncId?: number | null;
      }) =>
        new Promise<boolean>((done, reject) => {
          if (closed || pending.size >= 32) return done(false);
          const id = ++serial;
          const timer = setTimeout(() => finish("timeout"), 3000).unref();
          // A missing Extended Clipboard Request is an actual paste failure.
          // Other operations can hit a transient barrier during capture or paste.
          const transient =
            version >= 3 &&
            (command.type === "prepare_unicode" ||
              (command.type === "input" &&
                command.input?.kind !== "text" &&
                command.input?.kind !== "release"));
          pending.set(id, {
            timer,
            op: command.type,
            done: (ok, reason) => {
              if (
                transient &&
                (reason === "edge" ||
                  reason === "paused" ||
                  reason === "deadline" ||
                  reason === "paste")
              )
                reject(new DesktopError("busy"));
              else done(ok);
            },
          });
          write({ ...command, edge, serial: id });
        });
      const capture: DesktopCapture = {
        get preciseScroll() {
          return preciseScroll;
        },
        get layout() {
          return layout;
        },
        selectDisplay: (displayId) =>
          version >= 3
            ? acknowledged({ type: "select_display", displayId })
            : Promise.resolve(false),
        get locked() {
          return locked;
        },
        get utf8() {
          return utf8;
        },
        get unicodeInput() {
          return unicode?.availability ?? "unavailable";
        },
        requestUnicodeAccess: () => unicode?.requestAccess() ?? Promise.resolve(false),
        typeUnicode: async (text, valid) => {
          const current = edge;
          if (!unicode || locked || !(await acknowledged({ type: "prepare_unicode" })))
            return false;
          if (closed || current !== edge || locked || !valid()) return false;
          return unicode.type(text);
        },
        capture: (hd, settings) => {
          if (!closed && !locked) unicode?.resume();
          write({
            type: "capture",
            hd,
            generation: ++generation,
            edge,
            ...(version >= 2 ? settings : undefined),
          });
        },
        tune: (rate) => write({ type: "bitrate", generation, ...rate }),
        clipboardSync: (syncId) => acknowledged({ type: "clipboard_sync", syncId }),
        pause: () => {
          unicode?.pause();
          ++generation;
          write({ type: "pause" });
        },
        resync: () => write({ type: "resync" }),
        input: (input: RemoteDesktopInput) => acknowledged({ type: "input", input }),
        close: () => finish("disconnected", false),
      };
      const handle = (h: Header, body: Buffer) => {
        if (closed) return;
        if (h.type === "error") {
          const { code, stage, osStatus } = helperFailure.parse(h);
          serviceLogger.warn({ code, stage, osStatus }, "Remote desktop helper failed");
          return finish(code);
        }
        if (h.type === "challenge" && !answered && !ready) {
          answered = true;
          const response = ardResponse(credentials, h.generator, body);
          credentials.username = "";
          credentials.password = "";
          const clear = () => {
            response.fill(0);
          };
          try {
            if (bridge) {
              // The same socket carries commands only after the helper's ready record.
              write({ type: "challenge_response", bytes: response.length });
              if (closed) clear();
              else bridge.socket.write(response, clear);
            } else pipe!.end(response, clear);
          } catch {
            clear();
            finish("disconnected");
          }
          return;
        }
        if (h.type === "ready" && answered && !ready) {
          preciseScroll = version >= 5 && h.preciseScroll === true;
          if (version >= 3) {
            layout = readLayout(h);
            if (!layout) return finish("protocol");
          }
          if (version >= 2) {
            if (typeof h.locked !== "boolean" || h.edge !== 0 || typeof h.utf8 !== "boolean")
              return finish("protocol");
            locked = h.locked;
            utf8 = h.utf8;
            if (h.consoleUUID && typeof h.consoleUUID === "string" && h.consoleUUID.length <= 128) {
              unicode = new MacUnicodeInput(
                () => this.ensureUnicodeTool(),
                h.consoleUUID,
                (state) => {
                  if (!closed && !locked)
                    callbacks.event({ kind: "unicode_input", unicodeInput: state });
                },
              );
              this.inputs.add(unicode);
              if (!locked) unicode.resume();
            }
          }
          ready = true;
          clearTimeout(authTimer);
          resolve(capture);
          return;
        }
        if (!ready) return finish("protocol");
        // A quality change can occur between the SPS/PPS record and its IDR.
        // Never pass the second half of that older pair into a new profile.
        if (
          (h.type === "frame" || h.type === "configuration" || h.type === "size") &&
          h.generation !== generation
        )
          return;
        switch (h.type) {
          case "configuration":
          case "frame":
            callbacks.packet({
              configuration: h.type === "configuration",
              keyframe: !!h.keyframe,
              durationMs: h.durationMs ?? 0,
              annexB: body,
            });
            break;
          case "size":
            callbacks.event({
              kind: "size",
              width: h.width,
              height: h.height,
              sourceWidth: h.sourceWidth,
              sourceHeight: h.sourceHeight,
            });
            break;
          case "displays": {
            const next = readLayout(h);
            if (version < 3 || !next || h.edge !== edge + 1) return finish("protocol");
            ++generation;
            edge = h.edge;
            layout = next;
            unicode?.pause();
            callbacks.event({ kind: "displays", layout });
            break;
          }
          case "lock":
            if (
              version === 1 ||
              typeof h.locked !== "boolean" ||
              h.locked === locked ||
              h.edge !== edge + 1
            )
              return finish("protocol");
            ++generation;
            locked = h.locked;
            edge = h.edge;
            unicode?.pause();
            callbacks.event({ kind: "lock", locked });
            break;
          case "clipboard_text": {
            try {
              if (
                version === 1 ||
                locked ||
                h.edge !== edge ||
                !Number.isSafeInteger(h.syncId) ||
                body.byteLength > 16384
              )
                break;
              const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
              if (validDesktopText(text))
                callbacks.event({ kind: "clipboard_text", syncId: h.syncId, text });
            } finally {
              body.fill(0);
            }
            break;
          }
          case "clipboard":
            utf8 = h.utf8;
            callbacks.event({ kind: "clipboard", utf8: h.utf8 });
            break;
          case "ack": {
            const p = pending.get(h.serial);
            if (p) {
              pending.delete(h.serial);
              clearTimeout(p.timer);
              const reason = h.ok === false ? rejection.parse(h.reason) : undefined;
              if (reason && performance.now() - lastRejection >= 2000) {
                lastRejection = performance.now();
                serviceLogger.warn({ reason, op: p.op }, "Remote desktop helper rejected input");
              }
              p.done(h.ok === true, reason);
            }
            break;
          }
          default:
            finish("protocol");
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      stdout.on("data", (data: Buffer) => {
        try {
          reader.push(data, handle);
        } catch (error) {
          finish(error instanceof DesktopError ? error.code : "protocol");
        }
      });
      bridge?.socket.resume();
    });
  }

  private terminate(proc: ChildProcess) {
    if (proc.exitCode !== null || proc.signalCode !== null || proc.killed) return;
    proc.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }, 1000).unref();
    proc.once("close", () => clearTimeout(timer));
  }
  dispose() {
    this.stop.abort();
    for (const input of this.inputs) input.pause();
    this.inputs.clear();
    for (const proc of this.active) this.terminate(proc);
  }
}
