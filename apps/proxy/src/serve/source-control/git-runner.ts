import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  ControlErrorCode,
  SOURCE_CONTROL_MAX_WORKTREES,
  isValidSourceControlRepoPath,
  type ControlErrorCodeType,
  type SourceControlWorktree,
} from "@dev-anywhere/shared";
import { truncateGitText } from "./git-records.js";

const GIT_FLAGS = [
  "--no-pager",
  "--literal-pathspecs",
  ...[
    "core.quotepath=false",
    "color.ui=false",
    "core.pager=cat",
    "diff.noprefix=false",
    "diff.mnemonicPrefix=false",
    "diff.external=",
    "diff.suppressBlankEmpty=false",
    "status.renames=copies",
    "core.fsmonitor=false",
    "log.showSignature=false",
  ].flatMap((setting) => ["-c", setting]),
];

export class SourceControlError extends Error {
  constructor(
    readonly code: ControlErrorCodeType,
    message: string,
  ) {
    super(message);
  }
}

interface GitOptions {
  maxBytes?: number;
  allowPartial?: boolean;
  input?: string;
  // Consume -z output one record at a time. In particular status must keep
  // counting changes after the response has reached its file limit.
  onRecord?: (record: string) => void;
}

function gitEnv(): NodeJS.ProcessEnv {
  // Never inherit a launcher's repository, index, pathspec or external tool.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/iu.test(key) && !/^GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)$/iu.test(key)) {
      delete env[key];
    }
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    LC_ALL: "C",
  };
}

function runGit(cwd: string, args: string[], options: GitOptions = {}): Promise<Buffer> {
  const { maxBytes = 8 * 1024 * 1024, onRecord } = options;
  return new Promise((resolve, reject) => {
    // No shell, terminal, or stderr buffer. Git diagnostics can contain paths
    // and repository data and must not be forwarded to logs or the client.
    const child = spawn("git", [...GIT_FLAGS, ...args], {
      cwd,
      env: gitEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let pending: Buffer = Buffer.alloc(0);
    let stopped = false;
    const timeout = setTimeout(() => stop(new Error("Git query timed out")), 10_000);
    function stop(error?: unknown) {
      if (stopped) return;
      stopped = true;
      clearTimeout(timeout);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill("SIGKILL");
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, size));
    }
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stdin.end(options.input);
    child.stdout.on("error", stop);
    child.stdout.on("data", (data: Buffer) => {
      if (onRecord) {
        const buf = pending.length ? Buffer.concat([pending, data]) : data;
        let start = 0;
        try {
          for (let end = buf.indexOf(0); end !== -1; end = buf.indexOf(0, start)) {
            onRecord(buf.toString("utf8", start, end));
            start = end + 1;
          }
          pending = buf.subarray(start);
          if (pending.length > 64 * 1024) stop(new Error("Invalid Git record"));
        } catch (error) {
          stop(error);
        }
        return;
      }
      if (size + data.length > maxBytes) {
        if (!options.allowPartial) return stop(new Error("Git output too large"));
        chunks.push(data.subarray(0, maxBytes - size));
        size = maxBytes;
        return stop();
      }
      chunks.push(data);
      size += data.length;
    });
    child.once("close", (code) => {
      if (stopped) return;
      clearTimeout(timeout);
      if (code !== 0 || pending.length) reject(new Error("Git query failed"));
      else resolve(Buffer.concat(chunks, size));
    });
  });
}

export interface Repository {
  repoRoot: string;
  repoName: string;
  cwdRelativePath: string;
  git: (args: string[], options?: GitOptions) => Promise<Buffer>;
}

interface ResolvedWorktree extends SourceControlWorktree {
  realRoot: string;
}

const COMMIT_OID_RE = /^[0-9a-f]{7,64}$/iu;

function toPosixPath(value: string): string {
  return value.split(sep).join("/");
}

function capWorktrees(entries: ResolvedWorktree[]): SourceControlWorktree[] | undefined {
  if (entries.length <= 1) return undefined;
  const limited =
    entries.length > SOURCE_CONTROL_MAX_WORKTREES
      ? entries.slice(0, SOURCE_CONTROL_MAX_WORKTREES)
      : entries;
  if (entries.length > SOURCE_CONTROL_MAX_WORKTREES && !limited.some((entry) => entry.current)) {
    const current = entries.find((entry) => entry.current);
    if (current) limited[limited.length - 1] = current;
  }
  return limited.map(({ realRoot: _realRoot, ...entry }) => entry);
}

