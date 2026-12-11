import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { HistorySessionIdentity, ProviderId } from "@dev-anywhere/shared";
import trash from "trash";
import { prepareCommandLaunch } from "../../common/command-launch.js";
import { findCodexActiveWriter } from "../../common/codex-active-writer.js";
import { serviceLogger } from "../../common/logger.js";
import { resolveAntigravityCommand } from "../../providers/antigravity.js";
import { scanClaudeHistory } from "./claude.js";
import { readCodexSessionId } from "./codex.js";
import { scanCursorHistory } from "./cursor.js";
import { collectJsonlFiles } from "./files.js";
import { scanKimiHistory } from "./kimi.js";
import {
  claudeProjectsDir,
  codexSessionsDir,
  cursorAcpSessionsDir,
  kimiSessionsDir,
} from "./paths.js";
import { buildHistoryCatalog } from "./catalog.js";
import { nativeSessionKey, SAFE_SESSION_ID_PATTERN } from "./types.js";

const execFileAsync = promisify(execFile);

interface TrashTarget {
  root: string;
  primary: string[];
  related?: string[];
}

type HistoryTrashResult = HistorySessionIdentity & { error?: string };

class HistoryTrashError extends Error {}

async function collectTargets(
  provider: ProviderId,
  ids: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<Map<string, TrashTarget>> {
  const targets = new Map<string, TrashTarget>();
  if (provider === "codex") {
    const root = dirname(codexSessionsDir());
    for (const folder of ["sessions", "archived_sessions"]) {
      for (const file of await collectJsonlFiles(join(root, folder))) {
        const id = await readCodexSessionId(file).catch(() => undefined);
        if (!id || !ids.has(id)) continue;
        const current = targets.get(id);
        if (current) current.primary.push(file);
        else targets.set(id, { root, primary: [file] });
      }
    }
    return targets;
  }

  if (provider === "antigravity") {
    const cwd = homedir();
    const root = join(cwd, ".gemini", "antigravity-cli");
    const launch = prepareCommandLaunch(
      resolveAntigravityCommand(env, cwd),
      ["conversations", "list", "--limit", "0"],
      env,
      process.platform,
      cwd,
    );
    const { stdout } = await execFileAsync(launch.command, launch.args, {
      cwd,
      env: launch.env,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    for (const line of stdout.split(/\r?\n/)) {
      const match =
        /^\s*([A-Za-z0-9_-]+)\s+.+?\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+idle(?:\s|$)/.exec(line);
      const id = match?.[1];
      if (!id || !ids.has(id)) continue;
      const database = join(root, "conversations", `${id}.db`);
      targets.set(id, {
        root,
        primary: [database, join(root, "conversations", `${id}.pb`)],
        related: [`${database}-wal`, `${database}-shm`, join(root, "brain", id)],
      });
    }
    return targets;
  }

  if (provider === "grok") {
    throw new HistoryTrashError("Grok 的历史可能同步到云端，当前无法移入系统回收站");
  }

  const root =
    provider === "claude"
      ? claudeProjectsDir()
      : provider === "kimi"
        ? kimiSessionsDir()
        : cursorAcpSessionsDir();
  const records = await (provider === "claude"
    ? scanClaudeHistory(root, ids)
    : provider === "kimi"
      ? scanKimiHistory(root, ids)
      : scanCursorHistory(root, ids));
  const visible = new Set(buildHistoryCatalog(records).map((record) => record.id));
  for (const record of records) {
    if (!visible.has(record.id) || !record.sourcePath || record.kind === "internal") continue;
    const target = targets.get(record.id) ?? { root, primary: [], related: [] };
    target.primary.push(record.sourcePath);
    if (provider === "claude") target.related?.push(join(dirname(record.sourcePath), record.id));
    targets.set(record.id, target);
  }
  return targets;
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function verifiedPaths(
  root: string,
  paths: readonly string[],
  kind: "file" | "directory" | "either",
): Promise<string[]> {
  const canonicalRoot = await realpath(root);
  const verified: string[] = [];
  for (const path of paths) {
    const location = relative(root, path);
    if (!location || location === ".." || location.startsWith(`..${sep}`) || isAbsolute(location)) {
      throw new HistoryTrashError("无法确认会话记录的位置");
    }
    const info = await statIfPresent(path);
    if (!info) continue;
    const isExpectedKind =
      (kind !== "directory" && info.isFile()) || (kind !== "file" && info.isDirectory());
    if (!isExpectedKind || (await realpath(path)) !== join(canonicalRoot, location)) {
      throw new HistoryTrashError("无法安全移入回收站：会话记录包含链接或特殊文件");
    }
    verified.push(path);
  }
  return verified;
}

export async function trashSessionHistory(
  sessions: HistorySessionIdentity[],
  env: NodeJS.ProcessEnv,
  isActive: (session: HistorySessionIdentity) => boolean,
): Promise<HistoryTrashResult[]> {
  const identities = new Map(sessions.map((session) => [nativeSessionKey(session), session]));
  const selectedByProvider = new Map<ProviderId, Set<string>>();
  for (const session of identities.values()) {
    if (!SAFE_SESSION_ID_PATTERN.test(session.id)) continue;
    const ids = selectedByProvider.get(session.provider) ?? new Set();
    ids.add(session.id);
    selectedByProvider.set(session.provider, ids);
  }

  const targetsByProvider = new Map<ProviderId, Map<string, TrashTarget> | string>();
  await Promise.all(
    Array.from(selectedByProvider, async ([provider, ids]) => {
      try {
        targetsByProvider.set(provider, await collectTargets(provider, ids, env));
      } catch (error) {
        targetsByProvider.set(
          provider,
          error instanceof HistoryTrashError ? error.message : "无法确认 Agent 的本机会话记录",
        );
      }
    }),
  );

  const results: HistoryTrashResult[] = [];
  for (const session of identities.values()) {
    try {
      const providerTargets = targetsByProvider.get(session.provider);
      if (typeof providerTargets === "string") throw new HistoryTrashError(providerTargets);
      const target = providerTargets?.get(session.id);
      if (!target)
        throw new HistoryTrashError(
          session.provider === "antigravity"
            ? "会话正在使用，或未找到可移入回收站的本机记录"
            : "未找到可移入回收站的本机记录",
        );
      const primary = await verifiedPaths(
        target.root,
        target.primary,
        session.provider === "kimi" || session.provider === "cursor" ? "directory" : "file",
      );
      const related = await verifiedPaths(target.root, target.related ?? [], "either");
      if (primary.length === 0) throw new HistoryTrashError("未找到可移入回收站的本机记录");
      if (
        isActive(session) ||
        (session.provider === "codex" && findCodexActiveWriter(session.id, env))
      ) {
        throw new HistoryTrashError("会话正在使用，请关闭后重试");
      }
      // Keep the resumable transcript in place if moving its companion files fails.
      if (related.length) await trash(related, { glob: false });
      await trash(primary, { glob: false });
      const remaining = await Promise.all([...primary, ...related].map(statIfPresent));
      if (remaining.some(Boolean))
        throw new Error("Some history files remain in their original locations");
      results.push(session);
    } catch (error) {
      if (!(error instanceof HistoryTrashError)) {
        serviceLogger.warn(
          { provider: session.provider, error: String(error) },
          "Could not move session history to the system trash",
        );
      }
      results.push({
        ...session,
        error:
          error instanceof HistoryTrashError
            ? error.message
            : "未能完整移入系统回收站，请检查回收站后重试",
      });
    }
  }
  return results;
}
