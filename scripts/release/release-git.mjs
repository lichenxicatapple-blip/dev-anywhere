import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { command, retryNetwork, transient } from "./network.mjs";
import { writeRecord } from "./release-state.mjs";

const manifests = [
  "package.json",
  "apps/proxy/package.json",
  "apps/relay/package.json",
  "apps/web/package.json",
  "packages/shared/package.json",
];
const notes = "CHANGELOG.md";
const git = (...args) => command("git", args).trim();
const rev = (ref) => git("rev-parse", "--verify", ref);
const oid = /^[a-f0-9]{40}$/;
const tagRef = (target) => "refs/tags/v" + target;

export function repositoryState() {
  if (git("symbolic-ref", "--short", "HEAD") !== "main") throw new Error("Release from main only");
  const origin = git("remote", "get-url", "origin");
  if (git("remote", "get-url", "--push", "--all", "origin") !== origin) {
    throw new Error("Release requires the same fetch and push URL for origin");
  }
  return { cwd: process.cwd(), origin, head: rev("HEAD") };
}

function localTag(target) {
  const ref = tagRef(target);
  try {
    return rev(ref);
  } catch (error) {
    if (error.status === 128 && !git("for-each-ref", "--format=%(refname)", ref)) return null;
    throw error;
  }
}

function changes() {
  const flags = command("git", ["ls-files", "-v", "-z"]).split("\0");
  if (flags.some((file) => file && !file.startsWith("H "))) {
    throw new Error("Cannot verify unmerged, assume-unchanged or skip-worktree entries");
  }
  return command("git", ["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"])
    .split("\0")
    .filter(Boolean);
}

function assertRegular(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.mode & 0o111) throw new Error(`Unexpected file mode: ${path}`);
}

export function sourceState(target) {
  const state = repositoryState();
  if (localTag(target)) throw new Error(`Unrecognized local tag v${target}`);
  const dirty = changes();
  if (dirty.some((item) => ![" M CHANGELOG.md", "M  CHANGELOG.md"].includes(item))) {
    throw new Error(
      `Only a CHANGELOG.md draft is allowed. Commit or stash other changes:\n${dirty.join("\n")}`,
    );
  }
  for (const path of [notes, ...manifests]) assertRegular(path);
  if (
    !readFileSync(notes, "utf8")
      .split("\n")
      .some((line) => line.startsWith(`## [${target}]`))
  ) {
    throw new Error(`Missing CHANGELOG.md entry for ${target}`);
  }
  const current = JSON.parse(readFileSync(manifests[0], "utf8")).version;
  const old = current.split(".").map(Number),
    next = target.split(".").map(Number);
  const index = next.findIndex((part, i) => part !== old[i]);
  if (index < 0 || !(next[index] > old[index]))
    throw new Error(`${target} must be greater than ${current}`);
  return { ...state, target, draft: git("hash-object", notes), index: git("write-tree") };
}

export async function remoteRef(ref, { run = command, ...options } = {}) {
  return retryNetwork(
    `ls-remote ${ref}`,
    (timeout) => {
      let result;
      try {
        result = run("git", ["ls-remote", "--exit-code", "--refs", "origin", ref], {
          timeout,
        }).trim();
      } catch (error) {
        if (error.status === 2) return null;
        throw error;
      }
      const [id, actual] = result.split("\t");
      if (!oid.test(id) || actual !== ref) throw new Error(`Malformed remote ref ${ref}`);
      return id;
    },
    options,
  );
}

export async function verifyRemoteSource({ head, target }, options) {
  await retryNetwork(
    "fetch main",
    (timeout) =>
      command(
        "git",
        ["fetch", "--quiet", "--no-tags", "origin", "refs/heads/main:refs/remotes/origin/main"],
        { timeout },
      ),
    options,
  );
  if (rev("refs/remotes/origin/main") !== head)
    throw new Error("Local main does not match origin/main");
  if (await remoteRef(tagRef(target), options)) throw new Error(`Remote v${target} already exists`);
}

function manifestsFor(source, target) {
  return manifests.map((path) => {
    const original = command("git", ["show", `${source}:${path}`]);
    const next = JSON.stringify({ ...JSON.parse(original), version: target }, null, 2) + "\n";
    return { path, original, next };
  });
}