export async function listWorktrees(repo: Repository): Promise<ResolvedWorktree[]> {
  const out = await repo.git(["worktree", "list", "--porcelain"], { maxBytes: 1024 * 1024 });
  const text = out.toString("utf8");
  const blocks = text.split(/\r?\n\r?\n/u);
  const seen = new Set<string>();
  const resolved: ResolvedWorktree[] = [];

  for (const block of blocks) {
    const lines = block.split(/\r?\n/u).filter(Boolean);
    if (!lines.length) continue;
    let rawPath = "";
    let oid: string | undefined;
    let branch: string | undefined;
    let detached = false;
    let bare = false;
    for (const line of lines) {
      if (line.startsWith("worktree ")) rawPath = line.slice("worktree ".length);
      else if (line.startsWith("HEAD ")) {
        const candidate = line.slice("HEAD ".length).trim();
        if (COMMIT_OID_RE.test(candidate)) oid = candidate;
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length);
        const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
        if (name) branch = truncateGitText(name, 256);
      } else if (line === "detached") detached = true;
      else if (line === "bare") bare = true;
    }
    if (!rawPath || bare || rawPath.includes("\0")) continue;
    let realRoot: string;
    try {
      realRoot = await realpath(rawPath);
    } catch {
      continue;
    }
    if (realRoot.length > 4096 || seen.has(realRoot)) continue;
    seen.add(realRoot);
    const posix = toPosixPath(realRoot);
    resolved.push({
      realRoot,
      path: posix,
      name: truncateGitText(basename(realRoot), 256) || posix.slice(0, 256),
      ...(branch ? { branch } : {}),
      ...(detached ? { detached: true } : {}),
      ...(oid ? { oid } : {}),
      ...(realRoot === repo.repoRoot ? { current: true } : {}),
    });
  }
  return resolved;
}

export function formatWorktrees(entries: ResolvedWorktree[]): SourceControlWorktree[] | undefined {
  return capWorktrees(entries);
}

function inside(root: string, path: string): string {
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
    throw new SourceControlError(ControlErrorCode.INVALID_PATH, "Path outside repository");
  }
  return rel.split(sep).join("/");
}

async function discover(cwd: string): Promise<Repository | undefined> {
  if (!cwd) return;
  try {
    const dir = await realpath(cwd);
    const top = await runGit(dir, ["rev-parse", "--show-toplevel"], { maxBytes: 16_384 });
    const repoRoot = await realpath(top.toString().replace(/\r?\n$/u, ""));
    const cwdRelativePath = inside(repoRoot, dir);
    if (
      repoRoot.length > 4096 ||
      (cwdRelativePath && !isValidSourceControlRepoPath(cwdRelativePath))
    )
      return;

    // Even read-only status/diff can run a configured clean/process filter.
    // Override these driver commands without touching the user's config.
    const names = await runGit(repoRoot, ["config", "--name-only", "-z", "--list"]);
    const filters = [...new Set(names.toString().split("\0"))]
      .filter((key) => /^filter\..+\.(clean|process|smudge|required)$/iu.test(key))
      .flatMap((key) => ["-c", key + (key.endsWith(".required") ? "=false" : "=")]);
    return {
      repoRoot,
      repoName: truncateGitText(basename(repoRoot), 256),
      cwdRelativePath,
      git: (args, options) => runGit(repoRoot, [...filters, ...args], options),
    };
  } catch {
    return;
  }
}

const discoveries = new Map<string, Promise<Repository | undefined>>();
const queues = new Map<string, { active: number; waiting: Array<() => void> }>();

function busy(): never {
  throw new SourceControlError(ControlErrorCode.RATE_LIMITED, "Too many Git queries");
}

async function discoverCached(cwd: string): Promise<Repository | undefined> {
  let discovery = discoveries.get(cwd);
  if (!discovery) {
    if (discoveries.size >= 8) busy();
    discovery = discover(cwd).finally(() => discoveries.delete(cwd));
    discoveries.set(cwd, discovery);
  }
  return discovery;
}

async function withQueue<T>(key: string, work: () => Promise<T>): Promise<T> {
  const queue = queues.get(key) ?? { active: 0, waiting: [] };
  queues.set(key, queue);
  if (queue.active < 2) queue.active++;
  else {
    if (queue.waiting.length >= 10) busy();
    await new Promise<void>((resolve) => queue.waiting.push(resolve));
  }
  try {
    return await work();
  } finally {
    const next = queue.waiting.shift();
    if (next) next();
    else if (--queue.active === 0) queues.delete(key);
  }
}

interface RepositoryContext {
  repo: Repository;
  worktrees?: ResolvedWorktree[];
}

