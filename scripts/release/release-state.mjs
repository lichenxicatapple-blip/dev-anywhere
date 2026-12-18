import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, release } from "node:os";
import { join, resolve } from "node:path";
import { command } from "./network.mjs";

const lifetime = 2 * 60 * 60 * 1000;
const stages = ["smoke", "chaos", "mobile"];
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function validateEnvironment(env) {
  for (const name of [
    "TEST_SCOPE",
    "PLAYWRIGHT_PC_PROJECT",
    "WEB_BASE_URL",
    "TEST_MOBILE_DEVICE_BASE_URL",
    "RELEASE_DEVICE_REPORT",
    "RELEASE_EXPECTED_DEVICE",
    "RELEASE_VITE_OWNER",
    "GIT_INDEX_FILE",
    "GIT_WORK_TREE",
    "GIT_DIR",
    "VITEST_SHARD",
  ]) {
    if (env[name]) throw new Error(`Unset ${name} before releasing`);
  }
  if (
    env.PLAYWRIGHT_FAIL_ON_FLAKY_TESTS === "0" ||
    env.RELEASE_MOBILE_KEEP_EMULATORS === "1" ||
    (env.RELEASE_MOBILE_EMULATORS && env.RELEASE_MOBILE_EMULATORS !== "1")
  ) {
    throw new Error("Release requires flaky-test detection and one disposable Android emulator");
  }
}

// Use file contents for builds (a fresh build changes timestamps), and installed
// package/file identities for the large dependency store and Android images.
// Never serialize environment values or .env contents to the checkpoint.
function fingerprint(paths, metadataOnly = false) {
  const hash = createHash("sha256");
  const add = (item) => hash.update(JSON.stringify(item)).update("\0");
  function visit(path) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return add([path, null]);
    if (stat.isSymbolicLink()) return add([path, "link", readlinkSync(path)]);
    if (stat.isDirectory()) {
      add([path, "directory"]);
      for (const entry of readdirSync(path).sort()) {
        if (entry.endsWith(".tsbuildinfo")) continue;
        if (metadataOnly && [".vite", ".vite-temp", ".cache", ".tmp"].includes(entry)) continue;
        visit(join(path, entry));
      }
    } else if (stat.isFile()) {
      add([path, stat.mode, stat.size]);
      if (metadataOnly) add([stat.ino, stat.ctimeMs, stat.mtimeMs]);
      else hash.update(readFileSync(path));
    }
  }
  for (const path of paths) visit(path);
  return hash.digest("hex");
}

const roots = [".", "apps/proxy", "apps/relay", "apps/web", "packages/shared"];
const buildPaths = [
  ...roots.slice(1).map((path) => join(path, "dist")),
  "apps/relay/assets/web",
  "apps/relay/assets/fonts",
];

export function buildFingerprint() {
  for (const path of buildPaths) {
    if (!lstatSync(path).isDirectory() || !readdirSync(path).length)
      throw new Error(`Missing build ${path}`);
  }
  return fingerprint(buildPaths);
}

