import { watchFile, unwatchFile } from "node:fs";
import type { Socket } from "node:net";
import { userInfo } from "node:os";
import type { Readable, Writable } from "node:stream";
import {
  RemoteDesktopFailure,
  validDesktopText,
  type RemoteDesktopErrorCode,
} from "@dev-anywhere/shared";
import { serviceLogger } from "../../common/logger.js";
import { WINDOWS_DESKTOP_AUTH_PATH } from "../../common/paths.js";
import {
  DesktopError,
  type DesktopCapture,
  type DesktopCredentials,
  type DesktopCallbacks,
  type DesktopLayout,
  type DesktopProbe,
  type RemoteDesktopAdapter,
} from "./adapter.js";
import { NativeReader, readLayout, type Header } from "./native-reader.js";
import { readWindowsAccess, sameAccess, verifyAccessPassword } from "./windows-auth.js";
import { WindowsDesktopTool, type WindowsServiceProbe } from "./windows-tool.js";

type Tool = Pick<WindowsDesktopTool, "worker" | "status" | "dispose"> & {
  probeService?: (signal?: AbortSignal) => Promise<WindowsServiceProbe | null>;
  openService?: (signal: AbortSignal) => Promise<Socket>;
};
type Worker = Awaited<ReturnType<Tool["worker"]>>;

type Transport = {
  stdin: Writable;
  stdout: Readable;
  close: () => void;
  onExit: (fn: () => void) => void;
};

function childTransport(proc: Worker): Transport {
  return {
    stdin: proc.stdin,
    stdout: proc.stdout,
    close: () => {
      proc.stdin.end();
      const force = setTimeout(() => {
        if (proc.exitCode === null) proc.kill();
      }, 1000).unref();
      proc.once("exit", () => clearTimeout(force));
    },
    onExit: (fn) => {
      proc.once("error", fn);
      proc.once("close", fn);
    },
  };
}

function socketTransport(socket: Socket): Transport {
  return {
    stdin: socket,
    stdout: socket,
    close: () => {
      socket.end();
      const force = setTimeout(() => socket.destroy(), 1000).unref();
      socket.once("close", () => clearTimeout(force));
    },
    onExit: (fn) => {
      socket.once("error", fn);
      socket.once("close", fn);
    },
  };
}

export class WindowsDesktopAdapter implements RemoteDesktopAdapter {
  readonly platform = "win32";
  readonly resumable = true;
  private readonly lifetime = new AbortController();

  constructor(
    private readonly tool: Tool = new WindowsDesktopTool(),
    private readonly path = WINDOWS_DESKTOP_AUTH_PATH,
  ) {}

  async probe(): Promise<DesktopProbe> {
    const result: DesktopProbe = {
      kind: "probe",
      platform: this.platform,
      username: userInfo().username,
      authMethods: ["system_password"],
      state: "setup_required",
    };
    try {
      const svc = await this.tool.probeService?.(this.lifetime.signal);
      if (svc) {
        result.username = svc.username;
        if (svc.enabled && svc.hasAccessPassword) result.authMethods.unshift("access_password");
        result.state = !svc.enabled
          ? "setup_required"
          : svc.console === "ready" || svc.console === "locked"
            ? "ready"
            : "desktop_login_required";
        return result;
      }
      const access = await readWindowsAccess(this.path);
      const status = await this.tool.status();
      result.username = status.username;
      if (access.password && access.enabled) result.authMethods.unshift("access_password");
      if (access.enabled && status.state === "ready") result.state = "ready";
    } catch (e) {
      if (e instanceof DesktopError) {
        if (e.code === "missing_tools" || e.code === "compile_failed")
          result.state = "missing_tools";
        if (e.code === "platform_unsupported") result.state = e.code;
      }
    }
    return result;
  }

