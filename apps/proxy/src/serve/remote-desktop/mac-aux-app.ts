import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { swap } from "fs-native-extensions";
import { z } from "zod";
import { acquireFileLock } from "../../common/file-lock.js";
import { PROXY_PACKAGE_ROOT } from "../../version.js";

const appName = "DEV Anywhere Aux.app";
const executable = "desktop-unicode-input";
const bundleId = "top.vita-tools.dev-anywhere.aux";
const signingRequirement = [
  'identifier "' + bundleId + '"',
  "anchor apple generic",
  "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
  "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
  'certificate leaf[subject.OU] = "4R235Q4LZQ"',
].join(" and ");

const manifest = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  build: z.number().int().positive(),
  signed: z.literal(true),
});
const info = z.object({
  CFBundleIdentifier: z.literal(bundleId),
  CFBundleExecutable: z.literal(executable),
  CFBundleVersion: z
    .string()
    .regex(/^[1-9]\d*$/u)
    .transform(Number)
    .pipe(z.int()),
  LSUIElement: z.literal(true),
  DAInputBuildKey: z.string(),
});
const execute = promisify(execFile);
type Run = (bin: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function stat(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

async function verify(path: string, run: Run, requireSigned: boolean) {
  const contents = join(path, "Contents");
  for (const dir of [path, contents, join(contents, "MacOS")]) {
    if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid input bundle directory");
  }
  const plist = join(contents, "Info.plist");
  if (
    !(await lstat(plist)).isFile() ||
    !(await lstat(join(contents, "MacOS", executable))).isFile()
  )
    throw new Error("Invalid input bundle");
  const metadata = info.parse(
    JSON.parse((await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist])).stdout),
  );
  const signed =
    requireSigned ||
    !/^Signature=adhoc$/mu.test(
      (await run("/usr/bin/codesign", ["-d", "--verbose=4", path])).stderr,
    );
  await run("/usr/bin/codesign", [
    "--verify",
    "--deep",
    "--strict",
    "-R=" + (signed ? signingRequirement : 'identifier "' + bundleId + '"'),
    path,
  ]);
  return { signed, build: metadata.CFBundleVersion, key: metadata.DAInputBuildKey };
}

export async function installUnicodeAux(
  signal: AbortSignal,
  options: { root?: string; assets?: string; run?: Run } = {},
) {
  const root = resolve(
    options.root ??
      (process.env.DEV_ANYWHERE_DIR
        ? join(process.env.DEV_ANYWHERE_DIR, "macos")
        : join(homedir(), "Library", "Application Support", "dev-anywhere")),
  );
  const assets = options.assets ?? join(PROXY_PACKAGE_ROOT, "assets", "macos");
  const run: Run =
    options.run ??
    ((bin, args) =>
      execute(bin, args, {
        signal,
        timeout: bin === "/usr/bin/swiftc" ? 75000 : 15000,
        env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME },
        maxBuffer: 128 * 1024,
      }));
  signal.throwIfAborted();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await lstat(root);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.())
    throw new Error("Invalid input install root");
  await chmod(root, 0o700);
  const lock = await acquireFileLock(join(root, ".aux.lock"), { timeoutMs: 90000, pollMs: 100 });
  let staging: string | undefined;
  try {
    signal.throwIfAborted();
    const app = join(root, appName);
    const installed = await stat(app);
    if (installed && !installed.isDirectory()) throw new Error("Invalid input bundle directory");
    // A damaged directory still needs an atomic swap. Never trust its build
    // or cache key, and never suppress verification of the replacement.
    const existing = installed
      ? await verify(app, run, false).catch(() => {
          signal.throwIfAborted();
          return undefined;
        })
      : undefined;
    const zip = join(assets, "DEV-Anywhere-Aux.app.zip");
    const spec = join(assets, "DEV-Anywhere-Aux.manifest.json");
    const archive = await stat(zip),
      manifestFile = await stat(spec);
    if (archive || manifestFile) {
      // A partial, modified or untrusted prebuilt must never fall through to swiftc.
      if (!archive?.isFile() || !manifestFile?.isFile()) throw new Error("Incomplete input bundle");
      const expected = manifest.parse(JSON.parse(await readFile(spec, "utf8")));
      const data = await readFile(zip);
      if (sha256(data) !== expected.sha256) throw new Error("Invalid input bundle digest");
      staging = await mkdtemp(join(root, ".aux-"));
      const checked = join(staging, "verified.zip");
      await writeFile(checked, data, { mode: 0o600, flag: "wx" });
      await run("/usr/bin/ditto", ["-x", "-k", checked, staging]);
      const candidate = await verify(join(staging, appName), run, true);
      if (candidate.build !== expected.build) throw new Error("Mismatched input bundle version");
      if (existing?.signed && existing.build >= candidate.build) return app;
    } else {
      if (existing?.signed) return app;
      const source = join(assets, executable + ".swift");
      const template = await readFile(join(assets, "DEV-Anywhere-Aux.plist"), "utf8");
      const icon = await readFile(join(assets, "DEV-Anywhere-Aux.icns"));
      const flags = ["-O", "-swift-version", "5"];
      const key = createHash("sha256")
        .update(await readFile(source))
        .update(template)
        .update(icon)
        .update(JSON.stringify({ arch: process.arch, flags }))
        .digest("hex");
      if (existing?.key === key) return app;
      staging = await mkdtemp(join(root, ".aux-"));
      const candidate = join(staging, appName);
      const contents = join(candidate, "Contents");
      const macos = join(contents, "MacOS");
      const resources = join(contents, "Resources");
      await mkdir(macos, { recursive: true, mode: 0o700 });
      await mkdir(resources, { mode: 0o700 });
      await writeFile(join(resources, "AppIcon.icns"), icon);
      await writeFile(
        join(contents, "Info.plist"),
        template.replace("__BUILD__", "1").replace("__BUILD_KEY__", key),
      );
      const binary = join(macos, executable);
      await run("/usr/bin/swiftc", [...flags, source, "-o", binary]);
      await chmod(binary, 0o700);
      await run("/usr/bin/codesign", ["--force", "--sign", "-", candidate]);
      await verify(candidate, run, false);
    }
    signal.throwIfAborted();
    const next = join(staging, appName);
    // Both directories live on the same volume. The old app moves into
    // staging in the same operation and is removed only after the swap.
    if (installed) await swap(next, app);
    else await rename(next, app);
    return app;
  } finally {
    lock.release();
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}
