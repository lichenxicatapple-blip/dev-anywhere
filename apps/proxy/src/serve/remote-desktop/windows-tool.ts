import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect as connectSocket, type Socket } from "node:net";
import { dirname, join, win32 } from "node:path";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
import { APP_DIR, PROFILE_NAME, WINDOWS_DESKTOP_AUTH_PATH } from "../../common/paths.js";
import { PROXY_PACKAGE_ROOT } from "../../version.js";
import { DesktopError } from "./adapter.js";
import type { WindowsAccess } from "./windows-auth.js";

const execute = promisify(execFile);
export const WINDOWS_DESKTOP_SOURCES = [
  "Desktop.cs",
  "Worker.cs",
  "Capture.cs",
  "Dxgi.cs",
  "Media.cs",
  "Input.cs",
  "Clipboard.cs",
  "Service.cs",
] as const;

const compilerFlags = [
  "/nologo",
  "/noconfig",
  "/optimize+",
  "/unsafe",
  "/target:exe",
  "/platform:x64",
  "/codepage:65001",
  "/reference:System.dll",
  "/reference:System.Core.dll",
  "/reference:System.ServiceProcess.dll",
  "/reference:System.Web.Extensions.dll",
  "/reference:System.Windows.Forms.dll",
  "/reference:System.Drawing.dll",
];
const systemRoot = process.env.SystemRoot || "C:\\Windows";
const systemDrive = process.env.SystemDrive || "C:";
const programData = process.env.ProgramData || "C:\\ProgramData";
const powershellExe = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const icaclsExe = join(systemRoot, "System32", "icacls.exe");
const toolEnv = {
  SystemDrive: systemDrive,
  SystemRoot: systemRoot,
  WINDIR: systemRoot,
  ProgramData: programData,
  ComSpec: join(systemRoot, "System32", "cmd.exe"),
  PATH: `${join(systemRoot, "System32")};${join(systemRoot, "System32", "WindowsPowerShell", "v1.0")}`,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
};
const compiler = join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

export function windowsDesktopServiceIdentity(ownerSid: string, profile = PROFILE_NAME) {
  const id = createHash("sha256")
    .update(`${ownerSid.trim().toLowerCase()}\0${profile}`)
    .digest("hex")
    .slice(0, 16);
  const pipeName = `dev-anywhere-desktop-${id}`;
  return {
    id,
    profile,
    serviceName: `DevAnywhereDesktop-${id}`,
    pipeName,
    pipePath: `\\\\.\\pipe\\${pipeName}`,
    dir: win32.join(programData, "DEV Anywhere", "windows-desktop", id),
  };
}

export async function compileWindowsDesktop(
  signal: AbortSignal,
  cache = join(APP_DIR, "cache", "windows-desktop"),
) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new DesktopError("platform_unsupported");
  const csc = await lstat(compiler).catch(() => undefined);
  if (!csc?.isFile()) throw new DesktopError("missing_tools");
  const digest = createHash("sha256").update(
    JSON.stringify([process.arch, csc.size, csc.mtimeMs, compilerFlags]),
  );
  const files = WINDOWS_DESKTOP_SOURCES.map((source) =>
    join(PROXY_PACKAGE_ROOT, "assets", "windows", source),
  );
  for (const [index, file] of files.entries())
    digest.update(WINDOWS_DESKTOP_SOURCES[index]).update(await readFile(file));
  const exe = join(cache, digest.digest("hex") + ".exe");
  const valid = async () => {
    const stat = await lstat(exe).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return;
      throw e;
    });
    if (stat && (!stat.isFile() || !stat.size)) throw new DesktopError("compile_failed");
    return !!stat;
  };
  if (await valid()) return exe;
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(cache, ".build-"));
  try {
    const out = join(stage, "desktop.exe");
    await execute(compiler, [...compilerFlags, "/out:" + out, ...files], {
      cwd: stage,
      env: toolEnv,
      windowsHide: true,
      timeout: 45000,
      signal,
    });
    try {
      await link(out, exe);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || !(await valid())) throw e;
    }
    return exe;
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

const stateValues = ["ready", "locked", "inactive", "elevated", "unavailable"] as const;
const stateSchema = z.object({
  username: z.string().min(1).max(255),
  sid: z.string().optional(),
  elevated: z.boolean().optional(),
  console: z.enum(stateValues).optional(),
  state: z.enum(stateValues),
});

