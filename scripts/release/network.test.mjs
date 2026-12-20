import assert from "node:assert/strict";
import test from "node:test";
import { checkAutoUpdate, pendingAcceptance, githubRepository } from "./check-auto-update.mjs";
import { retryAfter, retryNetwork, transient } from "./network.mjs";
import { ensureRelease, historicalTag } from "./github-release.mjs";
import { pushAtomic, remoteRef } from "./release-git.mjs";

const name = (os, mode) => `Native automatic update (${os}-latest, ${mode})`;
const success = (name) => ({ name, status: "completed", conclusion: "success" });
const sha = "a".repeat(40);
const run = {
  id: 24,
  head_sha: sha,
  head_branch: "main",
  event: "push",
  status: "completed",
  conclusion: "success",
  html_url: "https://example.org/run/24",
  run_number: 24,
};
const nativeJobs = () => [
  ...["ubuntu", "windows"].flatMap((os) =>
    ["daemon", "system"].map((mode) => success("Verify main / " + name(os, mode))),
  ),
  {
    ...success("Verify main / Native macOS acceptance"),
    steps: [
      success("Native system service (macos-latest)"),
      success(name("macos", "daemon")),
      success(name("macos", "system")),
    ],
  },
];
const fakeTime = () => {
  let elapsed = 0;
  const waits = [];
  return {
    waits,
    now: () => elapsed,
    random: () => 0,
    sleep: async (ms) => {
      waits.push(ms);
      elapsed += ms;
    },
  };
};
const failure = (message, fields) => Object.assign(new Error(message), fields);
const repository = "test/sample";

test("git may report an empty reply without a curl code, but permanent errors still win", () => {
  const stderr = "fatal: unable to access origin: Empty reply from server";
  assert.equal(transient(failure("git fetch", { stderr })), true);
  assert.equal(transient(new Error(stderr.toUpperCase())), true);
  assert.equal(transient(failure("Permission denied", { stderr })), false);
  assert.equal(transient(failure("git fetch", { stderr, httpStatus: 403 })), false);
});

test("transient reads retry EOF, connection reset, rate limit and server errors with a strict cap", async () => {
  const clock = fakeTime();
  const errors = [
    new Error("unexpected EOF"),
    failure("reset", { code: "ECONNRESET" }),
    failure("wait", { httpStatus: 429, retryAfterMs: 11000 }),
  ];
  assert.equal(
    await retryNetwork(
      "read",
      () => {
        if (errors.length) throw errors.shift();
        return "ok";
      },
      clock,
    ),
    "ok",
  );
  assert.deepEqual(clock.waits, [1000, 3000, 11000]);
  assert.equal(retryAfter("9"), 9000);
  assert.equal(retryAfter("Thu, 01 Jan 1970 00:00:07 GMT", 2000), 5000);
  const capped = fakeTime();
  await assert.rejects(
    retryNetwork(
      "read",
      () => {
        throw failure("server", { httpStatus: 503 });
      },
      capped,
    ),
    /server/,
  );
  assert.deepEqual(capped.waits, [1000, 3000, 8000]);
  for (const message of [
    "certificate failed",
    "Permission denied",
    "protected branch hook declined",
    "fatal: not a git repository",
  ]) {
    const fatal = fakeTime();
    await assert.rejects(
      retryNetwork(
        "read",
        () => {
          throw new Error(message);
        },
        fatal,
      ),
    );
    assert.deepEqual(fatal.waits, []);
  }
});

test("native gate requires both Mac upgrades and registration even in a successful job", () => {
  assert.deepEqual(pendingAcceptance(run, nativeJobs()), []);
  for (const index of [0, 1, 2]) {
    const jobs = nativeJobs();
    const steps = jobs.at(-1).steps;
    steps[index].conclusion = "skipped";
    assert.throws(() => pendingAcceptance(run, jobs), /skipped/);
    steps.splice(index, 1);
    assert.throws(() => pendingAcceptance(run, jobs), /missing/);
  }
  assert.throws(() => pendingAcceptance(run, nativeJobs().slice(1)), /ubuntu-latest.*missing/);
  const cancelled = nativeJobs();
  Object.assign(cancelled[0], { conclusion: "cancelled", html_url: "job-link" });
  assert.throws(
    () => pendingAcceptance({ ...run, status: "in_progress" }, cancelled),
    /cancelled job-link/,
  );
  assert.throws(() => pendingAcceptance(run, [...nativeJobs(), nativeJobs()[0]]), /ambiguous/);
  for (const stale of [{ head_sha: "d".repeat(40) }, { run_id: 23 }, { run_attempt: 1 }]) {
    const jobs = nativeJobs();
    Object.assign(jobs.at(-1), stale);
    assert.throws(
      () => pendingAcceptance({ ...run, run_attempt: 2 }, jobs),
      /macOS acceptance missing/,
    );
  }
});

test("cancelling a release interrupts discovery and network backoff without another request", async () => {
  for (const discovery of [true, false]) {
    const controller = new AbortController();
    let calls = 0;
    const read = () => {
      calls++;
      controller.abort();
      if (discovery) return { workflow_runs: [] };
      throw Error("unexpected EOF");
    };
    const options = { signal: controller.signal };
    await assert.rejects(
      discovery
        ? checkAutoUpdate(sha, { repository, read, ...options })
        : retryNetwork("read", read, options),
      { name: "AbortError" },
    );
    assert.equal(calls, 1);
  }
});

