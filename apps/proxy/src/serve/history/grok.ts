import { acpHistoryMessage } from "./compact.js";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { SessionHistoryMessage } from "@dev-anywhere/shared";
import { prepareCommandLaunch } from "../../common/command-launch.js";
import { resolveGrokCommand } from "../../providers/grok.js";
import { SAFE_SESSION_ID_PATTERN } from "./types.js";

const execFileAsync = promisify(execFile);

export function parseGrokTranscript(markdown: string): SessionHistoryMessage[] {
  const messages: SessionHistoryMessage[] = [];
  let role: "user" | "assistant" | undefined;
  let lines: string[] = [];
  let fence: string | undefined;

  function finishMessage(): void {
    if (!role) return;
    const text = lines.join("\n").trim();
    if (text) messages.push({ role, text });
  }

  for (const line of markdown.split(/\r?\n/)) {
    const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (fenceMarker?.[1].startsWith(fence) && !fenceMarker[2].trim()) fence = undefined;
    } else if (fenceMarker) {
      fence = fenceMarker[1];
    } else {
      const heading = /^## (User|Assistant|Tools)\s*$/.exec(line)?.[1];
      if (heading) {
        finishMessage();
        role = heading === "User" ? "user" : heading === "Assistant" ? "assistant" : undefined;
        lines = [];
        continue;
      }
    }
    if (role) lines.push(line);
  }
  finishMessage();
  return messages.map(acpHistoryMessage);
}

export async function readGrokHistoryMessages(
  sessionId: string,
  env: NodeJS.ProcessEnv,
): Promise<SessionHistoryMessage[]> {
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId) || sessionId.startsWith("-")) return [];
  const cwd = homedir();
  const {
    command,
    args,
    env: launchEnv,
    windowsVerbatimArguments,
  } = prepareCommandLaunch(
    resolveGrokCommand(env, cwd),
    ["export", sessionId],
    env,
    process.platform,
    cwd,
  );
  // ACP session/load requires ownership of the conversation. Export can read a live session.
  const { stdout } = await execFileAsync(command, args, {
    cwd,
    env: launchEnv,
    windowsHide: true,
    windowsVerbatimArguments,
    timeout: 10_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return parseGrokTranscript(stdout);
}
