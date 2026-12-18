import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { command } from "./network.mjs";
import { parseOptions, runGates } from "./release.mjs";
import {
  checkPlan,
  finishTag,
  prepareCommit,
  pushAtomic,
  restoreInterruptedBump,
  sourceState,
  verifyRemoteSource,
} from "./release-git.mjs";
import { checkpoints, readRecord, validateEnvironment, withReleaseLock } from "./release-state.mjs";

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "da-release-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("standard defaults and emergency gates stay separate, test overrides fail closed", async (t) => {
  const dir = temporary(t);
  assert.deepEqual(parseOptions(["--fresh", "1.2.3"], {}), {
    target: "1.2.3",
    emergency: false,
    fresh: true,
  });
  assert.equal(parseOptions(["--", "--fresh", "1.2.3"], {}).fresh, true);
  assert.equal(
    parseOptions(["1.2.3", "--no-emergency"], { RELEASE_EMERGENCY: "1" }).emergency,
    false,
  );
  for (const args of [[], ["1.2.3", "2.0.0"], ["--skip-tests", "1.2.3"], ["1.2.3;exit"]])
    assert.throws(() => parseOptions(args, {}));
  for (const env of [
    { TEST_SCOPE: "unit" },
    { PLAYWRIGHT_FAIL_ON_FLAKY_TESTS: "0" },
    { PLAYWRIGHT_PC_PROJECT: "smaller" },
    { WEB_BASE_URL: "http://elsewhere" },
    { RELEASE_EXPECTED_DEVICE: "fake" },
    { RELEASE_MOBILE_KEEP_EMULATORS: "1" },
  ])
    assert.throws(() => validateEnvironment(env));
  const source = { head: "abc" };
  const stages = [];
  await runGates(
    source,
    dir,
    { emergency: true },
    {
      runtime: () => assert.fail(),
      remote: () => {},
      snapshot: () => source,
      probe: () => assert.fail(),
      stage: (args) => stages.push(args),
    },
  );
  assert.deepEqual(stages, [
    ["format:check"],
    ["lint"],
    ["release:check", "--static-only"],
    ["typecheck"],
  ]);
  assert.equal(readRecord(join(dir, "checkpoint.json")), undefined);
});

test("checkpoint is an ordered prefix with an absolute two-hour lifetime and an exclusive lock", async (t) => {
  const dir = temporary(t);
  await withReleaseLock(dir, async () => {
    await assert.rejects(
      withReleaseLock(dir, () => assert.fail()),
      /locked/,
    );
  });
  await assert.rejects(
    withReleaseLock(dir, () => {
      throw Error("signal");
    }),
    /signal/,
  );
  await withReleaseLock(dir, () => {});
  const file = join(dir, "checkpoint.json");
  let current = 1000;
  const create = (key = "same") => checkpoints(file, { key }, current, () => current);
  let receipt = create();
  assert.throws(() => receipt.passed("mobile", "abc"), /Out-of-order/);
  receipt.passed("smoke");
  current += 60 * 60 * 1000;
  receipt = create();
  receipt.passed("chaos");
  assert.equal(create().has("smoke"), true);
  current += 60 * 60 * 1000;
  assert.throws(() => receipt.ensureValid(), /expired/);
  assert.equal(create().has("smoke"), false);
  create().passed("smoke");
  // A lone device record must not allow a partial checkpoint to skip Android.
  writeFileSync(file, JSON.stringify({ ...readRecord(file), device: "orphan" }));
  assert.equal(create().takeDevice(), undefined);
  assert.equal(create().has("smoke"), false);
  create().passed("smoke");
  assert.equal(create("different").has("smoke"), false);
  writeFileSync(file, "bad JSON");
  assert.equal(create().has("mobile"), false);
});