const serviceProbeSchema = z.strictObject({
  ok: z.literal(true),
  service: z.literal("running"),
  enabled: z.boolean(),
  hasAccessPassword: z.boolean(),
  username: z.string().min(1).max(255),
  console: z.enum(["ready", "locked", "inactive"]),
});
export type WindowsServiceProbe = z.infer<typeof serviceProbeSchema>;

export type WindowsDesktopStatus = {
  username: string;
  sid?: string;
  elevated?: boolean;
  console?: (typeof stateValues)[number];
  state: (typeof stateValues)[number];
  service?: "running" | "not_installed";
  serviceEnabled?: boolean;
  serviceHasPassword?: boolean;
  serviceConsole?: "ready" | "locked" | "inactive";
};

export type ServiceInstallOutcome =
  | { status: "installed" }
  | { status: "cancelled" }
  | { status: "locked" }
  | { status: "inactive" };

type ProcessContext = {
  state: "ready" | "inactive" | "elevated";
  sid: string;
  username: string;
};

// A per-user cache must never be executed by an elevated or Session 0
// proxy. Check the process token using pure CLR calls (zero module loading).
async function processContext(signal: AbortSignal): Promise<ProcessContext> {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new DesktopError("platform_unsupported");
  const system = join(systemRoot, "System32");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$env:PSModulePath = $PSHOME + '\\Modules'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$id = [Security.Principal.WindowsIdentity]::GetCurrent()",
    "$p = [Security.Principal.WindowsPrincipal]::new($id)",
    "$sid = if ($id.User) { $id.User.Value } else { '' }",
    "$s = if ($id.IsSystem) { 'inactive' } elseif ($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { 'elevated' } elseif ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { 'inactive' } else { 'ready' }",
    '[Console]::Out.Write($s + "`n" + $sid + "`n" + $id.Name)',
  ].join("; ");
  try {
    const result = await execute(
      powershellExe,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { cwd: system, env: toolEnv, windowsHide: true, timeout: 20000, signal, maxBuffer: 8192 },
    );
    const lines = result.stdout.replace(/\r/g, "").trim().split("\n");
    if (
      lines.length === 1 &&
      (lines[0] === "ready" || lines[0] === "inactive" || lines[0] === "elevated")
    ) {
      return { state: lines[0], sid: "", username: userInfo().username };
    }
    const [state, sid = "", username = ""] = lines;
    if (
      (state === "ready" || state === "inactive" || state === "elevated") &&
      username.length > 0
    ) {
      return { state, sid, username };
    }
  } catch {
    /* No way to establish the execution context. */
  }
  throw new DesktopError("setup_required");
}

function psSingleQuote(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

function queryPipeLine(pipePath: string, payload: object, signal: AbortSignal, timeoutMs = 1500) {
  return new Promise<string | null>((resolve) => {
    if (signal.aborted) return resolve(null);
    const socket = connectSocket(pipePath);
    let settled = false;
    let buf = "";
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(value);
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.on("error", () => finish(null));
    socket.on("connect", () => {
      socket.write(JSON.stringify(payload) + "\n");
    });
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.length > 8192) return finish(null);
      const nl = buf.indexOf("\n");
      if (nl >= 0) finish(buf.slice(0, nl));
    });
    socket.on("close", () => finish(null));
  });
}

export class WindowsDesktopTool {
  private build?: Promise<string>;
  private adminBuild?: Promise<string>;
  private context?: Promise<ProcessContext>;
  private readonly stop = new AbortController();

  constructor(
    private readonly cache?: string,
    private readonly profile = PROFILE_NAME,
  ) {}

  private check() {
    return (this.context ??= processContext(this.stop.signal).catch((error) => {
      this.context = undefined;
      throw error;
    }));
  }

  ensure() {
    return (this.build ??= this.check()
      .then((ctx) => {
        if (ctx.state !== "ready") throw new DesktopError("setup_required");
        return compileWindowsDesktop(this.stop.signal, this.cache);
      })
      .catch((error) => {
        this.build = undefined;
        throw error instanceof DesktopError ? error : new DesktopError("compile_failed");
      }));
  }

