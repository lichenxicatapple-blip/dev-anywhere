import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isQwenPlusVoice,
  QWEN_TTS_DEFAULT_VOICE,
  QWEN_TTS_PLUS,
  VoiceConfigUpdateSchema,
  VoiceProviderConfigSchema,
  type VoiceConfigUpdate,
  type VoiceProviderConfig,
} from "@dev-anywhere/shared";

export interface StoredVoiceConfig {
  provider: "aliyun-bailian";
  apiKey?: string;
  region: "cn" | "intl";
  asrModel: string;
  ttsModel: string;
  ttsVoice: string;
  turnIdleSeconds: number;
}

interface VoiceConfigStoreOptions {
  dataDir?: string;
  environmentApiKey?: string;
  defaults?: Partial<Omit<StoredVoiceConfig, "provider" | "apiKey">>;
}

export interface VoiceConfigStore {
  read: () => VoiceProviderConfig;
  update: (update: VoiceConfigUpdate) => VoiceProviderConfig;
  readSecret: () => StoredVoiceConfig;
}

const DEFAULT_STORED_CONFIG: StoredVoiceConfig = {
  provider: "aliyun-bailian",
  region: "cn",
  asrModel: "qwen3-asr-flash-realtime",
  ttsModel: QWEN_TTS_PLUS,
  ttsVoice: QWEN_TTS_DEFAULT_VOICE,
  turnIdleSeconds: 3,
};

function redacted(config: StoredVoiceConfig, environmentApiKey?: string): VoiceProviderConfig {
  return VoiceProviderConfigSchema.parse({
    provider: config.provider,
    configured: Boolean(config.apiKey || environmentApiKey),
    ...(!config.apiKey && environmentApiKey ? { apiKeyFromEnv: true } : {}),
    region: config.region,
    asrModel: config.asrModel,
    ttsModel: config.ttsModel,
    ttsVoice: config.ttsVoice,
    turnIdleSeconds: config.turnIdleSeconds,
  });
}

// Voice IDs are model-specific. Migrate at read time and persist on the next save.
function storedVoice(config: Partial<StoredVoiceConfig>, fallback: string): string {
  if (config.ttsModel && config.ttsModel !== QWEN_TTS_PLUS) return QWEN_TTS_DEFAULT_VOICE;
  if (typeof config.ttsVoice !== "string") return fallback;
  return isQwenPlusVoice(config.ttsVoice) ? config.ttsVoice : QWEN_TTS_DEFAULT_VOICE;
}

function parseStoredConfig(raw: unknown, fallback: StoredVoiceConfig): StoredVoiceConfig {
  if (!raw || typeof raw !== "object") return fallback;
  const candidate = raw as Partial<StoredVoiceConfig>;
  return {
    ...fallback,
    provider: "aliyun-bailian",
    ...(typeof candidate.apiKey === "string" && candidate.apiKey.length > 0
      ? { apiKey: candidate.apiKey }
      : { apiKey: undefined }),
    ...(candidate.region === "cn" || candidate.region === "intl"
      ? { region: candidate.region }
      : {}),
    ...(typeof candidate.asrModel === "string" && candidate.asrModel.length > 0
      ? { asrModel: candidate.asrModel }
      : {}),
    ttsModel: QWEN_TTS_PLUS,
    ttsVoice: storedVoice(candidate, fallback.ttsVoice),
    ...(typeof candidate.turnIdleSeconds === "number" &&
    Number.isSafeInteger(candidate.turnIdleSeconds) &&
    candidate.turnIdleSeconds > 0
      ? { turnIdleSeconds: candidate.turnIdleSeconds }
      : {}),
  };
}

export function createVoiceConfigStore(options: VoiceConfigStoreOptions = {}): VoiceConfigStore {
  const fallback = parseStoredConfig(options.defaults, DEFAULT_STORED_CONFIG);
  const filePath = options.dataDir ? join(options.dataDir, "voice-config.json") : null;
  let memoryConfig: StoredVoiceConfig = fallback;

  function load(): StoredVoiceConfig {
    if (!filePath) return memoryConfig;
    if (!existsSync(filePath)) return fallback;
    try {
      return parseStoredConfig(JSON.parse(readFileSync(filePath, "utf8")), fallback);
    } catch {
      return fallback;
    }
  }

  function save(config: StoredVoiceConfig): void {
    if (!filePath) {
      memoryConfig = config;
      return;
    }
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  }

  return {
    read() {
      return redacted(load(), options.environmentApiKey);
    },
    update(update) {
      const parsed = VoiceConfigUpdateSchema.parse(update);
      const current = load();
      const next: StoredVoiceConfig = {
        ...current,
        provider: "aliyun-bailian",
        ...(parsed.clearApiKey ? { apiKey: undefined } : {}),
        ...(parsed.apiKey ? { apiKey: parsed.apiKey } : {}),
        ...(parsed.region ? { region: parsed.region } : {}),
        ...(parsed.asrModel ? { asrModel: parsed.asrModel } : {}),
        ...(parsed.ttsModel ? { ttsModel: parsed.ttsModel } : {}),
        ...(parsed.ttsVoice ? { ttsVoice: parsed.ttsVoice } : {}),
        ...(parsed.turnIdleSeconds ? { turnIdleSeconds: parsed.turnIdleSeconds } : {}),
      };
      if (next.ttsModel !== QWEN_TTS_PLUS || !isQwenPlusVoice(next.ttsVoice)) {
        throw new Error("当前音色不可用，请刷新后重新选择");
      }
      save(next);
      return redacted(next, options.environmentApiKey);
    },
    readSecret() {
      const config = load();
      return config.apiKey || !options.environmentApiKey
        ? config
        : { ...config, apiKey: options.environmentApiKey };
    },
  };
}
