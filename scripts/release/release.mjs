import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkAutoUpdate, githubRepository } from "./check-auto-update.mjs";
import { command } from "./network.mjs";
import {
  buildFingerprint,
  checkpoints,
  readRecord,
  runtimeFingerprint,
  validateEnvironment,
  withReleaseLock,
} from "./release-state.mjs";
import {
  checkPlan,
  finishTag,
  prepareCommit,
  pushAtomic,
  repositoryState,
  restoreInterruptedBump,
  sourceState,
  verifyRemoteSource,
} from "./release-git.mjs";

export function parseOptions(args, env = process.env) {
  let target;
  let fresh = false;
  let emergency = env.RELEASE_EMERGENCY === "1";
  for (const arg of args[0] === "--" ? args.slice(1) : args) {
    if (arg === "--fresh") fresh = true;
    else if (arg === "--emergency") emergency = true;
    else if (arg === "--no-emergency") emergency = false;
    else if (!target && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(arg)) target = arg;
    else throw new Error(`Unexpected release argument: ${arg}`);
  }
  if (!target)
    throw new Error("Usage: bash scripts/release/release.sh [--fresh] [--emergency] X.Y.Z");
  return { target, fresh, emergency };
}

const cancellation = new AbortController();
const { signal } = cancellation;
let active;
function interrupt(name) {
  cancellation.abort(new Error("Release interrupted"));
  // The stage has its own process group, never signal the user's shell.
  if (active?.pid) {
    try {
      process.kill(-active.pid, name);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}
function running() {
  signal.throwIfAborted();
}

async function pnpm(args, env = {}) {
  running();
  console.log(`\n=== pnpm ${args.join(" ")} ${env.RELEASE_DEEP_SCOPE ?? ""} ===`);
  try {
    await new Promise((done, fail) => {
      active = spawn("pnpm", args, {
        stdio: "inherit",
        env: { ...process.env, ...env },
        detached: true,
      });
      active.once("error", fail);
      active.once("close", (code, signal) => {
        if (code === 0) done();
        else fail(new Error(`pnpm ${args[0]} exited with ${signal ?? code}`));
      });
    });
    running();
  } finally {
    active = undefined;
  }
}

export async function runGates(
  source,
  directory,
  { emergency, fresh },
  {
    stage = pnpm,
    probe = (sha, options) => checkAutoUpdate(sha, { ...options, signal }),
    remote = (state) => verifyRemoteSource(state, { signal }),
    snapshot = sourceState,
    runtime = runtimeFingerprint,
    build = buildFingerprint,
  } = {},
) {
  const file = join(directory, "checkpoint.json");
  const start = Date.now();
  const invalidate = () => rmSync(file, { force: true });
  if (fresh || emergency) invalidate();
  const environment = emergency ? undefined : runtime();
  let artifacts;
  function validate() {
    running();
    try {
      if (
        JSON.stringify(snapshot(source.target)) !== JSON.stringify(source) ||
        (!emergency && (runtime() !== environment || (artifacts && build() !== artifacts)))
      ) {
        throw new Error(
          "Release source, environment, dependencies or build changed during validation",
        );
      }
    } catch (error) {
      invalidate();
      throw error;
    }
  }
  const early = async () => {
    await probe(source.head, { probe: true });
    validate();
  };
  await remote(source);
  if (emergency) {
    console.warn("EMERGENCY RELEASE: skipping all tests, runtime smoke, Chaos and Android");
    for (const args of [
      ["format:check"],
      ["lint"],
      ["release:check", "--static-only"],
      ["typecheck"],
    ]) {
      validate();
      await stage(args);
    }
    await remote(source);
    validate();
    return;
  }

  await early();
  await stage(["release:check"]);
  artifacts = build();
  validate();
  const receipt = checkpoints(file, { ...source, mode: "standard", environment, artifacts }, start);
  for (const name of ["smoke", "chaos", "mobile"]) {
    if (name !== "mobile" && receipt.has(name)) {
      console.log(`[release] Reusing ${name} for ${source.head}`);
      continue;
    }
    await early();
    receipt.ensureValid();
    const deep = { RELEASE_DEEP_SCOPE: name, RELEASE_DEEP_SKIP_FAST: "1" };
    let device;
    if (name === "mobile") {
      const report = join(directory, "android-" + randomUUID());
      try {
        await stage(["release:deep"], {
          ...deep,
          RELEASE_DEVICE_REPORT: report,
          RELEASE_EXPECTED_DEVICE: receipt.takeDevice() ?? "",
        });
        device = readFileSync(report, "utf8").trim();
        if (!device) throw new Error("Android identity missing");
      } finally {
        rmSync(report, { force: true });
      }
    } else if (name === "chaos") await stage(["release:deep"], deep);
    else await stage(["release:smoke"]);
    validate();
    receipt.passed(name, device);
    console.log(`[release] Recorded ${name} after cleanup`);
  }
  // No cached acceptance or old origin/main is valid across the bump boundary.
  await probe(source.head);
  await remote(source);
  validate();
  receipt.ensureValid();
}

async function release(directory, options) {
  const { target, emergency, fresh } = options;
  const record = join(directory, "transaction.json");
  const checkpoint = join(directory, "checkpoint.json");
  const identity = repositoryState();
  const repo = githubRepository(identity.origin);
  let plan = readRecord(record);
  if (plan) {
    checkPlan(plan, target, emergency);
    if (identity.head === plan.head) {
      restoreInterruptedBump(plan, directory);
      rmSync(record);
      plan = undefined;
    } else if (fresh) {
      throw new Error("A release commit already exists. Resume its push without --fresh.");
    }
  }
  if (!plan) {
    let source;
    try {
      source = sourceState(target);
    } catch (error) {
      rmSync(checkpoint, { force: true });
      throw error;
    }
    await runGates(source, directory, options);
    running();
    plan = prepareCommit(directory, record, source, emergency);
  }
  running();
  checkPlan(plan, target, emergency);
  const ready = finishTag(directory, record, plan);
  rmSync(checkpoint, { force: true });
  console.log(`Prepared v${target} at ${ready.release} (source ${ready.head})`);
  if (process.env.RELEASE_SKIP_PUSH === "1") {
    console.log(
      "RELEASE_SKIP_PUSH=1. Re-run the same release without this variable to resume the atomic push.",
    );
    return;
  }
  await pushAtomic(ready, {
    signal,
    validate() {
      running();
      checkPlan(ready, target, emergency);
      finishTag(directory, record, ready);
    },
  });
  rmSync(record);
  console.log(
    `Published refs for v${target}. Track delivery at https://github.com/${repo}/actions`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const options = parseOptions(process.argv.slice(2));
    validateEnvironment(process.env);
    const directory = resolve(
      command("git", ["rev-parse", "--git-common-dir"]).trim(),
      "dev-anywhere-release",
    );
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
      process.on(signal, () => interrupt(signal));
    await withReleaseLock(directory, () => release(directory, options));
  } catch (error) {
    console.error("ERROR:", error.message);
    process.exitCode = 1;
  }
}
