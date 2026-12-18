import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { command, githubRead, retryNetwork } from "./network.mjs";

const tagPattern = /^v(\d+)\.(\d+)\.(\d+)$/;

export function historicalTag(tag, refs) {
  const tags = refs
    .trim()
    .split("\n")
    .map((line) => line.split("\t")[1]?.replace(/^refs\/tags\//, ""));
  if (!tags.includes(tag)) throw new Error(`Missing release tag ${tag}`);
  const parts = (value) => tagPattern.exec(value).slice(1).map(Number);
  const current = parts(tag);
  return tags.some((value) => {
    if (!tagPattern.test(value)) return false;
    const other = parts(value);
    const index = current.findIndex((part, i) => part !== other[i]);
    return index >= 0 && current[index] < other[index];
  });
}

export async function ensureRelease(
  repository,
  tag,
  historical,
  { read = githubRead, run = command } = {},
) {
  const exists = async () => {
    try {
      const item = await read(`repos/${repository}/releases/tags/${tag}`);
      if (item.tag_name !== tag) throw new Error("Unexpected GitHub release");
      return true;
    } catch (error) {
      if (error.httpStatus === 404) return false;
      throw error;
    }
  };
  if (await exists()) return;
  try {
    run(
      "gh",
      [
        "release",
        "create",
        tag,
        "--repo",
        repository,
        "--verify-tag",
        "--title",
        `Release ${tag}`,
        "--generate-notes",
        ...(historical ? ["--latest=false"] : []),
      ],
      { timeout: 60000 },
    );
  } catch (error) {
    // A race or a lost response can leave a perfectly good Release.
    if (!(await exists())) throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tag = process.env.RELEASE_TAG;
  if (!tagPattern.test(tag)) throw new Error("Invalid release tag");
  const refs = await retryNetwork("release tags", (timeout) =>
    command("git", ["ls-remote", "--refs", "--tags", "origin", "refs/tags/v*"], { timeout }),
  );
  const historical = historicalTag(tag, refs);
  if (process.argv[2] === "classify") {
    appendFileSync(process.env.GITHUB_OUTPUT, `historical=${historical}\n`);
  } else if (process.argv[2] === "ensure") {
    await ensureRelease(process.env.GITHUB_REPOSITORY, tag, historical);
  } else throw new Error("Expected classify or ensure");
}
