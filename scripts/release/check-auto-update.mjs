import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { command, githubRead } from "./network.mjs";

export function githubRepository(origin) {
  const match =
    /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
      origin,
    );
  if (!match) throw new Error("origin must be a GitHub SSH or HTTPS repository URL");
  return match[1];
}

const upgrade = (os, mode) => `Native automatic update (${os}-latest, ${mode})`;
const requirements = [
  ...["ubuntu", "windows"].flatMap((os) =>
    ["daemon", "system"].map((mode) => [upgrade(os, mode), []]),
  ),
  [
    "Native macOS acceptance",
    [
      "Native system service (macos-latest)",
      upgrade("macos", "daemon"),
      upgrade("macos", "system"),
    ],
  ],
];

// The workflow also runs browser checks. Only native acceptance blocks this
// gate. Check one main push, including the steps of the consolidated Mac job.
export function pendingAcceptance(run, jobs) {
  const pending = [];
  const failed = [];
  if (run.conclusion === "cancelled") failed.push("Main Verification was cancelled");
  for (const [name, steps] of requirements) {
    const matches = jobs.filter(
      (job) =>
        (!job.head_sha || job.head_sha === run.head_sha) &&
        (!job.run_id || job.run_id === run.id) &&
        (!job.run_attempt || !run.run_attempt || job.run_attempt === run.run_attempt) &&
        (job.name === name || job.name.endsWith(" / " + name)),
    );
    const job = matches[0];
    const link = job?.html_url ?? run.html_url;
    if (matches.length > 1) failed.push(`${name} ambiguous in ${link}`);
    if (!job || job.status !== "completed") {
      (run.status === "completed" ? failed : pending).push(
        `${name} ${job?.status ?? "missing"} ${link}`,
      );
    } else if (job.conclusion !== "success") {
      failed.push(`${name} ${job.conclusion} ${link}`);
    }
    for (const step of steps) {
      const found = job?.steps?.filter((item) => item.name === step) ?? [];
      if (job?.status !== "completed" && found[0]?.status !== "completed") continue;
      if (
        found.length !== 1 ||
        found[0].status !== "completed" ||
        found[0].conclusion !== "success"
      ) {
        failed.push(`${step} ${found[0]?.conclusion ?? "missing"} ${link}`);
      }
    }
  }
  if (failed.length)
    throw new Error(
      `Native acceptance blocked for ${run.head_sha}\n${failed.join("\n")}\n${run.html_url}`,
    );
  return pending;
}

export async function checkAutoUpdate(
  sha,
  {
    probe = false,
    now = Date.now,
    sleep = delay,
    read = githubRead,
    signal,
    repository = githubRepository(command("git", ["remote", "get-url", "origin"]).trim()),
  } = {},
) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Expected an exact main commit SHA");
  const start = now();
  const deadline = start + (probe ? 60000 : 15 * 60000);
  const api = (path) => read(`repos/${repository}/${path}`, { deadline, now, signal });
  let lastReport;
  while (now() < deadline) {
    signal?.throwIfAborted();
    const { workflow_runs: runs } = await api(
      `actions/workflows/main.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=20`,
    );
    const run = runs
      .filter(
        (item) => item.head_sha === sha && item.head_branch === "main" && item.event === "push",
      )
      .sort((a, b) => b.run_number - a.run_number)[0];
    if (!run) {
      if (now() - start >= 60000) break;
      lastReport = `No Main Verification push found for ${sha}`;
    } else {
      const { jobs, total_count } = await api(
        `actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
      );
      if (total_count > jobs.length) throw new Error(`Incomplete job list for ${run.html_url}`);
      const pending = pendingAcceptance(run, jobs);
      if (run.conclusion === "failure")
        console.warn(`Other Main Verification jobs failed: ${run.html_url}`);
      if (!pending.length) {
        console.log(
          `Native automatic updates passed for ${sha} on all platforms and modes: ${run.html_url}`,
        );
        return;
      }
      const report = `Native checks pending for ${sha}\n${pending.join("\n")}`;
      if (report !== lastReport) console.log(report);
      if (probe) return;
      lastReport = report;
    }
    await sleep(Math.min(run ? 15000 : 5000, deadline - now()), undefined, { signal });
  }
  throw new Error(`Timed out waiting for Main Verification. ${lastReport ?? sha}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [sha, flag] = process.argv.slice(2);
  if (flag && flag !== "--probe")
    throw new Error("Usage: check-auto-update.mjs <main-sha> [--probe]");
  await checkAutoUpdate(sha, { probe: flag === "--probe" });
}