  // Elevated processes compile exclusively inside a SYSTEM+Administrators-only
  // ProgramData directory, never executing from %USERPROFILE%.
  private ensureElevatedExe() {
    return (this.adminBuild ??= (async () => {
      const root = win32.join(programData, "DEV Anywhere", "windows-desktop");
      const adminCache = win32.join(root, "cache");
      await mkdir(adminCache, { recursive: true });
      await execute(
        icaclsExe,
        [
          root,
          "/inheritance:r",
          "/grant",
          "*S-1-5-18:(OI)(CI)F",
          "/grant",
          "*S-1-5-32-544:(OI)(CI)F",
        ],
        {
          cwd: systemRoot,
          env: toolEnv,
          windowsHide: true,
          timeout: 10000,
          signal: this.stop.signal,
        },
      );
      return compileWindowsDesktop(this.stop.signal, adminCache);
    })().catch((error) => {
      this.adminBuild = undefined;
      throw error instanceof DesktopError ? error : new DesktopError("compile_failed");
    }));
  }

  async probeService(signal = this.stop.signal): Promise<WindowsServiceProbe | null> {
    const ctx = await this.check().catch(() => undefined);
    if (!ctx?.sid) return null;
    const { pipePath } = windowsDesktopServiceIdentity(ctx.sid, this.profile);
    const line = await queryPipeLine(pipePath, { type: "probe" }, signal);
    if (!line) return null;
    const parsed = (() => {
      try {
        return serviceProbeSchema.safeParse(JSON.parse(line));
      } catch {
        return null;
      }
    })();
    return parsed?.success ? parsed.data : null;
  }

