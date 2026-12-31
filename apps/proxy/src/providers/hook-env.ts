import type { ProviderHookContext } from "./types.js";

export function withProviderHookEnv(
  env: NodeJS.ProcessEnv,
  context: ProviderHookContext | undefined,
): NodeJS.ProcessEnv {
  if (!context) return env;
  return {
    ...env,
    DEV_ANYWHERE_PROVIDER: context.provider,
    DEV_ANYWHERE_SESSION_ID: context.sessionId,
    DEV_ANYWHERE_HOOK_URL: context.hookUrl,
    DEV_ANYWHERE_HOOK_MARKER: context.marker,
    DEV_ANYWHERE_HOOK_TOKEN: context.token,
  };
}
