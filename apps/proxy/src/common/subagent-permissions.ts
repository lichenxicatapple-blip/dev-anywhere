import {
  SubagentPermissionSchema,
  type ProviderId,
  type SubagentPermission,
} from "@dev-anywhere/shared";

type Ceiling = SubagentPermission | "unresolved";
const bypass: Record<ProviderId, readonly string[]> = {
  claude: ["--dangerously-skip-permissions"],
  codex: ["--dangerously-bypass-approvals-and-sandbox", "--yolo"],
  cursor: ["--yolo", "--force", "-f"],
  antigravity: ["--dangerously-skip-permissions"],
  grok: ["--always-approve"],
  // Neither of Kimi's native automatic modes is a portable grant.
  kimi: [],
};

function nativeMode(provider: ProviderId, value: string): Ceiling {
  if (value === "default" || value === "plan") return value;
  if (provider === "claude") return SubagentPermissionSchema.safeParse(value).data ?? "unresolved";
  if (provider === "antigravity") {
    if (value === "accept-edits") return "acceptEdits";
    if (value === "auto") return value;
  }
  if (provider === "kimi" && (value === "yolo" || value === "auto")) return "auto";
  if (provider === "cursor" && value === "agent") return "default";
  return "unresolved";
}

// Inspect the wrapper's original argv, never the prompt or injected agent settings.
// A local TUI reports a ceiling at spawn, not its live Shift+Tab state.
export function terminalPermission(provider: ProviderId, args: readonly string[]): Ceiling {
  let result: Ceiling | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--" || arg === "-" || !arg.startsWith("-")) break;
    const equal = arg.indexOf("=");
    const flag = equal < 0 ? arg : arg.slice(0, equal);
    const value = () => (equal < 0 ? args[++i] : arg.slice(equal + 1));
    let mode: Ceiling;
    if (bypass[provider].includes(arg)) mode = "bypassPermissions";
    else if (arg === "--plan") mode = "plan";
    else if (
      (flag === "--permission-mode" && (provider === "claude" || provider === "grok")) ||
      (flag === "--mode" && ["antigravity", "cursor", "kimi"].includes(provider))
    ) {
      mode = nativeMode(provider, value() ?? "");
    } else if (provider === "kimi" && (arg === "--auto" || arg === "--yolo" || arg === "-y"))
      mode = "auto";
    else if (provider === "cursor" && arg === "--auto-review") mode = "auto";
    else if (provider === "codex" && (flag === "--ask-for-approval" || flag === "-a")) {
      if (value() !== "on-request") return "unresolved";
      mode = "default";
    } else if (provider === "codex" && (flag === "-s" || flag === "--sandbox")) {
      const sandbox = value();
      if (sandbox !== "workspace-write" && sandbox !== "read-only") return "unresolved";
      mode = sandbox === "read-only" ? "plan" : "default";
    } else if (provider === "codex" && (flag === "-c" || flag === "--config")) {
      const config = value() ?? "";
      if (/^(model|model_reasoning_effort)\s*=/.test(config)) continue;
      if (/^approval_policy\s*=\s*(?:"on-request"|'on-request'|on-request)$/.test(config))
        mode = "default";
      else if (
        /^sandbox_mode\s*=\s*(?:"workspace-write"|'workspace-write'|workspace-write)$/.test(config)
      )
        mode = "default";
      else if (/^sandbox_mode\s*=\s*(?:"read-only"|'read-only'|read-only)$/.test(config))
        mode = "plan";
      else return "unresolved";
    } else if (
      ["--model", "-m", "--cwd", "--add-dir"].includes(flag) ||
      (provider === "claude" && flag === "--effort") ||
      (provider === "kimi" && ["-S", "--session"].includes(flag)) ||
      (provider === "codex" && ["-C", "--cd", "--image", "-i"].includes(flag))
    ) {
      const option = value();
      if (!option || option.startsWith("-")) return "unresolved";
      continue;
    } else if (["claude", "antigravity"].includes(provider) && ["-r", "--resume"].includes(flag)) {
      // `-r` / `--resume` accepts either an inline value, a session id token, or bare interactive picker.
      if (equal < 0 && args[i + 1] && !args[i + 1]!.startsWith("-")) i++;
      continue;
    } else if (
      arg === "--no-alt-screen" ||
      arg === "--verbose" ||
      (["claude", "antigravity", "kimi"].includes(provider) &&
        ["-c", "--continue"].includes(arg)) ||
      (provider === "claude" && ["--ide", "--chrome", "--no-chrome"].includes(arg))
    )
      continue;
    else if (
      (provider === "claude" && ["-p", "--print"].includes(flag)) ||
      (provider === "cursor" && flag === "--print")
    )
      break;
    else return "unresolved";
    if (mode === "unresolved" || (result && result !== mode)) return "unresolved";
    result = mode;
  }
  return result ?? "default";
}

export function tightenCeiling(old: Ceiling | undefined, next: Ceiling): Ceiling {
  if (old === undefined || old === next) return next;
  if (old === "unresolved" || next === "unresolved") return "unresolved";
  if (old === "dontAsk" || next === "dontAsk") return "unresolved";
  if (old === "plan" || next === "plan") return "plan";
  if (old === "bypassPermissions") return next;
  if (next === "bypassPermissions") return old;
  return "default";
}

export function effectivePermission(
  source: ProviderId,
  ceiling: Ceiling | undefined,
  target: ProviderId,
  plan: boolean,
): SubagentPermission {
  if (!ceiling || ceiling === "unresolved") throw new Error("permission_unresolved");
  if (ceiling === "dontAsk") {
    if (plan || source !== "claude" || target !== "claude")
      throw new Error("permission_unmappable");
    return ceiling;
  }
  if (plan || ceiling === "plan") {
    // Cursor and Grok ACP plan mode disables shell tools and blocks on an interactive
    // CreatePlan prompt, so a child session cannot invoke `dev-anywhere delegate reply`.
    if (target === "codex" || target === "cursor" || target === "grok")
      throw new Error("permission_unmappable");
    return "plan";
  }
  if (ceiling === "bypassPermissions") return ceiling;
  if (source === target && (target === "claude" || target === "antigravity")) return ceiling;
  return "default";
}
