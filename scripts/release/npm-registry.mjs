import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { githubRead, retryAfter, retryNetwork, transient } from "./network.mjs";

const registry = "https://registry.npmjs.org";
const packages = ["relay", "proxy"];
const verificationBudget = 20 * 60_000;

// These packages already exist. Only a valid packument without the requested
// version proves absence. An HTTP 404 for the entire package proves nothing.
export async function lookup(name, version, timeout, request = fetch) {
  let response;
  try {
    response = await request(`${registry}/${name.replace("/", "%2f")}`, {
      signal: AbortSignal.timeout(Math.min(12000, timeout)),
      redirect: "error",
      headers: { accept: "application/vnd.npm.install-v1+json", "cache-control": "no-cache" },
    });
    if (!response.ok) {
      const error = new Error(`${name} registry HTTP ${response.status}`);
      error.httpStatus = response.status;
      error.retryAfterMs = retryAfter(response.headers.get("retry-after"));
      throw error;
    }
    const data = await response.json();
    if (
      data?.name !== name ||
      typeof data.versions !== "object" ||
      !data.versions ||
      Array.isArray(data.versions) ||
      !Object.keys(data.versions).length
    ) {
      throw new Error(`Invalid registry metadata for ${name}`);
    }
    if (!Object.hasOwn(data.versions, version)) return "absent";
    const entry = data.versions[version];
    if (entry?.version !== version || (entry.name && entry.name !== name)) {
      throw new Error(`Registry version mismatch for ${name}@${version}`);
    }
    const { tarball, integrity } = entry.dist ?? {};
    if (!tarball || !integrity) return "processing";
    if (
      tarball !== `${registry}/${name}/-/${name.split("/").at(-1)}-${version}.tgz` ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)
    ) {
      throw new Error(`Invalid dist metadata for ${name}@${version}`);
    }
    return "available";
  } catch (error) {
    if (error.name === "TimeoutError" || error.name === "SyntaxError") {
      throw new Error(`${name} registry response timed out or truncated`, { cause: error });
    }
    throw error.cause?.code ? error.cause : error;
  }
}

export async function verifyPackages(
  version,
  { read = lookup, sleep = delay, now = Date.now } = {},
) {
  const start = now();
  const deadline = start + verificationBudget;
  const pending = new Set(packages.map((part) => "@dev-anywhere/" + part));
  for (let round = 0; now() < deadline; round++) {
    let wait = [5000, 10000, 20000][round] ?? 30000;
    await Promise.all(
      [...pending].map(async (name) => {
        let state;
        try {
          state = await read(name, version, deadline - now());
          if (state === "available") pending.delete(name);
        } catch (error) {
          if (!transient(error)) throw error;
          wait = Math.max(wait, error.retryAfterMs ?? 0);
          state = error.message;
        }
        console.log(`[npm +${Math.floor((now() - start) / 1000)}s] ${name}@${version} ${state}`);
      }),
    );
    if (!pending.size) return;
    await sleep(Math.max(0, Math.min(deadline - now(), wait)));
  }
  throw new Error(
    `npm propagation exceeded 20 minutes for ${[...pending].join(", ")}@${version}. Re-run failed jobs to verify without publishing again.`,
  );
}

// Receipts are hints to avoid duplicate PUTs, never evidence of availability.
// Only trust this repository's release workflow, not artifacts from PRs.
export async function hasReceipt(name, repository, read = githubRead) {
  const base = `repos/${repository}/actions`;
  const result = await read(`${base}/artifacts?name=${encodeURIComponent(name)}&per_page=100`);
  if (!Array.isArray(result.artifacts) || result.total_count !== result.artifacts.length) {
    throw new Error("Could not determine previous npm submissions");
  }
  for (const artifact of result.artifacts) {
    if (artifact.expired || artifact.name !== name) continue;
    if (!Number.isSafeInteger(artifact.workflow_run?.id))
      throw new Error("Missing npm receipt provenance");
    const run = await read(`${base}/runs/${artifact.workflow_run.id}`);
    if (!run.path || !run.event || !run.head_repository?.full_name)
      throw new Error("Incomplete npm receipt provenance");
    if (
      run.path === ".github/workflows/release.yml" &&
      ["push", "workflow_dispatch"].includes(run.event) &&
      run.head_repository?.full_name === repository
    )
      return true;
  }
  return false;
}

function publish(name, historical) {
  // Let the verification job handle ambiguous PUTs. Do not let npm retry a PUT itself.
  const { GH_TOKEN: _token, ...env } = process.env;
  const result = spawnSync(
    "pnpm",
    [
      "--filter",
      name,
      "--fail-if-no-match",
      "publish",
      "--no-git-checks",
      "--access",
      "public",
      ...(historical ? ["--tag", "recovery"] : []),
    ],
    {
      encoding: "utf8",
      timeout: 5 * 60000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...env, npm_config_fetch_retries: "0" },
    },
  );
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  return result;
}

export async function submit(
  part,
  version,
  {
    read = lookup,
    received = hasReceipt,
    submitPackage = publish,
    repository = process.env.GITHUB_REPOSITORY,
    historical = false,
  } = {},
) {
  if (!packages.includes(part)) throw new Error("Invalid package");
  const name = "@dev-anywhere/" + part;
  const receipt = `npm-accepted-${part}-${version}`;
  const state = await retryNetwork("npm metadata", (timeout) => read(name, version, timeout));
  if (state !== "absent" || (await received(receipt, repository))) {
    console.log(`${name}@${version} already submitted or visible. Verification required.`);
    return;
  }
  const result = submitPackage(name, historical);
  const details = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status === 0) return { receipt, status: "accepted" };
  if (/\b(?:E?409)\b/i.test(details) && /previously staged version/i.test(details)) {
    return { receipt, status: "staged" };
  }
  if (result.signal || transient(result.error ?? new Error(details))) {
    return { receipt, status: "uncertain" };
  }
  throw new Error(`${name}@${version} publish failed (${result.error?.code ?? result.status})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [action, part] = process.argv.slice(2);
  const version = process.env.RELEASE_VERSION;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid RELEASE_VERSION");
  if (action === "verify") await verifyPackages(version);
  else if (action === "publish") {
    const result = await submit(part, version, { historical: process.env.HISTORICAL === "true" });
    if (result) {
      console.log(`${part}@${version} ${result.status}. Waiting for registry verification.`);
      writeFileSync(join(process.env.RUNNER_TEMP, result.receipt), JSON.stringify(result));
      appendFileSync(process.env.GITHUB_OUTPUT, `receipt=${result.receipt}\n`);
    }
  } else throw new Error("Expected publish or verify");
}