  async open(credentials: DesktopCredentials, callbacks: DesktopCallbacks, signal: AbortSignal) {
    const lifetime = AbortSignal.any([signal, this.lifetime.signal]);
    const independent = credentials.method === "access_password";
    try {
      if (lifetime.aborted) throw new DesktopError("expired");
      const svc = await this.tool.probeService?.(lifetime);
      if (svc && this.tool.openService) {
        if (!svc.enabled) throw new DesktopError("setup_required");
        if (independent) {
          if (
            !svc.hasAccessPassword ||
            !credentials.password ||
            credentials.password.length > 256 ||
            /\p{Cs}/u.test(credentials.password)
          ) {
            throw new DesktopError("auth_failed");
          }
        } else if (
          credentials.method !== "system_password" ||
          !credentials.username ||
          !credentials.password
        ) {
          throw new DesktopError("auth_failed");
        }
        if (lifetime.aborted) throw new DesktopError("expired");
        const socket = await this.tool.openService(lifetime);
        return await this.connect(socketTransport(socket), credentials, callbacks, lifetime, null);
      }

      const access = await readWindowsAccess(this.path);
      if (!access.enabled) throw new DesktopError("setup_required");
      if (independent) {
        if (!(await verifyAccessPassword(credentials.password, access)))
          throw new DesktopError("auth_failed");
        credentials.password = "";
        credentials.username = "";
      } else if (credentials.method !== "system_password" || !credentials.username)
        throw new DesktopError("auth_failed");
      if (lifetime.aborted) throw new DesktopError("expired");
      const proc = await this.tool.worker(lifetime);
      const current = async () =>
        sameAccess(access, await readWindowsAccess(this.path), independent);
      return await this.connect(childTransport(proc), credentials, callbacks, lifetime, current);
    } finally {
      credentials.username = "";
      credentials.password = "";
    }
  }