// Materialize the *expected* tree in a private index before changing the
// checkout. A commit hook, another writer or a same-subject commit cannot
// smuggle unrelated files into the push.
function expectedTree(directory, plan, files) {
  const index = join(directory, randomUUID() + ".index");
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const temp = (...args) => command("git", args, { env }).trim();
  try {
    temp("read-tree", plan.head);
    const draft = git("hash-object", "-w", notes);
    if (draft !== plan.draft) throw new Error("CHANGELOG changed before bump");
    temp("update-index", "--cacheinfo", "100644", draft, notes);
    for (const { path, next } of files) {
      const id = command("git", ["hash-object", "-w", "--stdin"], {
        input: next,
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
      temp("update-index", "--cacheinfo", "100644", id, path);
    }
    return temp("write-tree");
  } finally {
    rmSync(index, { force: true });
  }
}

export function prepareCommit(directory, record, source, emergency) {
  const files = manifestsFor(source.head, source.target);
  const tree = expectedTree(directory, source, files);
  const plan = { ...source, emergency, tree };
  if (JSON.stringify(sourceState(source.target)) !== JSON.stringify(source))
    throw new Error("Release source changed");
  writeRecord(record, plan);
  for (const { path, original, next } of files) {
    if (readFileSync(path, "utf8") !== original) throw new Error(`Changed before bump: ${path}`);
    writeFileSync(path, next);
  }
  git(
    "commit",
    "--only",
    "-m",
    `release: v${source.target}`,
    ...(emergency ? ["-m", "[skip tests]"] : []),
    "--",
    notes,
    ...manifests,
  );
  return plan;
}

export function checkPlan(plan, target, emergency) {
  const { origin, cwd } = repositoryState();
  if (
    target !== plan.target ||
    plan.origin !== origin ||
    plan.cwd !== cwd ||
    plan.emergency !== emergency ||
    ![plan.head, plan.tree, plan.draft, plan.index].every((id) => oid.test(id))
  ) {
    throw new Error("Pending release belongs to a different checkout, version or mode");
  }
}

// If commit was interrupted, undo only our exact generated bytes. A new
// invocation on the source commit must still run release:check and all guards.
export function restoreInterruptedBump(plan, directory) {
  if (plan.release || plan.tag || rev("HEAD") !== plan.head || git("write-tree") !== plan.index) {
    throw new Error("Interrupted release index or HEAD changed. Inspect manually.");
  }
  const files = manifestsFor(plan.head, plan.target);
  if (expectedTree(directory, plan, files) !== plan.tree)
    throw new Error("Interrupted release tree changed");
  for (const { path, original, next } of files) {
    assertRegular(path);
    if (![original, next].includes(readFileSync(path, "utf8")))
      throw new Error(`Unexpected edit: ${path}`);
  }
  for (const { path, original, next } of files) {
    if (readFileSync(path, "utf8") === next) writeFileSync(path, original);
  }
}

export function finishTag(directory, record, plan) {
  const state = repositoryState();
  const { target, head, tree } = plan;
  const release = state.head;
  const files = manifestsFor(head, target);
  if (
    changes().length ||
    (plan.release && plan.release !== release) ||
    git("show", "-s", "--format=%P", release) !== head ||
    rev("HEAD^{tree}") !== tree ||
    expectedTree(directory, plan, files) !== tree ||
    git("show", "-s", "--format=%B", release) !==
      `release: v${target}${plan.emergency ? "\n\n[skip tests]" : ""}`
  ) {
    throw new Error("Release commit, parent, tree or working directory changed. Refusing to push.");
  }
  const ref = tagRef(target);
  if (!localTag(target)) {
    if (plan.tag) throw new Error("Prepared tag was removed");
    git("tag", "-a", `v${target}`, "-m", `release: v${target}`, release);
  }
  const tag = rev(ref);
  if (
    rev(ref + "^{commit}") !== release ||
    git("cat-file", "-t", tag) !== "tag" ||
    (plan.tag && plan.tag !== tag)
  ) {
    throw new Error(`Local ${ref} does not match the prepared annotated tag`);
  }
  const ready = { ...plan, release, tag };
  writeRecord(record, ready);
  return ready;
}

export async function pushAtomic(
  plan,
  { read = remoteRef, run = command, validate = () => {}, ...options } = {},
) {
  const { head, release, target, tag } = plan;
  const ref = tagRef(target);
  // Each push attempt re-reads both refs. Share that retry budget with the
  // reads instead of nesting four reads inside each of four push attempts.
  const once = { ...options, retries: 0 };
  async function delivered() {
    const remoteTag = await read(ref, once);
    const main = await read("refs/heads/main", once);
    if (main === release && remoteTag === tag) return true;
    if (main === head && remoteTag === null) return false;
    throw new Error(
      `Remote main and ${ref} are divergent or partially published. Inspect both refs before proceeding.`,
    );
  }
  await retryNetwork(
    "atomic push",
    async (timeout) => {
      if (await delivered()) return;
      validate();
      try {
        run(
          "git",
          [
            "push",
            "--atomic",
            "--no-follow-tags",
            "origin",
            `${release}:refs/heads/main`,
            `${tag}:${ref}`,
          ],
          { timeout },
        );
      } catch (error) {
        // Even the final attempt can lose its reply after GitHub has committed.
        if (transient(error) && (await delivered())) return;
        throw error;
      }
    },
    options,
  );
}
