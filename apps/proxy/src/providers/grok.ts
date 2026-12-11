import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { environmentValue } from "../common/executable.js";
import { findExecutableCandidates, resolveExecutable } from "./path-resolver.js";
import type { ProviderAdapter } from "./types.js";

const NOT_FOUND =
  "Grok Build CLI (grok) not found. Set GROK_BIN or install it: https://docs.grok.com/build/overview";

export class GrokPermissionModeUnsupportedError extends Error {
  constructor(permissionMode: string) {
    super(`Grok Build 不支持审批策略“${permissionMode}”。请刷新页面后重新选择。`);
  }
}

export function resolveGrokAcpMode(permissionMode?: string): string {
  switch (permissionMode) {
    case undefined:
    case "default":
    case "bypassPermissions":
      return "default";
    case "plan":
      return "plan";
    default:
      throw new GrokPermissionModeUnsupportedError(permissionMode);
  }
}

export function findGrokCandidates(env: NodeJS.ProcessEnv, cwd?: string): string[] {
  const localBin = join(environmentValue(env, "HOME") || homedir(), ".local", "bin", "grok");
  return [
    ...findExecutableCandidates("grok", env, { cwd }),
    ...(isAbsolute(localBin) ? findExecutableCandidates(localBin, env, { cwd }) : []),
  ];
}

export function resolveGrokCommand(env: NodeJS.ProcessEnv, cwd?: string): string {
  if (environmentValue(env, "GROK_BIN")?.trim()) {
    return resolveExecutable("grok", env, "GROK_BIN", NOT_FOUND, cwd);
  }
  const [command] = findGrokCandidates(env, cwd);
  if (!command) throw new Error(NOT_FOUND);
  return command;
}

export const GROK_PROVIDER: ProviderAdapter = {
  id: "grok",
  displayName: "Grok Build",
  capabilities: {
    supportsHooks: false,
    supportsSessionScopedConfig: true,
    supportsProjectScopedConfig: true,
    supportsGlobalSetup: false,
  },
  buildJsonCommand({ cwd, permissionMode }, env) {
    resolveGrokAcpMode(permissionMode);
    return {
      command: resolveGrokCommand(env, cwd),
      args: [
        "agent",
        ...(permissionMode === "bypassPermissions" ? ["--always-approve"] : []),
        "stdio",
      ],
      env,
    };
  },
  buildTerminalCommand({ cwd, args, permissionMode }, env) {
    const command = resolveGrokCommand(env, cwd);
    if (permissionMode === undefined) return { command, args: [...args], env };
    const mode = resolveGrokAcpMode(permissionMode);
    return {
      command,
      args: [
        "--no-alt-screen",
        ...(permissionMode === "bypassPermissions"
          ? ["--always-approve"]
          : ["--permission-mode", mode]),
        ...args,
      ],
      env,
    };
  },
};