function gateFixture(t) {
  const dir = temporary(t);
  const source = { target: "1.2.4", head: "primary", index: "i", draft: "notes" };
  const fixture = {
    source,
    env: "node-A",
    build: "build-A",
    device: "avd-A",
    snapshot: source,
    failAt: "",
    calls: [],
    async run(fresh = false) {
      fixture.calls = [];
      return runGates(
        fixture.source,
        dir,
        { emergency: false, fresh },
        {
          remote: () => {},
          runtime: () => fixture.env,
          build: () => fixture.build,
          snapshot: () => fixture.snapshot,
          probe: (_sha, { probe } = {}) => {
            if (!probe) {
              fixture.calls.push("accept");
              if (fixture.failAt === "accept") throw Error("GitHub down");
            }
          },
          stage: ([stage], env = {}) => {
            const name = env.RELEASE_DEEP_SCOPE ?? stage;
            if (stage === "release:deep") assert.equal(env.RELEASE_DEEP_SKIP_FAST, "1");
            if (name === "mobile") writeFileSync(env.RELEASE_DEVICE_REPORT, fixture.device);
            fixture.calls.push(
              name === "mobile" && env.RELEASE_EXPECTED_DEVICE === fixture.device
                ? "device-verified"
                : name,
            );
            if (fixture.failAt === name) throw Error("cleanup failed");
            fixture.after?.(name);
          },
        },
      );
    },
  };
  return fixture;
}

test("resume rebuilds, retries only full unfinished gates and never skips final live acceptance", async (t) => {
  const f = gateFixture(t);
  f.failAt = "chaos";
  await assert.rejects(f.run(), /cleanup/);
  assert.deepEqual(f.calls, ["release:check", "release:smoke", "chaos"]);
  f.failAt = "mobile";
  await assert.rejects(f.run(), /cleanup/);
  assert.deepEqual(f.calls, ["release:check", "chaos", "mobile"]);
  f.failAt = "accept";
  await assert.rejects(f.run(), /GitHub down/);
  assert.deepEqual(f.calls, ["release:check", "mobile", "accept"]);
  f.failAt = "";
  await f.run();
  assert.deepEqual(f.calls, ["release:check", "device-verified", "accept"]);
  f.device = "Chrome-B";
  await f.run();
  assert.deepEqual(f.calls, ["release:check", "mobile", "accept"]);
  await f.run(true);
  assert.deepEqual(f.calls, ["release:check", "release:smoke", "chaos", "mobile", "accept"]);
});

test("environment, source, version, draft and build drift invalidate prior and in-progress gates", async (t) => {
  const f = gateFixture(t);
  await f.run();
  for (const [key, value] of [
    ["env", "node-B"],
    ["build", "dist-B"],
    ["head", "new"],
    ["draft", "changed"],
    ["target", "1.2.5"],
  ]) {
    if (key in f) f[key] = value;
    else f.source = f.snapshot = { ...f.source, [key]: value };
    await f.run();
    assert.ok(f.calls.includes("release:smoke"));
  }
  f.after = (name) => {
    if (name === "chaos") f.env = "changed during gate";
  };
  await assert.rejects(f.run(true), /changed during/);
  f.after = undefined;
  await f.run();
  assert.ok(f.calls.includes("release:smoke"));
  f.after = (name) => {
    if (name === "mobile") f.snapshot = { ...f.source, index: "unrelated staged work" };
  };
  await assert.rejects(f.run(), /changed during/);
  assert.ok(!f.calls.includes("accept"));
});

