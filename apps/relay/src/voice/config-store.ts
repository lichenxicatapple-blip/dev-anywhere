import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DOUBAO_DEFAULT_BOT_NAME,
  DOUBAO_DEFAULT_IDLE_TIMEOUT_MINUTES,
  DOUBAO_DEFAULT_RESOURCE_ID,
  DOUBAO_DEFAULT_SPEAKER,
  DOUBAO_DEFAULT_SPEECH_STYLE,
  type VoiceSpeechStyle,
  type VoiceIdleTimeoutMinutes,
  type VoiceSpeakerGender,
  isValidDoubaoSpeaker,
  VoiceConfigUpdateSchema,
  type VoiceConfigUpdate,
  type VoiceProviderConfig,
} from "@dev-anywhere/shared";
import { VoiceError } from "./voice-error.js";

export interface StoredVoiceConfig {
  provider: "volcengine-doubao";
  appId: string;
  accessToken?: string;
  openApiAccessKeyId?: string;
  openApiSecretKey?: string;
  speaker: string;
  speakerGender: VoiceSpeakerGender;
  speechStyle: VoiceSpeechStyle;
  idleTimeoutMinutes: VoiceIdleTimeoutMinutes;
  botName: string;
  resourceId: string;
}

export type VoiceDefaults = Partial<
  Pick<
    StoredVoiceConfig,
    "speaker" | "speakerGender" | "speechStyle" | "idleTimeoutMinutes" | "botName" | "resourceId"
  >
>;

interface VoiceConfigStoreOptions {
  dataDir?: string;
  environmentAppId?: string;
  environmentAccessToken?: string;
  environmentOpenApiAccessKeyId?: string;
  environmentOpenApiSecretKey?: string;
  defaults?: VoiceDefaults;
}

export interface VoiceConfigStore {
  read: () => VoiceProviderConfig;
  update: (update: VoiceConfigUpdate) => VoiceProviderConfig;
  readSecret: (preview?: VoiceConfigUpdate) => StoredVoiceConfig;
}

const DEFAULT_CONFIG: StoredVoiceConfig = {
  provider: "volcengine-doubao",
  appId: "",
  speaker: DOUBAO_DEFAULT_SPEAKER,
  speakerGender: "female",
  speechStyle: DOUBAO_DEFAULT_SPEECH_STYLE,
  idleTimeoutMinutes: DOUBAO_DEFAULT_IDLE_TIMEOUT_MINUTES,
  botName: DOUBAO_DEFAULT_BOT_NAME,
  resourceId: DOUBAO_DEFAULT_RESOURCE_ID,
};

const oldSpeakers = new Map([
  ["zh_female_vv_jupiter_bigtts", DOUBAO_DEFAULT_SPEAKER],
  ["zh_female_xiaohe_jupiter_bigtts", "zh_female_xiaohe_uranus_bigtts"],
  ["zh_male_yunzhou_jupiter_bigtts", "zh_male_m191_uranus_bigtts"],
  ["zh_male_xiaotian_jupiter_bigtts", "zh_male_taocheng_uranus_bigtts"],
]);

function applyUpdate(current: StoredVoiceConfig, update: VoiceConfigUpdate): StoredVoiceConfig {
  const parsed = VoiceConfigUpdateSchema.parse(update);
  if (parsed.speaker && !isValidDoubaoSpeaker(parsed.speaker)) {
    throw new VoiceError("upstream_error", "音色 ID 格式无效");
  }
  const speaker = parsed.speaker ?? current.speaker;
  return {
    provider: current.provider,
    appId: parsed.clearCredentials ? "" : (parsed.appId ?? current.appId),
    accessToken: parsed.clearCredentials ? undefined : (parsed.accessToken ?? current.accessToken),
    openApiAccessKeyId: parsed.clearOpenApiCredentials
      ? undefined
      : (parsed.openApiAccessKeyId ?? current.openApiAccessKeyId),
    openApiSecretKey: parsed.clearOpenApiCredentials
      ? undefined
      : (parsed.openApiSecretKey ?? current.openApiSecretKey),
    speaker: oldSpeakers.get(speaker) ?? speaker,
    speakerGender: parsed.speakerGender ?? current.speakerGender,
    speechStyle: parsed.speechStyle ?? current.speechStyle,
    idleTimeoutMinutes: parsed.idleTimeoutMinutes ?? current.idleTimeoutMinutes,
    botName: parsed.botName ?? current.botName,
    resourceId:
      parsed.resourceId === "volc.speech.dialog"
        ? current.resourceId
        : (parsed.resourceId ?? current.resourceId),
  };
}

export function createVoiceConfigStore(options: VoiceConfigStoreOptions = {}): VoiceConfigStore {
  const defaults = applyUpdate(DEFAULT_CONFIG, options.defaults ?? {});
  const envAppId = options.environmentAppId?.trim();
  const envToken = options.environmentAccessToken?.trim();
  const envAk = options.environmentOpenApiAccessKeyId?.trim();
  const envSk = options.environmentOpenApiSecretKey?.trim();
  const file = options.dataDir ? join(options.dataDir, "voice-config.json") : undefined;
  let inMemory = defaults;

  function load(): StoredVoiceConfig {
    if (!file) return inMemory;
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      if (data?.provider !== defaults.provider) return defaults;
      // Normalize the retired style before strict validation so existing credentials survive.
      if (data.speechStyle === "auto") data.speechStyle = DOUBAO_DEFAULT_SPEECH_STYLE;
      return applyUpdate(defaults, data);
    } catch {
      // Missing, legacy or incomplete files must not prevent the Relay from starting.
      return defaults;
    }
  }

  function save(config: StoredVoiceConfig): void {
    if (!file) {
      inMemory = config;
      return;
    }
    mkdirSync(dirname(file), { recursive: true });
    // Atomic replacement also fixes permissions on pre-existing files.
    const temp = file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  // Apply server credentials only after merging saved or preview settings. Never save this result.
  function effective(config: StoredVoiceConfig): StoredVoiceConfig {
    return {
      ...config,
      appId: config.appId || envAppId || "",
      accessToken: config.accessToken || envToken,
      openApiAccessKeyId: config.openApiAccessKeyId || envAk,
      openApiSecretKey: config.openApiSecretKey || envSk,
    };
  }

  function redacted(saved: StoredVoiceConfig): VoiceProviderConfig {
    const { accessToken, openApiSecretKey, ...visible } = effective(saved);
    const openApiFromEnv =
      (!saved.openApiAccessKeyId && envAk) || (!saved.openApiSecretKey && envSk);
    const fromEnv = (!saved.appId && envAppId) || (!saved.accessToken && envToken);
    return {
      ...visible,
      configured: Boolean(visible.appId && accessToken),
      hasAccessToken: Boolean(accessToken),
      openApiAccessKeyId: visible.openApiAccessKeyId ?? "",
      hasOpenApiSecretKey: Boolean(openApiSecretKey),
      ...(openApiFromEnv ? { openApiFromEnv: true } : {}),
      ...(fromEnv ? { credentialsFromEnv: true } : {}),
    };
  }

  return {
    read: () => redacted(load()),
    update(update) {
      const next = applyUpdate(load(), update);
      save(next);
      return redacted(next);
    },
    readSecret(preview) {
      const config = load();
      return effective(preview ? applyUpdate(config, preview) : config);
    },
  };
}
