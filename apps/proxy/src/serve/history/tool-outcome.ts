import { toolErrorOutput } from "@dev-anywhere/shared";

export interface HistoryOutcome {
  status: "done" | "error";
  denied?: true;
  output?: string;
}

const ACP_USER_DENIED_PATTERN =
  /^(?:permission check failed\b[^\n]*:\s*)?user denied permission(?:[.!]?$|(?:\s+to\b|\s*:))/iu;

// Match only a provider's error record, never arbitrary successful output, a
// command line, a policy refusal or the OS's "permission denied".
export function historyOutcome(
  provider: "claude" | "codex" | "acp",
  failed: boolean,
  error?: unknown,
  fallback?: unknown,
): HistoryOutcome {
  if (!failed) return { status: "done" };
  const output = toolErrorOutput(error) ?? toolErrorOutput(fallback);
  if (!output) return { status: "error" };
  if (
    /^Denied by remote user[.!]?$/iu.test(output) ||
    (provider === "claude" &&
      /^The user doesn't want to proceed with this tool use(?:[.!](?:\s.*)?|$)/iu.test(output)) ||
    (provider === "acp" && ACP_USER_DENIED_PATTERN.test(output))
  ) {
    return { status: "error", denied: true };
  }
  return { status: "error", output };
}