  async openService(signal: AbortSignal): Promise<Socket> {
    const ctx = await this.check();
    if (!ctx.sid) throw new DesktopError("setup_required");
    const { pipePath } = windowsDesktopServiceIdentity(ctx.sid, this.profile);
    return new Promise<Socket>((resolve, reject) => {
      if (signal.aborted || this.stop.signal.aborted) return reject(new DesktopError("expired"));
      const socket = connectSocket(pipePath);
      let connected = false;
      const timer = setTimeout(() => {
        if (!connected) {
          socket.destroy();
          reject(new DesktopError("setup_required"));
        }
      }, 3000);
      timer.unref();
      const onError = () => {
        clearTimeout(timer);
        if (!connected) reject(new DesktopError("setup_required"));
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        connected = true;
        clearTimeout(timer);
        socket.removeListener("error", onError);
        resolve(socket);
      });
    });
  }

  async status(): Promise<WindowsDesktopStatus> {
    const ctx = await this.check();
    const svc = await this.probeService();
    const serviceFields = svc
      ? {
          service: "running" as const,
          serviceEnabled: svc.enabled,
          serviceHasPassword: svc.hasAccessPassword,
          serviceConsole: svc.console,
        }
      : ctx.sid
        ? { service: "not_installed" as const }
        : {};
    if (ctx.state !== "ready") {
      if (ctx.state === "elevated" && !this.cache) {
        try {
          const exe = await this.ensureElevatedExe();
          const out = await execute(exe, ["--status"], {
            cwd: dirname(exe),
            env: toolEnv,
            windowsHide: true,
            timeout: 5000,
            signal: this.stop.signal,
            maxBuffer: 8192,
          });
          const parsed = stateSchema.parse(JSON.parse(out.stdout));
          return {
            username: parsed.username,
            sid: parsed.sid ?? ctx.sid,
            elevated: true,
            console: parsed.console ?? "ready",
            state: parsed.console ?? "elevated",
            ...serviceFields,
          };
        } catch {
          /* Fall back to process token snapshot below. */
        }
      }
      return {
        username: svc?.username ?? ctx.username,
        ...(ctx.sid ? { sid: ctx.sid } : {}),
        elevated: ctx.state === "elevated",
        state: svc?.console ?? ctx.state,
        ...serviceFields,
      };
    }
    const exe = await this.ensure();
    try {
      const result = await execute(exe, ["--status"], {
        cwd: dirname(exe),
        env: toolEnv,
        windowsHide: true,
        timeout: 5000,
        signal: this.stop.signal,
        maxBuffer: 8192,
      });
      const parsed = stateSchema.parse(JSON.parse(result.stdout));
      return {
        username: parsed.username,
        ...(parsed.sid ? { sid: parsed.sid } : {}),
        ...(parsed.elevated !== undefined ? { elevated: parsed.elevated } : {}),
        ...(parsed.console ? { console: parsed.console } : {}),
        state: parsed.state,
        ...serviceFields,
      };
    } catch {
      throw new DesktopError("setup_required");
    }
  }

  async save(path: string, access: WindowsAccess) {
    const ctx = await this.check();
    const exe =
      ctx.state === "elevated" && !this.cache
        ? await this.ensureElevatedExe()
        : await this.ensure();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await new Promise<void>((resolve, reject) => {
      const child = spawn(exe, ["--save", path], {
        cwd: dirname(exe),
        env: toolEnv,
        windowsHide: true,
        signal: this.stop.signal,
        timeout: 5000,
        stdio: ["pipe", "ignore", "ignore"],
      });
      const fail = () => reject(new DesktopError("setup_required"));
      child.once("error", fail);
      child.once("close", (code) => (code === 0 ? resolve() : fail()));
      child.stdin.on("error", fail);
      child.stdin.end(JSON.stringify(access));
    });
  }

  private async writeStagingAuth(ownerSid: string, access: WindowsAccess) {
    const dir = dirname(WINDOWS_DESKTOP_AUTH_PATH);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stage = join(dir, `.desktop-stage-${randomBytes(12).toString("hex")}.json`);
    const payload = JSON.stringify(access);
    await writeFile(stage, payload, { mode: 0o600 });
    try {
      const grants = ["*S-1-5-18:F", "*S-1-5-32-544:F", ...(ownerSid ? [`*${ownerSid}:F`] : [])];
      await execute(icaclsExe, [stage, "/inheritance:r", ...grants.flatMap((g) => ["/grant", g])], {
        cwd: systemRoot,
        env: toolEnv,
        windowsHide: true,
        timeout: 5000,
        signal: this.stop.signal,
      });
      return stage;
    } catch (error) {
      await rm(stage, { force: true }).catch(() => {});
      throw error;
    }
  }

  private async cleanupStaging(stage: string) {
    await writeFile(stage, Buffer.alloc(256, 0)).catch(() => {});
    await rm(stage, { force: true }).catch(() => {});
  }

  // Compiles inside protected ProgramData and runs the privileged operation via signed powershell.exe.
  private async runPrivilegedAction(actionArgs: readonly string[]): Promise<"ok" | "cancelled"> {
    const ctx = await this.check();
    if (ctx.state === "elevated") {
      const exe = await this.ensureElevatedExe();
      await execute(exe, [...actionArgs], {
        cwd: dirname(exe),
        env: toolEnv,
        windowsHide: true,
        timeout: 45000,
        signal: this.stop.signal,
      });
      return "ok";
    }
    const root = win32.join(programData, "DEV Anywhere", "windows-desktop");
    const adminCache = win32.join(root, "cache");
    const files = WINDOWS_DESKTOP_SOURCES.map((s) =>
      join(PROXY_PACKAGE_ROOT, "assets", "windows", s),
    );
    const csc = await lstat(compiler).catch(() => undefined);
    if (!csc?.isFile()) throw new DesktopError("missing_tools");
    const digest = createHash("sha256").update(
      JSON.stringify([process.arch, csc.size, csc.mtimeMs, compilerFlags]),
    );
    for (const [i, file] of files.entries())
      digest.update(WINDOWS_DESKTOP_SOURCES[i]).update(await readFile(file));
    const targetExe = win32.join(adminCache, `${digest.digest("hex")}.exe`);

    const innerLines = [
      "$ErrorActionPreference = 'Stop'",
      "$env:PSModulePath = $PSHOME + '\\Modules'",
      "$ProgressPreference = 'SilentlyContinue'",
      `$root = ${psSingleQuote(root)}`,
      `$cache = ${psSingleQuote(adminCache)}`,
      `$exe = ${psSingleQuote(targetExe)}`,
      "[IO.Directory]::CreateDirectory($cache) | Out-Null",
      `& ${psSingleQuote(icaclsExe)} $root /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' /grant '*S-1-5-32-544:(OI)(CI)F' | Out-Null`,
      "if ($LASTEXITCODE -ne 0) { exit 1 }",
      "if (!(Test-Path -LiteralPath $exe -PathType Leaf)) {",
      "  $tmp = $exe + '.' + [guid]::NewGuid().ToString('N') + '.tmp.exe'",
      "  try {",
      `    & ${psSingleQuote(compiler)} ${[...compilerFlags, "/out:$tmp", ...files].map((a) => (a === "/out:$tmp" ? '"/out:$tmp"' : psSingleQuote(a))).join(" ")} | Out-Null`,
      "    if ($LASTEXITCODE -ne 0) { exit 1 }",
      "    Move-Item -LiteralPath $tmp -Destination $exe -Force -ErrorAction Stop",
      "  } finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force } }",
      "}",
      `& $exe ${actionArgs.map(psSingleQuote).join(" ")}`,
      "exit $LASTEXITCODE",
    ];
    const encodedInner = Buffer.from(innerLines.join("\n"), "utf16le").toString("base64");
    const outerScript = [
      "$ErrorActionPreference = 'Stop'",
      "$env:PSModulePath = $PSHOME + '\\Modules'",
      "$ProgressPreference = 'SilentlyContinue'",
      "try {",
      `  $p = Start-Process -FilePath ${psSingleQuote(powershellExe)} -ArgumentList @('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand',${psSingleQuote(encodedInner)}) -Verb RunAs -Wait -PassThru -ErrorAction Stop`,
      "  exit $p.ExitCode",
      "} catch [System.ComponentModel.Win32Exception] {",
      "  if ($_.Exception.NativeErrorCode -eq 1223) { exit 12 }",
      "  throw",
      "}",
    ].join("\n");
    try {
      await execute(
        powershellExe,
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(outerScript, "utf16le").toString("base64"),
        ],
        {
          cwd: systemRoot,
          env: toolEnv,
          windowsHide: true,
          timeout: 95000,
          signal: this.stop.signal,
        },
      );
      return "ok";
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code === 12) return "cancelled";
      throw new DesktopError("setup_required");
    }
  }

  async installService(access: WindowsAccess): Promise<ServiceInstallOutcome> {
    const ctx = await this.check();
    if (!ctx.sid) throw new DesktopError("setup_required");
    if (ctx.state !== "elevated") {
      const snap = await this.status();
      if (snap.state === "inactive") return { status: "inactive" };
      if (snap.state !== "ready") return { status: "locked" };
    }
    const coords = windowsDesktopServiceIdentity(ctx.sid, this.profile);
    const stage = await this.writeStagingAuth(ctx.sid, access);
    try {
      const res = await this.runPrivilegedAction([
        "--install-service",
        coords.id,
        coords.serviceName,
        coords.pipeName,
        this.profile,
        ctx.sid,
        ctx.username,
        stage,
      ]);
      return res === "cancelled" ? { status: "cancelled" } : { status: "installed" };
    } finally {
      await this.cleanupStaging(stage);
    }
  }

  async syncServiceAuth(
    access: WindowsAccess,
  ): Promise<"synced" | "not_installed" | "cancelled" | "locked"> {
    const ctx = await this.check();
    if (!ctx.sid) return "not_installed";
    const running = await this.probeService();
    if (!running) return "not_installed";
    if (ctx.state !== "elevated") {
      const snap = await this.status();
      if (snap.state !== "ready") return "locked";
    }
    const coords = windowsDesktopServiceIdentity(ctx.sid, this.profile);
    const stage = await this.writeStagingAuth(ctx.sid, access);
    try {
      const res = await this.runPrivilegedAction(["--sync-service-auth", coords.id, stage]);
      return res === "cancelled" ? "cancelled" : "synced";
    } finally {
      await this.cleanupStaging(stage);
    }
  }

  async uninstallService(): Promise<"uninstalled" | "not_installed" | "cancelled" | "locked"> {
    const ctx = await this.check();
    if (!ctx.sid) return "not_installed";
    const running = await this.probeService();
    if (!running && ctx.state !== "elevated") return "not_installed";
    if (ctx.state !== "elevated") {
      const snap = await this.status();
      if (snap.state !== "ready") return "locked";
    }
    const coords = windowsDesktopServiceIdentity(ctx.sid, this.profile);
    const res = await this.runPrivilegedAction([
      "--uninstall-service",
      coords.id,
      coords.serviceName,
    ]);
    return res === "cancelled" ? "cancelled" : "uninstalled";
  }

  async worker(signal: AbortSignal) {
    const exe = await this.ensure();
    if (signal.aborted || this.stop.signal.aborted) throw new DesktopError("expired");
    return spawn(exe, ["--worker"], {
      cwd: dirname(exe),
      env: toolEnv,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
  }

  dispose() {
    this.stop.abort();
  }
}
