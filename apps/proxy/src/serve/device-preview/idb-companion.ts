import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { findExecutableCandidates, isExecutableFile } from "../../common/executable.js";
import { acquireFileLock } from "../../common/file-lock.js";
import { APP_DIR } from "../../common/paths.js";

export const IDB_COMPANION_VERSION = "1.8.0";
const FILENAME = "idb-companion.macos-arm64.tar.gz";
const RELEASE_URL = `https://github.com/meta/idb/releases/download/v${IDB_COMPANION_VERSION}/${FILENAME}`;
// Published release checksum, and the executable inside that verified archive.
const ARCHIVE_SHA256 = "0c6712efea15926e163160bce2295c02a01dd26b2e488089536e2f18028c4c3a";
const BINARY_SHA256 = "7ef994b685f2b675a00b8c3ed7390db4e73fb526aedd36e3cfba3cae446f01e5";
const run = promisify(execFile);
const cacheRoot = join(APP_DIR, "cache", "idb-companion");
let verifiedPathDirectory: string | undefined;

export function supportsManagedIdbCompanion(): boolean {
  if (process.platform !== "darwin" || Number.parseInt(release(), 10) < 24) return false;
  if (process.arch === "arm64") return true;
  // A Proxy running x86 Node through Rosetta can still launch an arm64 companion.
  try {
    return (
      execFileSync("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1_000,
      }).trim() === "1"
    );
  } catch {
    return false;
  }
}

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function containsCompanion(directory: string): boolean {
  return (
    isExecutableFile(join(directory, "idb_companion")) &&
    isExecutableFile(join(directory, "Resources", "SimulatorFrameworkBridge-iOS"))
  );
}

export function hasManagedIdbCompanion(): boolean {
  return (
    containsCompanion(join(cacheRoot, IDB_COMPANION_VERSION)) ||
    (verifiedPathDirectory !== undefined && containsCompanion(verifiedPathDirectory))
  );
}

async function downloadArchive(destination: string, signal: AbortSignal): Promise<void> {
  await run(
    "/usr/bin/curl",
    [
      "--disable",
      "--fail",
      "--silent",
      "--show-error",
      "--location",
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "--connect-timeout",
      "10",
      "--max-time",
      "90",
      "--retry",
      "1",
      "--max-filesize",
      "31593607",
      "--output",
      destination,
      RELEASE_URL,
    ],
    { timeout: 150_000, signal },
  );
}

// A version-specific lock is shared by all profiles and Proxy processes. Published directories
// are immutable; a crash can leave only a staging directory, which the next lock owner reclaims.
export async function provisionIdbCompanion(
  cacheDir: string,
  expectedArchiveDigest: string,
  download: (destination: string, signal: AbortSignal) => Promise<void>,
): Promise<string> {
  const installed = join(cacheDir, IDB_COMPANION_VERSION);
  const command = join(installed, "idb_companion");
  if (containsCompanion(installed)) return command;
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  // A second process waiting for the lock shares the same end-to-end setup deadline.
  const signal = AbortSignal.timeout(180_000);
  const lock = await acquireFileLock(join(cacheDir, `${IDB_COMPANION_VERSION}.lock`), {
    timeoutMs: 180_000,
    pollMs: 200,
  });
  try {
    if (containsCompanion(installed)) return command;
    const prefix = `.stage-${IDB_COMPANION_VERSION}-`;
    for (const entry of await readdir(cacheDir)) {
      if (entry.startsWith(prefix))
        await rm(join(cacheDir, entry), { recursive: true, force: true });
    }
    const stage = await mkdtemp(join(cacheDir, prefix));
    try {
      const archive = join(stage, FILENAME);
      const unpacked = join(stage, "unpacked");
      signal.throwIfAborted();
      await download(archive, signal);
      if ((await sha256(archive)) !== expectedArchiveDigest)
        throw new Error("idb archive SHA-256 mismatch");
      // Only the exact audited release (regular files and directories) reaches the system tar.
      await mkdir(unpacked, { mode: 0o700 });
      await run(
        "/usr/bin/tar",
        ["-xzf", archive, "--no-same-owner", "--no-same-permissions", "-C", unpacked],
        { timeout: 30_000, signal, env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" } },
      );
      if (!containsCompanion(unpacked))
        throw new Error("idb release is missing its companion or iOS bridge");
      await rm(installed, { recursive: true, force: true });
      await rename(unpacked, installed);
      return command;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } finally {
    lock.release();
  }
}

export async function ensureIdbCompanion(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (!supportsManagedIdbCompanion())
    throw new Error("iOS 模拟器预览需要 Apple 芯片和 macOS 15 或更高版本");
  const installed = join(cacheRoot, IDB_COMPANION_VERSION);
  if (containsCompanion(installed)) return join(installed, "idb_companion");
  // --version only prints build timestamps. Verify exact release identity for PATH installs.
  for (const candidate of findExecutableCandidates("idb_companion", env)) {
    try {
      const file = await realpath(candidate);
      if (containsCompanion(dirname(file)) && (await sha256(file)) === BINARY_SHA256) {
        verifiedPathDirectory = dirname(file);
        return file;
      }
    } catch {
      // A removed or unreadable PATH installation does not prevent using the managed build.
    }
  }
  try {
    return await provisionIdbCompanion(cacheRoot, ARCHIVE_SHA256, downloadArchive);
  } catch (error) {
    throw new Error(
      `准备 iOS 模拟器工具 idb ${IDB_COMPANION_VERSION} 失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
