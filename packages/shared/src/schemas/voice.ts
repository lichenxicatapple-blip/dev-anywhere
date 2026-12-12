import { z } from "zod";

export const voiceProviderValues = ["aliyun-bailian"] as const;
export const voiceRegionValues = ["cn", "intl"] as const;
export const voiceOptionSourceValues = ["official", "custom"] as const;
export const voiceOptionGenderValues = ["male", "female", "unknown"] as const;

export const VoiceProviderConfigSchema = z.object({
  provider: z.enum(voiceProviderValues),
  configured: z.boolean(),
  apiKeyFromEnv: z.boolean().optional(),
  region: z.enum(voiceRegionValues),
  asrModel: z.string().min(1),
  ttsModel: z.string().min(1),
  ttsVoice: z.string().min(1),
  turnIdleSeconds: z.number().int().positive().safe().default(3),
  // 密钥及其写入操作不属于可公开的配置描述。
  apiKey: z.never().optional(),
  clearApiKey: z.never().optional(),
});
export type VoiceProviderConfig = z.infer<typeof VoiceProviderConfigSchema>;

export const VoiceConfigUpdateSchema = z
  .object({
    provider: z.enum(voiceProviderValues).optional(),
    apiKey: z.string().min(1).optional(),
    clearApiKey: z.boolean().optional(),
    region: z.enum(voiceRegionValues).optional(),
    asrModel: z.string().min(1).optional(),
    ttsModel: z.string().min(1).optional(),
    ttsVoice: z.string().min(1).optional(),
    turnIdleSeconds: z.number().int().positive().safe().optional(),
  })
  .strict();
export type VoiceConfigUpdate = z.infer<typeof VoiceConfigUpdateSchema>;

export const VoiceOptionSchema = z.object({
  value: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1).optional(),
  gender: z.enum(voiceOptionGenderValues).optional(),
  age: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  source: z.enum(voiceOptionSourceValues),
});
export type VoiceOption = z.infer<typeof VoiceOptionSchema>;

export const VoiceCapabilitiesSchema = z.object({
  asrModels: z.array(VoiceOptionSchema),
  ttsModels: z.array(VoiceOptionSchema),
  ttsVoices: z.array(VoiceOptionSchema),
  customVoicesUnavailable: z.boolean().optional(),
  fetchedAt: z.number().optional(),
});
export type VoiceCapabilities = z.infer<typeof VoiceCapabilitiesSchema>;

// Official snapshot from Alibaba Cloud Bailian docs, captured 2026-05-18.
// Alibaba does not currently expose a clean API-key-scoped catalog endpoint for these system models.
const BUNDLED_BAILIAN_ASR_MODELS: VoiceOption[] = [
  {
    value: "qwen3-asr-flash-realtime",
    label: "Qwen3 ASR Flash Realtime",
    source: "official",
  },
  {
    value: "qwen3-asr-flash-realtime-2026-02-10",
    label: "Qwen3 ASR Flash Realtime · 2026-02-10",
    source: "official",
  },
  {
    value: "qwen3-asr-flash-realtime-2025-10-27",
    label: "Qwen3 ASR Flash Realtime · 2025-10-27",
    source: "official",
  },
];

export const QWEN_TTS_PLUS = "qwen-audio-3.1-tts-plus";
export const QWEN_TTS_DEFAULT_VOICE = "longanlingxin_v3.1";

// https://help.aliyun.com/zh/model-studio/qwen-audio-tts-voice-list
const QWEN_PLUS_VOICES: VoiceOption[] = (
  [
    { value: QWEN_TTS_DEFAULT_VOICE, label: "龙安灵心 · 女", gender: "female" },
    { value: "xunanchuan_v3.1", label: "许南川 · 男", gender: "male" },
    { value: "longanhuan_v3.1", label: "龙安欢 · 女", gender: "female" },
    { value: "longanfengyue_v3.1", label: "龙安风悦 · 女", gender: "female" },
  ] as const
).map((voice) => ({ ...voice, model: QWEN_TTS_PLUS, source: "official" }));

export function isQwenPlusCustomVoice(voice: string): boolean {
  const prefix = QWEN_TTS_PLUS + "-";
  return (
    voice.startsWith(prefix) && /^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)+$/.test(voice.slice(prefix.length))
  );
}

export function isQwenPlusVoice(voice: string): boolean {
  return QWEN_PLUS_VOICES.some((option) => option.value === voice) || isQwenPlusCustomVoice(voice);
}

function cloneVoiceOption(option: VoiceOption): VoiceOption {
  return { ...option };
}

export function createBundledBailianVoiceCapabilities(fetchedAt?: number): VoiceCapabilities {
  return {
    asrModels: BUNDLED_BAILIAN_ASR_MODELS.map(cloneVoiceOption),
    ttsModels: [{ value: QWEN_TTS_PLUS, label: "Qwen Audio 3.1 TTS Plus", source: "official" }],
    ttsVoices: QWEN_PLUS_VOICES.map(cloneVoiceOption),
    ...(typeof fetchedAt === "number" ? { fetchedAt } : {}),
  };
}

export const VoiceSummaryReasonSchema = z.enum([
  "code",
  "table",
  "diff",
  "log",
  "stack_trace",
  "long_list",
  "long_text",
  "mixed",
  "approval",
]);
export type VoiceSummaryReason = z.infer<typeof VoiceSummaryReasonSchema>;
