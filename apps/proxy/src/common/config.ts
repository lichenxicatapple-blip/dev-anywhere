import { relayTarget } from "./device-identity.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "./atomic-write.js";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { CONFIG_PATH, PROFILE_NAME, defaultHookPortForProfile } from "./paths.js";
import { serviceLogger } from "./logger.js";
import { VALID_LOG_LEVELS, loadProxyRuntimeEnv } from "./runtime-env.js";
import { withSystemHttpProxy } from "./system-http-proxy.js";
import type { ProviderId } from "../providers/types.js";

export type { LogLevel } from "./runtime-env.js";

export interface ProxyConfig {
  profileName: string;
  // 只跟随当前已认证 Relay 的更高稳定版本；不会独立追 npm latest，也不会降级。
  autoUpdate: boolean;
  // 保留未设置的状态，启动时按最终 Relay 地址和运行环境选择默认策略。
  keepAwakeOnAc?: boolean;
  relayName: string;
  relayUrl?: string;
  hookPort?: number;
  claudeBin?: string;
  codexBin?: string;
  kimiBin?: string;
  cursorBin?: string;
  agyBin?: string;
  grokBin?: string;
  agentCliSuggestions: Record<ProviderId, string[]>;
  sources: {
    relayName: "cli" | "profile" | "env";
    relayUrl: "env" | "file" | "none";
    hookPort: "env" | "default";
    claudeBin: "env" | "file" | "none";
    codexBin: "env" | "file" | "none";
    kimiBin: "env" | "file" | "none";
    cursorBin: "env" | "file" | "none";
    agyBin: "env" | "file" | "none";
    grokBin: "env" | "file" | "none";
  };
}

const LogLevelSchema = z.enum(VALID_LOG_LEVELS);
// LogLevel 由 runtime-env.ts 定义并 re-export，schema 用同一组字面量保证两边对齐。

const RelayTargetSchema = z
  .object({
    url: z.string().optional(),
    // Parse existing profiles without ever using this value as a credential.
    proxyToken: z.string().optional(),
  })
  .strict();

const ProxyProfileSchema = z
  .object({
    relay: z.string().optional(),
  })
  .strict();

const AgentCliSchema = z
  .object({
    claudeBin: z.string().optional(),
    codexBin: z.string().optional(),
    kimiBin: z.string().optional(),
    cursorBin: z.string().optional(),
    agyBin: z.string().optional(),
    grokBin: z.string().optional(),
    claudeBinHistory: z.array(z.string()).optional(),
    codexBinHistory: z.array(z.string()).optional(),
    kimiBinHistory: z.array(z.string()).optional(),
    cursorBinHistory: z.array(z.string()).optional(),
    agyBinHistory: z.array(z.string()).optional(),
    grokBinHistory: z.array(z.string()).optional(),
  })
  .strict();

// .strict() 在顶层捕获拼错的字段（"relayss" / "profile"），但 profiles/relays 内部
// 是 record（用户定义键），不限制键名。
const ProxyConfigFileSchema = z
  .object({
    defaultProfile: z.string().optional(),
    autoUpdate: z.boolean().optional(),
    keepAwakeOnAc: z.boolean().optional(),
    profiles: z.record(z.string(), ProxyProfileSchema),
    relays: z.record(z.string(), RelayTargetSchema),
    agentCli: AgentCliSchema.optional(),
    logLevel: LogLevelSchema.optional(),
  })
  .strict();

type ProxyConfigFile = z.infer<typeof ProxyConfigFileSchema>;
type RelayTargetConfig = z.infer<typeof RelayTargetSchema>;
type AgentCliConfig = z.infer<typeof AgentCliSchema>;