// Real Git objects, hooks and receive-pack, confined to disposable, file-only
// repositories. No user identity, GitHub credentials or project refs involved.
function gitFixture(t) {
  const original = process.cwd(),
    env = process.env;
  const base = temporary(t);
  const repo = join(base, "checkout");
  mkdirSync(repo);
  process.chdir(repo);
  process.env = {
    PATH: env.PATH,
    HOME: base,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    LC_ALL: "C",
  };
  t.after(() => {
    process.chdir(original);
    process.env = env;
  });
  const git = (...args) => command("git", args).trim();
  git("init", "--quiet", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Temporary fixture");
  git("init", "--quiet", "--bare", join(base, "remote.git"));
  git("remote", "add", "origin", join(base, "remote.git"));
  for (const path of [
    "package.json",
    "apps/proxy/package.json",
    "apps/relay/package.json",
    "apps/web/package.json",
    "packages/shared/package.json",
  ]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{"version":"1.2.3","private":true}\n');
  }
  writeFileSync("CHANGELOG.md", "history\n");
  writeFileSync("app.js", "initial");
  git("add", ".");
  git("commit", "-qm", "source");
  git("push", "origin", "main");
  writeFileSync("CHANGELOG.md", "## [1.2.4] - test\nhistory\n");
  return { git, base, record: join(base, "plan.json"), source: sourceState("1.2.4") };
}

test("source preflight rejects dirty scripts, staged changes, untracked files and hidden index edits", (t) => {
  const { git } = gitFixture(t);
  const source = () => sourceState("1.2.4");
  git("config", "status.showUntrackedFiles", "no");
  writeFileSync("other.js", "");
  assert.throws(source, /other.js/);
  rmSync("other.js");
  git("update-index", "--assume-unchanged", "app.js");
  assert.throws(source, /assume-unchanged/);
  git("update-index", "--no-assume-unchanged", "app.js");
  const original = readFileSync("package.json");
  writeFileSync("package.json", '{"scripts":{"test":"true"}}');
  assert.throws(source, /package.json/);
  writeFileSync("package.json", original);
  git("add", "CHANGELOG.md");
  assert.doesNotThrow(source);
  writeFileSync("app.js", "change");
  git("add", "app.js");
  assert.throws(source, /app.js/);
});

test("prepared release recovers across a lost response with exact annotated tag and branch objects", async (t) => {
  const { git, base, record, source } = gitFixture(t);
  await verifyRemoteSource(source);
  prepareCommit(base, record, source, false);
  const plan = readRecord(record);
  checkPlan(plan, "1.2.4", false);
  assert.throws(() => checkPlan(plan, "1.2.4", true), /mode/);
  const ready = finishTag(base, record, plan);
  assert.notEqual(ready.tag, ready.release);
  assert.equal(git("rev-parse", "v1.2.4^{commit}"), ready.release);
  assert.equal(git("rev-parse", "HEAD^"), source.head);
  assert.deepEqual(finishTag(base, record, readRecord(record)), ready);
  await pushAtomic(ready, {
    run: (bin, args, opts) => {
      command(bin, args, opts);
      throw new Error("unexpected EOF");
    },
  });
  await pushAtomic(ready, { run: () => assert.fail("second push") });
  assert.match(
    git("ls-remote", "--refs", "origin", "refs/tags/v1.2.4"),
    new RegExp("^" + ready.tag),
  );
  git("tag", "-d", "v1.2.4");
  assert.throws(() => finishTag(base, record, ready), /removed/);
});

test("a failed commit can restore only its own bump and leaves the changelog draft untouched", (t) => {
  const { git, base, record, source } = gitFixture(t);
  writeFileSync(".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  assert.throws(() => prepareCommit(base, record, source, false));
  const plan = readRecord(record);
  const generated = readFileSync("package.json");
  writeFileSync("package.json", "manual");
  assert.throws(() => restoreInterruptedBump(plan, base), /Unexpected edit/);
  writeFileSync("package.json", generated);
  restoreInterruptedBump(plan, base);
  assert.deepEqual(sourceState("1.2.4"), source);
  assert.equal(git("status", "--porcelain").trim(), "M CHANGELOG.md");
});

// Exercise the actual shell -> Node -> deep.sh boundary, including EXIT traps.
// No real package manager, Android tooling, GitHub endpoint or project git refs.
test("CLI resumes after a final API failure, verifies the device, and only pushes the prepared transaction", (t) => {
  const project = process.cwd();
  const { git, base, source } = gitFixture(t);
  const bin = join(base, "bin");
  mkdirSync(bin);
  mkdirSync("scripts/test", { recursive: true });
  cpSync(join(project, "scripts/release"), "scripts/release", { recursive: true });
  cpSync(join(project, "scripts/lib"), "scripts/lib", { recursive: true });
  writeFileSync(".git/info/exclude", "scripts/\ndist/\nassets/\nartifacts/\n");
  writeFileSync("scripts/test/mobile-emulators.sh", 'echo "emulator-$1" >> "$HOME/stages"\n');
  function tool(name, body) {
    writeFileSync(join(bin, name), "#!/bin/bash\nset -eu\n" + body + "\n", { mode: 0o700 });
  }
  const realGit = command("which", ["git"]).trim();
  tool(
    "git",
    `if [[ "$*" == 'remote get-url '* ]]; then echo "https://github.com/fixture/release.git"; exit; fi
exec "$REAL_GIT" "$@"`,
  );
  tool(
    "gh",
    `if [[ -f "$HOME/block" && -f "$HOME/tested" ]]; then echo 'gh: denied (HTTP 403)' >&2; exit 1; fi
case "$*" in
  *actions/workflows*) cat "$HOME/run" ;;
  *actions/runs*) cat "$HOME/jobs" ;;
  *) exit 2 ;;
esac`,
  );
  tool(
    "adb",
    `case "$*" in
  devices) echo "List of devices attached" ;;
  *getprop*) echo image-37 ;;
  *dumpsys*) printf 'versionCode=321\\nversionName=129\\n' ;;
  *) exit 3 ;;
esac`,
  );
  tool(
    "pnpm",
    `case "$1" in
  --version) echo 9.15.9 ;;
  release:check)
    echo check >> "$HOME/stages"
    for dir in apps/{proxy,web,relay}/dist packages/shared/dist apps/relay/assets/{web,fonts}; do
      mkdir -p "$dir"; echo built > "$dir/asset"
    done ;;
  release:smoke) echo smoke >> "$HOME/stages" ;;
  release:deep)
    if [[ "$RELEASE_DEEP_SCOPE" == mobile ]]; then exec bash scripts/release/deep.sh; fi
    echo chaos >> "$HOME/stages" ;;
  test:mobile) echo mobile >> "$HOME/stages"; touch "$HOME/tested" ;;
  *) exit 4 ;;
esac`,
  );
  const success = (name) => ({ name, status: "completed", conclusion: "success" });
  writeFileSync(
    join(base, "run"),
    JSON.stringify({
      workflow_runs: [
        {
          id: 1,
          head_sha: source.head,
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "success",
        },
      ],
    }),
  );
  writeFileSync(
    join(base, "jobs"),
    JSON.stringify({
      jobs: [
        ...["ubuntu", "windows"].flatMap((os) =>
          ["daemon", "system"].map((mode) =>
            success(`Native automatic update (${os}-latest, ${mode})`),
          ),
        ),
        {
          ...success("Native macOS acceptance"),
          steps: [
            success("Native system service (macos-latest)"),
            success("Native automatic update (macos-latest, daemon)"),
            success("Native automatic update (macos-latest, system)"),
          ],
        },
      ],
    }),
  );
  const invoke = (skip) =>
    command("bash", ["scripts/release/release.sh", "1.2.4"], {
      env: {
        ...process.env,
        REAL_GIT: realGit,
        PATH: bin + ":" + process.env.PATH,
        RELEASE_SKIP_PUSH: skip ? "1" : "0",
      },
      timeout: 30000,
    });
  writeFileSync(join(base, "block"), "");
  assert.throws(() => invoke(true), /denied/);
  assert.equal(git("rev-parse", "HEAD"), source.head);
  rmSync(join(base, "block"));
  assert.match(invoke(true), /Reusing Android Chrome/);
  assert.match(invoke(false), /Published refs/);
  assert.equal(git("rev-parse", "v1.2.4^{commit}"), git("rev-parse", "HEAD"));
  assert.deepEqual(readFileSync(join(base, "stages"), "utf8").trim().split("\n"), [
    "check",
    "smoke",
    "chaos",
    "emulator-start",
    "mobile",
    "emulator-stop",
    "check",
    "emulator-start",
    "emulator-stop",
  ]);
});