export async function withRepository<T>(
  cwd: string,
  query: (repo: Repository | undefined, context?: RepositoryContext) => Promise<T>,
  worktreePath?: string,
): Promise<T> {
  const sessionRepo = await discoverCached(cwd);
  if (!sessionRepo) {
    if (worktreePath) {
      throw new SourceControlError(ControlErrorCode.PATH_NOT_FOUND, "Git repository unavailable");
    }
    return query(undefined);
  }

  // Two concurrent requests per worktree. A bounded FIFO absorbs tab switches.
  if (!worktreePath) {
    return withQueue(sessionRepo.repoRoot, () => query(sessionRepo, { repo: sessionRepo }));
  }

  if (worktreePath.includes("\0") || !isAbsolute(worktreePath)) {
    throw new SourceControlError(ControlErrorCode.INVALID_PATH, "Invalid worktree path");
  }
  let requested: string;
  try {
    requested = await realpath(worktreePath);
  } catch {
    throw new SourceControlError(ControlErrorCode.PATH_NOT_FOUND, "Worktree unavailable");
  }
  // Always validate the requested path against the session repository's own
  // linked worktree list before releasing its queue slot, so callers can never
  // escape to an arbitrary directory or deadlock across two worktrees.
  const worktrees = await withQueue(sessionRepo.repoRoot, () => listWorktrees(sessionRepo));
  const matched = worktrees.find((entry) => entry.realRoot === requested);
  if (!matched) {
    throw new SourceControlError(ControlErrorCode.PATH_NOT_FOUND, "Worktree unavailable");
  }
  const targetRepo =
    matched.realRoot === sessionRepo.repoRoot
      ? sessionRepo
      : await discoverCached(matched.realRoot);
  if (!targetRepo || targetRepo.repoRoot !== matched.realRoot) {
    throw new SourceControlError(ControlErrorCode.PATH_NOT_FOUND, "Worktree unavailable");
  }
  return withQueue(targetRepo.repoRoot, () => query(targetRepo, { repo: targetRepo, worktrees }));
}

export interface FileContent {
  bytes: Buffer;
  size: number;
  mode?: string;
}

export async function readBlob(repo: Repository, oid: string, limit: number): Promise<FileContent> {
  // --batch reports the exact size before the payload. Keep only a bounded
  // prefix for large blobs, even if Git classifies them as text.
  const out = await repo.git(["cat-file", "--batch"], {
    input: oid + "\n",
    maxBytes: limit + 128,
    allowPartial: true,
  });
  const end = out.indexOf(10);
  const [id, type, length] = out.toString("ascii", 0, end).split(" ");
  const size = Number(length);
  if (id !== oid || type !== "blob" || !Number.isSafeInteger(size) || size < 0) {
    throw new Error("Invalid Git blob");
  }
  const bytes = out.subarray(end + 1, end + 1 + Math.min(size, limit));
  if (bytes.length !== Math.min(size, limit)) throw new Error("Incomplete Git blob");
  return { bytes, size };
}

function validateWorktreePath(path: string) {
  if (
    !isValidSourceControlRepoPath(path) ||
    path.split("/").some((part) => /^\.git$/iu.test(part))
  ) {
    throw new SourceControlError(ControlErrorCode.INVALID_PATH, "Invalid worktree path");
  }
}

export async function readWorktreeFile(
  repo: Repository,
  path: string,
  limit: number,
): Promise<FileContent & { mode: string }> {
  validateWorktreePath(path);
  const file = join(repo.repoRoot, path);
  const parent = inside(repo.repoRoot, await realpath(dirname(file)));
  if (parent) validateWorktreePath(parent);
  const before = await lstat(file);
  if (before.isSymbolicLink()) {
    // Mode 120000 represents the link text, even for broken/external links.
    const bytes = await readlink(file, { encoding: "buffer" });
    return { bytes, size: bytes.length, mode: "120000" };
  }
  if (!before.isFile()) {
    throw new SourceControlError(ControlErrorCode.INVALID_PATH, "Not a regular file");
  }
  const resolved = await realpath(file);
  validateWorktreePath(inside(repo.repoRoot, resolved));
  const handle = await open(
    resolved,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev) {
      throw new SourceControlError(ControlErrorCode.INVALID_PATH, "Worktree path changed");
    }
    const bytes = Buffer.alloc(Math.min(stat.size, limit));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Worktree file changed");
      offset += bytesRead;
    }
    // Git ignores executable bits on filesystems where core.fileMode is off.
    const executable =
      Boolean(stat.mode & 0o100) &&
      (await repo.git(["config", "--bool", "--default", "true", "--get", "core.fileMode"]))
        .toString()
        .trim() === "true";
    return { bytes, size: stat.size, mode: executable ? "100755" : "100644" };
  } finally {
    await handle.close();
  }
}