export function runtimeFingerprint(env = process.env) {
  const mac = process.platform === "darwin";
  const sdk =
    env.ANDROID_HOME ||
    env.ANDROID_SDK_ROOT ||
    join(homedir(), mac ? "Library/Android/sdk" : "Android/Sdk");
  const image = join(
    sdk,
    env.DEV_ANYWHERE_MOBILE_SYSTEM_IMAGE ||
      `system-images/android-37.2/google_apis_playstore_ps16k/${process.arch === "arm64" ? "arm64-v8a" : "x86_64"}`,
  );
  const browsers =
    env.PLAYWRIGHT_BROWSERS_PATH ||
    join(
      mac ? join(homedir(), "Library/Caches") : env.XDG_CACHE_HOME || join(homedir(), ".cache"),
      "ms-playwright",
    );
  const settings = Object.keys(env)
    .filter((key) =>
      /^(?:CI$|NODE_|PATH$|TZ$|LANG$|LC_|VITE_|VITEST_|PLAYWRIGHT_|PW_|ANDROID_|TIER_MOBILE_|TEST_MOBILE_|DEV_ANYWHERE_(?:MOBILE|WEB|REAL)_|RELEASE_(?:PC|MOBILE)_)/.test(
        key,
      ),
    )
    .sort()
    .map((key) => [key, env[key]]);
  return digest({
    platform: [
      process.platform,
      process.arch,
      release(),
      process.version,
      process.execPath,
      command("pnpm", ["--version"]).trim(),
    ],
    settings,
    config: fingerprint([
      "pnpm-lock.yaml",
      "node_modules/.pnpm/lock.yaml",
      "node_modules/.modules.yaml",
      ...roots.flatMap((root) =>
        readdirSync(root)
          .filter((f) => /^(\.env($|\.)|\.npmrc$)/.test(f))
          .sort()
          .map((f) => join(root, f)),
      ),
      join(image, "source.properties"),
      join(image, "build.prop"),
    ]),
    installed: fingerprint(
      [
        ...roots.map((path) => join(path, "node_modules")),
        process.execPath,
        ...(existsSync(browsers)
          ? readdirSync(browsers)
              .filter((f) => f.startsWith("chromium"))
              .sort()
              .map((f) => join(browsers, f))
          : []),
        env.ANDROID_EMULATOR || join(sdk, "emulator/emulator"),
        join(sdk, "platform-tools/adb"),
        image,
      ],
      true,
    ),
  });
}

export function writeRecord(file, value) {
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function readRecord(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 16384) throw new Error(`Unsafe release record ${file}`);
  return JSON.parse(readFileSync(file, "utf8"));
}

export async function withReleaseLock(directory, action) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error("Unsafe release directory");
  const lock = resolve(directory, "lock");
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Release locked. Check ${lock}/owner before removing a stale lock.`);
  }
  try {
    writeRecord(join(lock, "owner"), { pid: process.pid, start: Date.now(), cwd: process.cwd() });
    return await action();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// A checkpoint is a contiguous prefix of successful, completely cleaned-up
// gates. Never let a failed retry or a stale mobile identity resurrect a suffix.
export function checkpoints(file, inputs, start, now = Date.now) {
  const key = digest(inputs);
  let data;
  try {
    data = readRecord(file);
  } catch {
    console.warn("[release] Discarding unreadable checkpoint");
  }
  function valid() {
    return (
      data?.key === key &&
      data.source === inputs.head &&
      data.target === inputs.target &&
      Number.isSafeInteger(data.startedAt) &&
      now() >= data.startedAt &&
      now() - data.startedAt < lifetime &&
      Array.isArray(data.passed) &&
      data.passed.length <= stages.length &&
      data.passed.every((name, i) => stages[i] === name) &&
      (data.passed.length === stages.length
        ? typeof data.device === "string" && data.device.length > 0
        : data.device === undefined)
    );
  }
  if (!valid()) {
    data = { key, source: inputs.head, target: inputs.target, startedAt: start, passed: [] };
    writeRecord(file, data);
  }
  const ensureValid = () => {
    if (!valid()) throw new Error("Release checkpoint expired. Restart with --fresh.");
  };
  return {
    ensureValid,
    has(stage) {
      ensureValid();
      return data.passed.includes(stage);
    },
    // Re-check the actual browser during every resumed mobile gate. Remove its
    // old receipt before boot so a failed rerun always requires another pass.
    takeDevice() {
      ensureValid();
      const previous = data.device;
      if (data.passed.at(-1) === "mobile") data.passed.pop();
      delete data.device;
      writeRecord(file, data);
      return previous;
    },
    passed(stage, device) {
      ensureValid();
      if (stage !== stages[data.passed.length]) throw new Error(`Out-of-order gate: ${stage}`);
      data.passed.push(stage);
      if (stage === "mobile") data.device = device;
      ensureValid();
      writeRecord(file, data);
    },
  };
}
