import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { hasReceipt, lookup, submit, verifyPackages } from "./npm-registry.mjs";

const name = "@dev-anywhere/proxy";
const version = "1.2.3";
const dist = {
  tarball: `https://registry.npmjs.org/${name}/-/proxy-${version}.tgz`,
  integrity: "sha512-" + createHash("sha512").update("tarball").digest("base64"),
};
const registry =
  (versions) =>
  async (url, { signal }) => {
    assert.equal(url, "https://registry.npmjs.org/@dev-anywhere%2fproxy");
    assert(signal instanceof AbortSignal);
    return Response.json({ name, versions });
  };
const metadata = (versions) => lookup(name, version, 30000, registry(versions));
const absent = () => "absent";

test("only explicit absence in a valid packument can authorize publish", async () => {
  assert.equal(await metadata({ "1.2.2": {} }), "absent");
  assert.equal(await metadata({ [version]: { version } }), "processing");
  assert.equal(await metadata({ [version]: { name, version, dist } }), "available");
  await assert.rejects(metadata({}), /Invalid registry/);
  await assert.rejects(metadata({ [version]: { name, version: "1.2.4", dist } }), /mismatch/);
  await assert.rejects(
    metadata({
      [version]: { name, version, dist: { ...dist, tarball: "https://other.invalid/package.tgz" } },
    }),
    /Invalid dist/,
  );
  for (const status of [401, 403, 404]) {
    const read = (pkg, v, timeout) =>
      lookup(pkg, v, timeout, async () => new Response("error", { status }));
    await assert.rejects(
      submit("proxy", version, { read, submitPackage: () => assert.fail("unexpected PUT") }),
      { httpStatus: status },
    );
  }
});

test("a receipt prevents duplicate submissions, including independent retries after the other package failed", async () => {
  const receipt = "npm-accepted-proxy-1.2.3";
  const repo = "owner/name";
  const read = async (path) =>
    path.includes("artifacts?")
      ? { total_count: 1, artifacts: [{ name: receipt, workflow_run: { id: 42 } }] }
      : {
          path: ".github/workflows/release.yml",
          event: "push",
          head_repository: { full_name: repo },
        };
  assert.equal(await hasReceipt(receipt, repo, read), true);
  await assert.rejects(
    hasReceipt(receipt, repo, (path) => (path.includes("artifacts?") ? read(path) : {})),
    /provenance/,
  );
  assert.equal(
    await hasReceipt(receipt, repo, async (path) => ({
      ...(await read(path)),
      event: "pull_request",
    })),
    false,
  );
  for (const state of ["available", "processing", "absent"]) {
    await submit("proxy", version, {
      read: () => state,
      received: async (key) => {
        assert.equal(key, receipt);
        return true;
      },
      submitPackage: () => assert.fail("unexpected PUT"),
    });
  }
  await assert.rejects(
    submit("proxy", version, {
      read: absent,
      received: () => {
        throw Error("receipt query failed");
      },
      submitPackage: () => assert.fail(),
    }),
    /query failed/,
  );
});

test("accepted, staged and ambiguous publish attempts are recorded once but still need verification", async () => {
  for (const [status, result] of [
    ["accepted", { status: 0 }],
    [
      "staged",
      {
        status: 1,
        stderr: 'npm error 409 Conflict - Cannot publish over previously staged version "1.2.3".',
      },
    ],
    ["uncertain", { status: 1, stderr: "npm error ECONNRESET" }],
    ["uncertain", { status: null, error: { code: "ETIMEDOUT" } }],
  ]) {
    let puts = 0;
    const receipt = await submit("proxy", version, {
      read: absent,
      received: () => false,
      submitPackage: (pkg) => {
        assert.equal(pkg, name);
        puts++;
        return result;
      },
    });
    assert.equal(puts, 1);
    assert.deepEqual(receipt, { receipt: "npm-accepted-proxy-1.2.3", status });
  }
  for (const stderr of ["npm error 403 Access denied", "npm error 409 Conflict", "Build failed"]) {
    await assert.rejects(
      submit("proxy", version, {
        read: absent,
        received: () => false,
        submitPackage: () => ({ status: 1, stderr }),
      }),
      /publish failed/,
    );
  }
});

test("parallel polling tolerates 12 minutes of processing and shares a strict 20-minute deadline", async () => {
  let elapsed = 0;
  const waits = [];
  const clock = {
    now: () => elapsed,
    sleep: async (ms) => {
      waits.push(ms);
      elapsed += ms;
    },
  };
  const calls = [];
  await verifyPackages(version, {
    ...clock,
    read: async (pkg, v) => {
      calls.push([pkg, elapsed]);
      assert.equal(v, version);
      if (pkg === name && elapsed === 35000)
        throw Object.assign(new Error("HTTP 429"), { httpStatus: 429, retryAfterMs: 60000 });
      return elapsed >= (pkg === name ? 720000 : 420000) ? "available" : "processing";
    },
  });
  assert.deepEqual(calls.slice(0, 2), [
    ["@dev-anywhere/relay", 0],
    [name, 0],
  ]);
  assert.deepEqual(waits.slice(0, 5), [5000, 10000, 20000, 60000, 30000]);
  assert.ok(elapsed >= 720000 && elapsed < 750000);
  assert.ok(!calls.some(([pkg, at]) => pkg !== name && at >= 450000));
  elapsed = 0;
  await assert.rejects(verifyPackages(version, { ...clock, read: absent }), /20 minutes/);
  assert.equal(elapsed, 1200000);
  elapsed = 0;
  await assert.rejects(
    verifyPackages(version, {
      ...clock,
      read: () => {
        throw Object.assign(new Error("denied"), { httpStatus: 403 });
      },
    }),
    /denied/,
  );
  assert.equal(elapsed, 0);
});
