import { spawn, type ChildProcess } from "node:child_process";
import type { Logger } from "pino";
import { IS_DEV } from "./env.js";
import { isRemoteRelay } from "./network-address.js";
import { loadProxyRuntimeEnv } from "./runtime-env.js";

const RETRY_DELAYS_MS = [1_000, 5_000, 30_000];
const STABLE_RUN_MS = 10 * 60_000;

interface KeepAwakeOptions {
  profileName: string;
  relayUrl: string;
  keepAwakeOnAc?: boolean;
  logger: Pick<Logger, "info" | "warn">;
  platform?: NodeJS.Platform;
  packagedRuntime?: boolean;
}

interface StopDetails {
  code?: string;
  error?: string;
  exitCode?: number | null;
  signal?: string | null;
}

function policy(options: KeepAwakeOptions) {
  const env = loadProxyRuntimeEnv();
  if (env.keepAwakeOnAc === "invalid") {
    options.logger.warn("Ignoring invalid DEV_ANYWHERE_KEEP_AWAKE_ON_AC (expected 0/1/false/true)");
  }
  if (env.isVitest || env.isCI) return { enabled: false, source: "test" };
  if (typeof env.keepAwakeOnAc === "boolean") {
    return { enabled: env.keepAwakeOnAc, source: "env" };
  }
  if (options.keepAwakeOnAc !== undefined) {
    return { enabled: options.keepAwakeOnAc, source: "file" };
  }
  const enabled =
    (options.packagedRuntime ?? !IS_DEV) &&
    options.profileName !== "quick-tunnel" &&
    isRemoteRelay(options.relayUrl);
  return { enabled, source: "default" };
}

// powerd applies -s only on AC. Keep the same assertion across power and Relay changes.
export function startMacKeepAwake(options: KeepAwakeOptions): { dispose(): void } | undefined {
  if ((options.platform ?? process.platform) !== "darwin") return;
  const { logger } = options;
  const decision = policy(options);
  logger.info(decision, "AC keep-awake policy");
  if (!decision.enabled) return;

  let child: ChildProcess | undefined;
  let retry: NodeJS.Timeout | undefined;
  let failures = 0;
  let disposed = false;

  function failed(details: StopDetails) {
    if (disposed) return;
    const permanent = details.code === "ENOENT" || details.code === "EACCES";
    const delay = permanent ? undefined : RETRY_DELAYS_MS[failures];
    if (delay === undefined) {
      logger.warn(details, "AC keep-awake unavailable; no further retries");
      return;
    }
    failures++;
    logger.warn({ ...details, retry: failures, delayMs: delay }, "AC keep-awake stopped; retrying");
    retry = setTimeout(start, delay);
    retry.unref();
  }

  function start(): void {
    retry = undefined;
    if (disposed) return;
    let current: ChildProcess;
    try {
      current = spawn("/usr/bin/caffeinate", ["-s", "-w", String(process.pid)], {
        stdio: "ignore",
        detached: false,
      });
    } catch (error) {
      failed({ code: (error as NodeJS.ErrnoException | undefined)?.code, error: String(error) });
      return;
    }
    child = current;
    const startedAt = performance.now();
    current.once("spawn", () => {
      if (child === current) logger.info({ pid: current.pid }, "AC keep-awake started");
    });
    // A failed spawn emits both error and close. Only the current child owns a retry.
    function finish(details: StopDetails) {
      if (child !== current) return;
      child = undefined;
      if (performance.now() - startedAt >= STABLE_RUN_MS) failures = 0;
      failed(details);
    }
    current.on("error", (error: NodeJS.ErrnoException) =>
      finish({ code: error.code, error: String(error) }),
    );
    current.once("close", (exitCode, signal) => finish({ exitCode, signal }));
    current.unref();
  }

  start();
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(retry);
      const current = child;
      child = undefined;
      if (!current?.pid || current.exitCode !== null || current.signalCode !== null) return;
      try {
        if (current.kill("SIGTERM")) logger.info({ pid: current.pid }, "AC keep-awake stopping");
        else logger.warn({ pid: current.pid }, "Could not signal AC keep-awake process");
      } catch (error) {
        // -w still releases the assertion when this daemon exits.
        logger.warn({ error: String(error) }, "AC keep-awake stop failed");
      }
    },
  };
}