function readConfigFile(): ProxyConfigFile {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`Dev Anywhere config not found at ${CONFIG_PATH}. Run "dev-anywhere init".`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
  } catch (err) {
    throw new Error(
      `${CONFIG_PATH} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  const parsed = ProxyConfigFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(
        (issue) => `  ${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`,
      )
      .join("\n");
    throw new Error(`Invalid config at ${CONFIG_PATH}:\n${issues}`);
  }
  return parsed.data;
}

type AgentCliField = "claudeBin" | "codexBin" | "kimiBin" | "cursorBin" | "agyBin" | "grokBin";
type AgentCliHistoryField =
  | "claudeBinHistory"
  | "codexBinHistory"
  | "kimiBinHistory"
  | "cursorBinHistory"
  | "agyBinHistory"
  | "grokBinHistory";

const AGENT_CLI_FIELDS: Record<ProviderId, AgentCliField> = {
  claude: "claudeBin",
  codex: "codexBin",
  kimi: "kimiBin",
  cursor: "cursorBin",
  antigravity: "agyBin",
  grok: "grokBin",
};

const AGENT_CLI_HISTORY_FIELDS: Record<ProviderId, AgentCliHistoryField> = {
  claude: "claudeBinHistory",
  codex: "codexBinHistory",
  kimi: "kimiBinHistory",
  cursor: "cursorBinHistory",
  antigravity: "agyBinHistory",
  grok: "grokBinHistory",
};

export function agentCliField(provider: ProviderId): AgentCliField {
  return AGENT_CLI_FIELDS[provider];
}

function agentCliHistoryField(provider: ProviderId): AgentCliHistoryField {
  return AGENT_CLI_HISTORY_FIELDS[provider];
}

function validateAgentCliPath(path: string): string {
  const normalized = path.trim();
  if (!normalized) throw new Error("请输入 CLI 路径");
  if (!isAbsolute(normalized)) throw new Error("CLI 路径必须是绝对路径");
  return normalized;
}

function uniqueAbsolutePaths(paths: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const normalized = path?.trim();
    if (!normalized || !isAbsolute(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function resolveRelayConfig(
  fromFile: ProxyConfigFile,
  requestedRelayName?: string,
  envRelayUrl?: string,
): {
  relayName: string;
  relayNameSource: ProxyConfig["sources"]["relayName"];
  relay: RelayTargetConfig;
} {
  const profile = fromFile.profiles[PROFILE_NAME];
  if (!requestedRelayName && envRelayUrl && !profile?.relay?.trim()) {
    return {
      relayName: "environment",
      relayNameSource: "env",
      relay: {},
    };
  }
  if (!profile) {
    const available = Object.keys(fromFile.profiles).sort();
    throw new Error(
      `Unknown profile "${PROFILE_NAME}". Available profiles: ${available.length > 0 ? available.join(", ") : "(none)"}`,
    );
  }

  const relayName = requestedRelayName?.trim() || profile.relay?.trim();
  if (!relayName) {
    throw new Error(`Profile "${PROFILE_NAME}" must specify a relay.`);
  }

  const relay = fromFile.relays[relayName];
  if (!relay) {
    const available = Object.keys(fromFile.relays).sort();
    throw new Error(
      `Unknown relay "${relayName}". Available relays: ${available.length > 0 ? available.join(", ") : "(none)"}`,
    );
  }

  return {
    relayName,
    relayNameSource: requestedRelayName?.trim() ? "cli" : "profile",
    relay,
  };
}

export function loadConfig(options?: { relayName?: string }): ProxyConfig {
  const env = loadProxyRuntimeEnv();
  const fromFile = readConfigFile();
  const agentCli = fromFile.agentCli ?? {};
  const resolved = resolveRelayConfig(fromFile, options?.relayName, env.relayUrl);
  const claudeBin = env.claudeBin ?? agentCli.claudeBin;
  const codexBin = env.codexBin ?? agentCli.codexBin;
  const kimiBin = env.kimiBin ?? agentCli.kimiBin;
  const cursorBin = env.cursorBin ?? agentCli.cursorBin;
  const agyBin = env.agyBin ?? agentCli.agyBin;
  const grokBin = env.grokBin ?? agentCli.grokBin;
  const config: ProxyConfig = {
    profileName: PROFILE_NAME,
    // 自动升级是 daemon 的默认维护策略；用户可在 config.json 显式设 false 关闭。
    autoUpdate: fromFile.autoUpdate ?? true,
    keepAwakeOnAc: fromFile.keepAwakeOnAc,
    relayName: resolved.relayName,
    relayUrl: env.relayUrl ?? resolved.relay.url,
    hookPort: env.hookPort ?? defaultHookPortForProfile(PROFILE_NAME),
    claudeBin,
    codexBin,
    kimiBin,
    cursorBin,
    agyBin,
    grokBin,
    agentCliSuggestions: {
      claude: uniqueAbsolutePaths([
        env.claudeBin,
        agentCli.claudeBin,
        ...(agentCli.claudeBinHistory ?? []),
      ]),
      codex: uniqueAbsolutePaths([
        env.codexBin,
        agentCli.codexBin,
        ...(agentCli.codexBinHistory ?? []),
      ]),
      kimi: uniqueAbsolutePaths([
        env.kimiBin,
        agentCli.kimiBin,
        ...(agentCli.kimiBinHistory ?? []),
      ]),
      cursor: uniqueAbsolutePaths([
        env.cursorBin,
        agentCli.cursorBin,
        ...(agentCli.cursorBinHistory ?? []),
      ]),
      antigravity: uniqueAbsolutePaths([
        env.agyBin,
        agentCli.agyBin,
        ...(agentCli.agyBinHistory ?? []),
      ]),
      grok: uniqueAbsolutePaths([
        env.grokBin,
        agentCli.grokBin,
        ...(agentCli.grokBinHistory ?? []),
      ]),
    },
    sources: {
      relayName: resolved.relayNameSource,
      relayUrl: env.relayUrl ? "env" : resolved.relay.url ? "file" : "none",
      hookPort: env.hookPort !== undefined ? "env" : "default",
      claudeBin: env.claudeBin ? "env" : agentCli.claudeBin ? "file" : "none",
      codexBin: env.codexBin ? "env" : agentCli.codexBin ? "file" : "none",
      kimiBin: env.kimiBin ? "env" : agentCli.kimiBin ? "file" : "none",
      cursorBin: env.cursorBin ? "env" : agentCli.cursorBin ? "file" : "none",
      agyBin: env.agyBin ? "env" : agentCli.agyBin ? "file" : "none",
      grokBin: env.grokBin ? "env" : agentCli.grokBin ? "file" : "none",
    },
  };

  serviceLogger.info(
    {
      profile: config.profileName,
      autoUpdate: config.autoUpdate,
      relayName: config.relayName,
      relayNameSource: config.sources.relayName,
      relayUrl: config.relayUrl ?? "(unset)",
      relayUrlSource: config.sources.relayUrl,
      hookPort: config.hookPort,
      hookPortSource: config.sources.hookPort,
      claudeBinSource: config.sources.claudeBin,
      codexBinSource: config.sources.codexBin,
      kimiBinSource: config.sources.kimiBin,
      cursorBinSource: config.sources.cursorBin,
      agyBinSource: config.sources.agyBin,
      grokBinSource: config.sources.grokBin,
    },
    "Config loaded",
  );

  return config;
}

export function buildProviderEnv(
  config: ProxyConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...withSystemHttpProxy(baseEnv),
    ...(config.claudeBin ? { CLAUDE_BIN: config.claudeBin } : {}),
    ...(config.codexBin ? { CODEX_BIN: config.codexBin } : {}),
    ...(config.kimiBin ? { KIMI_BIN: config.kimiBin } : {}),
    ...(config.cursorBin ? { CURSOR_BIN: config.cursorBin } : {}),
    ...(config.agyBin ? { AGY_BIN: config.agyBin } : {}),
    ...(config.grokBin ? { GROK_BIN: config.grokBin } : {}),
  };
}

function updateAgentCliConfig(
  config: AgentCliConfig,
  provider: ProviderId,
  path: string,
): AgentCliConfig {
  const field = agentCliField(provider);
  const historyField = agentCliHistoryField(provider);
  const history = uniqueAbsolutePaths([path, ...(config[historyField] ?? [])]).slice(0, 8);
  return {
    ...config,
    [field]: path,
    [historyField]: history,
  };
}

export function saveAgentCliPath(provider: ProviderId, path: string): void {
  const normalized = validateAgentCliPath(path);
  const fromFile = readConfigFile();
  fromFile.agentCli = updateAgentCliConfig(fromFile.agentCli ?? {}, provider, normalized);
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  // mode 0o600: config 文件含 relays[].proxyToken 等敏感字段, 不能让其他用户读到
  atomicWriteFileSync(CONFIG_PATH, `${JSON.stringify(fromFile, null, 2)}\n`, { mode: 0o600 });
}

const TEMPLATE_CLOUD_URL = "wss://dev-anywhere.example.com";

// Save the paired Relay URL and bind the current profile to it unless an explicit
// --relay name was given to configure a secondary named Relay entry.
export function saveLoginTarget(relayUrl: string, requestedName?: string): string {
  const file: ProxyConfigFile = existsSync(CONFIG_PATH)
    ? readConfigFile()
    : { defaultProfile: PROFILE_NAME, profiles: {}, relays: {} };
  const profile = file.profiles[PROFILE_NAME];
  const target = relayTarget(relayUrl);
  const existing = Object.keys(file.relays).find((name) => {
    const url = file.relays[name].url;
    if (!url) return false;
    try {
      return relayTarget(url).ws === target.ws;
    } catch {
      return false;
    }
  });
  const preferred = requestedName || profile?.relay || "cloud";
  const preferredUrl = file.relays[preferred]?.url;
  const canOverwritePreferred = !preferredUrl || preferredUrl === TEMPLATE_CLOUD_URL;
  const name =
    existing ?? (canOverwritePreferred ? preferred : "paired-" + target.relayKey.slice(0, 12));
  if (!existing) {
    if (file.relays[name]?.url && file.relays[name]?.url !== TEMPLATE_CLOUD_URL) {
      throw new Error("Relay name already in use");
    }
    file.relays = { ...file.relays, [name]: { ...file.relays[name], url: target.ws } };
  }
  const shouldSelectForProfile =
    !requestedName &&
    (!profile?.relay ||
      file.relays[profile.relay]?.url === TEMPLATE_CLOUD_URL ||
      profile.relay === name);
  if (shouldSelectForProfile || !profile?.relay) {
    file.profiles = { ...file.profiles, [PROFILE_NAME]: { ...profile, relay: name } };
  }
  atomicWriteFileSync(
    CONFIG_PATH,
    JSON.stringify(ProxyConfigFileSchema.parse(file), null, 2) + "\n",
    { ensureDir: true, mode: 0o600 },
  );
  return name;
}
