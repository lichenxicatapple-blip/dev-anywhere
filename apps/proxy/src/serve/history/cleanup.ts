import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HistorySessionIdentity, ProviderId } from "@dev-anywhere/shared";
import { prepareCommandLaunch } from "../../common/command-launch.js";
import { findCodexActiveWriter } from "../../common/codex-active-writer.js";
import { serviceLogger } from "../../common/logger.js";
import { resolveCodexCommand } from "../../providers/codex.js";
import { upsertSessionHistoryMetadata } from "../session-history-metadata.js";
import { trashSessionHistory } from "./trash.js";
import { SAFE_SESSION_ID_PATTERN } from "./types.js";

const execFileAsync = promisify(execFile);
const RETRY_DELAYS_MS = [300, 800, 1500, 3000, 5000] as const;

type SubagentHistoryCleanupOutcome = "archived" | "trashed" | "hidden" | "skipped" | "failed";

interface CleanupClosedSubagentOptions {
  provider: ProviderId;
  nativeSessionId: string;
  devAnywhereSessionId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  metadataPath?: string;
  workerPid?: number;
  isActive: (session: HistorySessionIdentity) => boolean;
  isProcessAlive?: (pid: number) => boolean;
  delaysMs?: readonly number[];
  archiveCodex?: (sessionId: string, env: NodeJS.ProcessEnv) => Promise<void>;
  hasCodexWriter?: (sessionId: string, env: NodeJS.ProcessEnv) => boolean;
  trashHistory?: typeof trashSessionHistory;
}

function wait(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function defaultArchiveCodex(sessionId: string, env: NodeJS.ProcessEnv): Promise<void> {
  const cwd = process.cwd();
  const launch = prepareCommandLaunch(
    resolveCodexCommand(env, cwd),
    ["archive", sessionId],
    env,
    process.platform,
    cwd,
  );
  await execFileAsync(launch.command, launch.args, {
    cwd,
    env: launch.env,
    windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function isRetryableTrashError(error: string | undefined): boolean {
  return Boolean(error && error.includes("正在使用"));
}

function isRetryableArchiveError(error: string | undefined): boolean {
  return Boolean(error && /正在使用|busy|locked|in use|ebusy|eagain/i.test(error));
}

/**
 * Clean up a normally-closed child agent's native history without blocking
 * slot release:
 * 1. Codex: prefer reversible native `codex archive <id>`.
 * 2. Grok: history may sync to cloud and `delete` is permanent, so hide it in
 *    DEV Anywhere's history catalog instead.
 * 3. Others: move idle local history to the OS trash via `trashSessionHistory`.
 */
export async function cleanupClosedSubagentHistory(
  options: CleanupClosedSubagentOptions,
): Promise<SubagentHistoryCleanupOutcome> {
  const {
    provider,
    nativeSessionId,
    devAnywhereSessionId,
    cwd,
    env,
    metadataPath,
    workerPid,
    isActive,
    isProcessAlive = defaultIsProcessAlive,
    delaysMs = RETRY_DELAYS_MS,
    archiveCodex = defaultArchiveCodex,
    hasCodexWriter = findCodexActiveWriter,
    trashHistory = trashSessionHistory,
  } = options;
  if (!SAFE_SESSION_ID_PATTERN.test(nativeSessionId)) return "skipped";

  if (provider === "grok") {
    upsertSessionHistoryMetadata(metadataPath, {
      nativeSessionId,
      devAnywhereSessionId,
      provider,
      mode: "json",
      cwd,
      hidden: true,
      updatedAt: Date.now(),
    });
    return "hidden";
  }

  const identity: HistorySessionIdentity = { provider, id: nativeSessionId };
  let lastError: string | undefined;

  for (const delay of delaysMs) {
    await wait(delay);
    if (workerPid !== undefined && isProcessAlive(workerPid)) {
      lastError = "子进程尚未完全退出";
      continue;
    }
    if (isActive(identity)) {
      lastError = "会话仍在使用";
      continue;
    }
    if (provider === "codex") {
      if (hasCodexWriter(nativeSessionId, env)) {
        lastError = "Codex 仍在写入会话记录";
        continue;
      }
      try {
        await archiveCodex(nativeSessionId, env);
        serviceLogger.info(
          { provider, nativeSessionId, devAnywhereSessionId },
          "Archived closed subagent session history",
        );
        return "archived";
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        if (!isRetryableArchiveError(lastError)) break;
        continue;
      }
    }
    const [result] = await trashHistory([identity], env, isActive);
    if (!result?.error) {
      serviceLogger.info(
        { provider, nativeSessionId, devAnywhereSessionId },
        "Moved closed subagent session history to system trash",
      );
      return "trashed";
    }
    lastError = result.error;
    if (!isRetryableTrashError(lastError)) break;
  }

  serviceLogger.warn(
    { provider, nativeSessionId, devAnywhereSessionId, error: lastError },
    "Closed subagent history cleanup skipped or failed",
  );
  return "failed";
}
