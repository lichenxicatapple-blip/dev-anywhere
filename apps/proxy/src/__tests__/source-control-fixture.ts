import { execFileSync } from "node:child_process";
import { devNull } from "node:os";
import { onTestFinished, vi } from "vitest";

export function isolateGit(home: string) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

export function gitIn(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "测试 Author",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_NAME: "测试 Author",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  }).trimEnd();
}
