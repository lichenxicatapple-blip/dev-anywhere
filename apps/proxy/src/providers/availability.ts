import type { AgentCliAvailability, AgentCliStatus } from "@dev-anywhere/shared";
import { findAntigravityCandidates, resolveAntigravityCommand } from "./antigravity.js";
import { resolveClaudePtyCommand } from "./claude.js";
import { resolveCodexCommand } from "./codex.js";
import { resolveCursorCommand } from "./cursor.js";
import { findGrokCandidates, resolveGrokCommand } from "./grok.js";
import { resolveKimiCommand } from "./kimi.js";
import { findExecutableCandidates } from "./path-resolver.js";
import type { ProviderId } from "./types.js";
import { environmentValue } from "../common/executable.js";

interface AgentCliStatusOptions {
  suggestions?: Partial<Record<ProviderId, string[]>>;
}

type DetectedAgentCliStatus = AgentCliStatus;

const PROVIDER_BIN_NAMES: Record<ProviderId, readonly string[]> = {
  claude: ["claude"],
  codex: ["codex"],
  kimi: ["kimi"],
  cursor: ["agent", "cursor-agent"],
  antigravity: ["agy"],
  grok: ["grok"],
};
const PROVIDER_ENV_NAME: Record<
  ProviderId,
  "CLAUDE_BIN" | "CODEX_BIN" | "KIMI_BIN" | "CURSOR_BIN" | "AGY_BIN" | "GROK_BIN"
> = {
  claude: "CLAUDE_BIN",
  codex: "CODEX_BIN",
  kimi: "KIMI_BIN",
  cursor: "CURSOR_BIN",
  antigravity: "AGY_BIN",
  grok: "GROK_BIN",
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function uniqueSuggestions(paths: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const normalized = path?.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function discoverProviderCandidates(provider: ProviderId, env: NodeJS.ProcessEnv): string[] {
  const envPath = environmentValue(env, PROVIDER_ENV_NAME[provider]);
  const candidates =
    provider === "antigravity"
      ? findAntigravityCandidates(env)
      : provider === "grok"
        ? findGrokCandidates(env)
        : PROVIDER_BIN_NAMES[provider].flatMap((name) => findExecutableCandidates(name, env));
  return uniqueSuggestions([envPath, ...candidates]);
}

function attachSuggestions(
  availability: Omit<AgentCliAvailability, "suggestions">,
  suggestions: string[],
): AgentCliAvailability {
  return suggestions.length > 0 ? { ...availability, suggestions } : availability;
}

function detect(resolve: () => string, suggestions: string[] = []): AgentCliAvailability {
  try {
    const command = resolve();
    return attachSuggestions(
      { available: true, command },
      uniqueSuggestions([command, ...suggestions]),
    );
  } catch (err) {
    return attachSuggestions(
      { available: false, error: errorMessage(err) },
      uniqueSuggestions(suggestions),
    );
  }
}

export function detectAgentCliStatus(
  env: NodeJS.ProcessEnv = process.env,
  options: AgentCliStatusOptions = {},
): DetectedAgentCliStatus {
  return {
    claude: detect(
      () => resolveClaudePtyCommand(env),
      [...discoverProviderCandidates("claude", env), ...(options.suggestions?.claude ?? [])],
    ),
    codex: detect(
      () => resolveCodexCommand(env),
      [...discoverProviderCandidates("codex", env), ...(options.suggestions?.codex ?? [])],
    ),
    kimi: detect(
      () => resolveKimiCommand(env),
      [...discoverProviderCandidates("kimi", env), ...(options.suggestions?.kimi ?? [])],
    ),
    antigravity: detect(
      () => resolveAntigravityCommand(env),
      [
        ...discoverProviderCandidates("antigravity", env),
        ...(options.suggestions?.antigravity ?? []),
      ],
    ),
    cursor: detect(
      () => resolveCursorCommand(env),
      [...discoverProviderCandidates("cursor", env), ...(options.suggestions?.cursor ?? [])],
    ),
    grok: detect(
      () => resolveGrokCommand(env),
      [...discoverProviderCandidates("grok", env), ...(options.suggestions?.grok ?? [])],
    ),
  };
}