test("early probe grants discovery time, final check waits for the latest exact push, never a PR or older success", async () => {
  assert.equal(githubRepository("git@github.com:test/sample.git"), repository);
  let round = 0;
  let queries = 0;
  const read = async (path) => {
    if (path.includes("main.yml")) {
      round++;
      return {
        workflow_runs: [
          { ...run, event: "pull_request" },
          { ...run, head_sha: "b".repeat(40) },
          ...(round === 1
            ? []
            : [
                { ...run, run_number: 1, id: 1 },
                { ...run, status: round < 4 ? "in_progress" : "completed" },
              ]),
        ],
      };
    }
    assert.match(path, /runs\/24\/jobs\?filter=latest/);
    queries++;
    const jobs = nativeJobs();
    if (round < 4) Object.assign(jobs[1], { status: "queued", conclusion: null });
    return { jobs };
  };
  const clock = fakeTime();
  await checkAutoUpdate(sha, { probe: true, read, repository, ...clock });
  assert.equal(round, 2);
  await checkAutoUpdate(sha, { read, repository, ...clock });
  assert.equal(queries, 3);
  assert.deepEqual(clock.waits, [5000, 15000]);
  const absent = fakeTime();
  await assert.rejects(
    checkAutoUpdate(sha, {
      read: async () => ({ workflow_runs: [] }),
      repository,
      probe: true,
      ...absent,
    }),
    /No Main/,
  );
  assert.equal(absent.now(), 60000);
  const waiting = fakeTime();
  await assert.rejects(
    checkAutoUpdate(sha, {
      repository,
      ...waiting,
      read: async (path) =>
        path.includes("main.yml")
          ? { workflow_runs: [{ ...run, status: "queued" }] }
          : { jobs: [] },
    }),
    /Timed out/,
  );
  assert.equal(waiting.now(), 15 * 60000);
});

test("only git ls-remote exit 2 means absence", async () => {
  const ref = "refs/tags/v1.2.3";
  const run = (_cmd, args) => {
    assert.deepEqual(args, ["ls-remote", "--exit-code", "--refs", "origin", ref]);
    throw failure("absent", { status: 2 });
  };
  assert.equal(await remoteRef(ref, { run }), null);
  await assert.rejects(
    remoteRef(ref, {
      run: () => {
        throw failure("permission denied", { status: 128 });
      },
    }),
    /permission/,
  );
  await assert.rejects(remoteRef(ref, { run: () => "" }), /Malformed/);
});

test("lost push response reconciles both refs, retries only the original pair, fails closed on a partial push", async () => {
  const plan = { head: sha, release: "b".repeat(40), tag: "c".repeat(40), target: "1.2.3" };
  let reads = 0;
  await assert.rejects(
    pushAtomic(plan, {
      ...fakeTime(),
      read: (ref, options) =>
        remoteRef(ref, {
          ...options,
          run() {
            reads++;
            throw Error("unexpected EOF");
          },
        }),
      run: () => assert.fail("never push if the remote state is unknown"),
    }),
    /unexpected EOF/,
  );
  assert.equal(reads, 4);
  for (const scenario of ["lost", "retry", "partial", "moved", "done", "denied"]) {
    let pushes = 0;
    let main = scenario === "done" ? plan.release : plan.head;
    let tag = scenario === "done" ? plan.tag : null;
    const push = pushAtomic(plan, {
      ...fakeTime(),
      read: async (ref) => (ref === "refs/heads/main" ? main : tag),
      run: (_bin, args) => {
        pushes++;
        assert.deepEqual(args, [
          "push",
          "--atomic",
          "--no-follow-tags",
          "origin",
          plan.release + ":refs/heads/main",
          plan.tag + ":refs/tags/v1.2.3",
        ]);
        if (scenario === "denied") throw new Error("protected branch");
        if (scenario === "lost") tag = plan.tag;
        if (scenario === "partial" || scenario === "lost") main = plan.release;
        if (scenario === "moved") main = "f".repeat(40);
        if (pushes === 1) throw new Error("unexpected EOF");
      },
    });
    if (["partial", "moved"].includes(scenario)) await assert.rejects(push, /partially published/);
    else if (scenario === "denied") await assert.rejects(push, /protected branch/);
    else await push;
    assert.equal(pushes, scenario === "retry" ? 2 : scenario === "done" ? 0 : 1);
  }
});

test("old tag cannot promote aliases and create Release needs an explicit 404", async () => {
  const tag = "v1.2.3";
  const refs = [tag, "v1.2.11", "v1.2.99-beta"].map((t) => sha + "\trefs/tags/" + t).join("\n");
  assert.equal(historicalTag(tag, refs), true);
  assert.equal(historicalTag("v1.2.11", refs), false);
  assert.throws(() => historicalTag("v9.0.0", refs), /Missing/);
  const missing = () => {
    throw failure("missing", { httpStatus: 404 });
  };
  let writes = 0;
  const create = (_cmd, args) => {
    writes++;
    assert(args.includes("--latest=false"));
  };
  const existing = () => ({ tag_name: tag });
  await ensureRelease(repository, tag, true, { read: existing, run: create });
  await assert.rejects(
    ensureRelease(repository, tag, true, {
      read: () => {
        throw failure("denied", { httpStatus: 403 });
      },
      run: create,
    }),
    /denied/,
  );
  assert.equal(writes, 0);
  let reads = 0;
  await ensureRelease(repository, tag, true, {
    read: () => (reads++ ? existing() : missing()),
    run: (...args) => {
      create(...args);
      throw new Error("unexpected EOF");
    },
  });
  assert.equal(writes, 1);
});