  private connect(
    channel: Transport,
    credentials: DesktopCredentials,
    callbacks: DesktopCallbacks,
    signal: AbortSignal,
    current: (() => Promise<boolean>) | null,
  ) {
    return new Promise<DesktopCapture>((resolve, reject) => {
      const reader = new NativeReader();
      const pending = new Map<number, { timer: NodeJS.Timeout; done: (ok: boolean) => void }>();
      let closed = false,
        ready = false,
        capturing = false,
        locked = false;
      let layout: DesktopLayout | undefined;
      let edge = 0,
        generation = 0,
        serial = 0;
      let sync: number | null = null;
      const authTimer = setTimeout(() => finish("timeout", true, "auth"), 12000).unref();
      const policyChanged = () => {
        if (!current) return;
        void current().then(
          (valid) => {
            if (!valid) finish("expired", true, "policy");
          },
          () => finish("expired", true, "policy"),
        );
      };
      const abort = () => finish("expired", false, "abort");
      const finish = (code: RemoteDesktopErrorCode, notify = true, stage?: string) => {
        if (closed) return;
        closed = true;
        clearTimeout(authTimer);
        if (current) unwatchFile(this.path, policyChanged);
        signal.removeEventListener("abort", abort);
        for (const op of pending.values()) {
          clearTimeout(op.timer);
          op.done(false);
        }
        pending.clear();
        if (notify) {
          serviceLogger.warn({ code, stage, ready }, "Windows remote desktop helper closed");
        }
        // EOF lets the worker release the user's held keys before exiting.
        channel.close();
        if (!ready) reject(new DesktopError(code));
        else if (notify) callbacks.event({ kind: "closed", code });
      };
      const write = (command: object) => {
        if (closed) return;
        const data = Buffer.from(JSON.stringify({ edge, ...command }) + "\n");
        try {
          channel.stdin.write(data, (error) => {
            data.fill(0);
            if (error) finish("disconnected", true, "stdin_write");
          });
        } catch {
          data.fill(0);
          finish("disconnected", true, "stdin_write");
        }
      };
      const acknowledged = (command: { type: string; [key: string]: unknown }) =>
        new Promise<boolean>((done) => {
          if (closed) return done(false);
          const id = ++serial;
          pending.set(id, {
            timer: setTimeout(() => finish("timeout", true, `ack_${command.type}`), 5000).unref(),
            done,
          });
          write({ ...command, serial: id });
        });
      const capture: DesktopCapture = {
        get layout() {
          return layout;
        },
        get locked() {
          return locked;
        },
        preciseScroll: true,
        utf8: true,
        unicodeInput: "ready",
        capture: (settings) => {
          capturing = true;
          write({ type: "capture", generation: ++generation, ...settings });
        },
        tune: (rate) => write({ type: "bitrate", generation, ...rate }),
        resync: () => write({ type: "resync", generation }),
        pause: () => {
          sync = null;
          capturing = false;
          write({ type: "pause", generation: ++generation });
        },
        clipboardSync: async (syncId) => {
          if (locked && syncId !== null) return false;
          sync = syncId;
          const ok = await acknowledged({ type: "clipboard_sync", syncId });
          if (!ok && sync === syncId) sync = null;
          return ok;
        },
        selectDisplay: (displayId) =>
          locked ? Promise.resolve(false) : acknowledged({ type: "select_display", displayId }),
        typeUnicode: async (text, valid) =>
          valid() &&
          acknowledged({ type: "input", input: { kind: "text", clipboard: false, text } }),
        input: (input) => acknowledged({ type: "input", input }),
        close: () => finish("disconnected", false),
      };
      const handle = (h: Header, body: Buffer) => {
        if (closed) return;
        if (h.type === "error")
          return finish(RemoteDesktopFailure.catch("disconnected").parse(h.code));
        if (h.type === "ready" && !layout) {
          layout = readLayout(h);
          if (
            !layout ||
            h.edge !== 0 ||
            typeof h.locked !== "boolean" ||
            (current !== null && h.locked !== false)
          )
            return finish("protocol");
          locked = h.locked;
          if (!current) {
            clearTimeout(authTimer);
            ready = true;
            resolve(capture);
            return;
          }
          // Recheck after the expensive password verification and helper startup.
          void current().then(
            (valid) => {
              if (closed) return;
              if (!valid) return finish("expired");
              clearTimeout(authTimer);
              ready = true;
              resolve(capture);
            },
            () => finish("expired"),
          );
          return;
        }
        if (!ready) return finish("protocol");
        if (h.type === "ack") {
          const op = pending.get(h.serial);
          if (!op) return;
          pending.delete(h.serial);
          clearTimeout(op.timer);
          op.done(h.ok === true);
          return;
        }
        if (h.type === "lock") {
          if (
            current !== null ||
            typeof h.locked !== "boolean" ||
            h.locked === locked ||
            h.edge !== edge + 1
          )
            return finish("protocol");
          edge = h.edge;
          locked = h.locked;
          sync = null;
          capturing = false;
          ++generation;
          callbacks.event({ kind: "lock", locked });
          return;
        }
        if (h.type === "displays") {
          const next = readLayout(h);
          if (!next || h.edge !== edge + 1) return finish("protocol");
          edge = h.edge;
          sync = null;
          capturing = false;
          ++generation;
          layout = next;
          callbacks.event({ kind: "displays", layout });
          return;
        }
        if (h.type === "clipboard_text") {
          try {
            if (locked || h.edge !== edge || !sync || h.syncId !== sync || body.length > 16384)
              return;
            const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
            if (validDesktopText(text))
              callbacks.event({ kind: "clipboard_text", syncId: sync, text });
          } finally {
            body.fill(0);
          }
          return;
        }
        if (!capturing || h.edge !== edge || h.generation !== generation) return;
        if (h.type === "size") {
          const { width, height, sourceWidth, sourceHeight } = h;
          if (
            !layout ||
            sourceWidth !== layout.sourceWidth ||
            sourceHeight !== layout.sourceHeight ||
            ![width, height].every((n) => Number.isInteger(n) && n >= 2 && n <= 2560 && n % 2 === 0)
          )
            return finish("protocol");
          callbacks.event({ kind: "size", width, height, sourceWidth, sourceHeight });
          return;
        }
        if (
          (h.type !== "configuration" && h.type !== "frame") ||
          !body.length ||
          !Number.isInteger(h.durationMs) ||
          h.durationMs < 0 ||
          h.durationMs > 65535
        )
          return finish("protocol");
        callbacks.packet({
          configuration: h.type === "configuration",
          keyframe: h.keyframe === true,
          durationMs: h.durationMs,
          annexB: body,
        });
      };
      channel.onExit(() => finish("disconnected"));
      channel.stdin.on("error", () => finish("disconnected"));
      channel.stdout.on("error", () => finish("disconnected"));
      channel.stdout.on("data", (chunk: Buffer) => {
        try {
          reader.push(chunk, handle);
        } catch {
          finish("protocol");
        }
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) return abort();
      if (current) watchFile(this.path, { persistent: false, interval: 250 }, policyChanged);
      write(
        credentials.method === "system_password"
          ? {
              type: "open",
              method: credentials.method,
              username: credentials.username,
              password: credentials.password,
            }
          : current === null
            ? {
                type: "open",
                method: credentials.method,
                password: credentials.password,
              }
            : { type: "open", method: credentials.method },
      );
      credentials.username = "";
      credentials.password = "";
    });
  }

  dispose() {
    this.lifetime.abort();
    this.tool.dispose();
  }
}
