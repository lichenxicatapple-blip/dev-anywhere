import { z } from "zod";

export const voiceProviderValues = ["volcengine-doubao"] as const;
export const voiceOptionSourceValues = ["official", "custom"] as const;
export const voiceOptionGenderValues = ["male", "female", "unknown"] as const;

export const DOUBAO_DEFAULT_RESOURCE_ID = "volc.seedasr.sauc.duration";
export const DOUBAO_DEFAULT_SPEAKER = "zh_female_vv_uranus_bigtts";
export const DOUBAO_DEFAULT_BOT_NAME = "小助";
export const DOUBAO_DEFAULT_IDLE_TIMEOUT_MINUTES = 5;
export const voiceIdleTimeoutValues = [5, 10, 15, 30, 0] as const;
export const VoiceIdleTimeoutMinutesSchema = z.literal(voiceIdleTimeoutValues);
export type VoiceIdleTimeoutMinutes = z.infer<typeof VoiceIdleTimeoutMinutesSchema>;

export const voiceSpeechStyleValues = ["natural", "gentle", "playful", "serious"] as const;
export type VoiceSpeechStyle = (typeof voiceSpeechStyleValues)[number];
export const DOUBAO_DEFAULT_SPEECH_STYLE: VoiceSpeechStyle = "natural";
export const voiceSpeakerGenderValues = ["female", "male"] as const;
export type VoiceSpeakerGender = (typeof voiceSpeakerGenderValues)[number];

type SpeechStyleOption = { value: VoiceSpeechStyle; label: string };
const naturalStyle: SpeechStyleOption = {
  value: "natural",
  label: "自然原声",
};
const stylesByGender: Record<VoiceSpeakerGender, readonly SpeechStyleOption[]> = {
  female: [
    naturalStyle,
    { value: "gentle", label: "温柔甜美" },
    { value: "playful", label: "俏皮撒娇" },
    { value: "serious", label: "知性严肃" },
  ],
  male: [
    naturalStyle,
    { value: "gentle", label: "温和儒雅" },
    { value: "playful", label: "幽默讨喜" },
    { value: "serious", label: "冷峻威严" },
  ],
};

export function getDoubaoSpeechStyles(gender: VoiceSpeakerGender) {
  return stylesByGender[gender];
}

export const DOUBAO_SPEECH_STYLES = getDoubaoSpeechStyles("female");

export const VoiceProviderConfigSchema = z.object({
  provider: z.enum(voiceProviderValues),
  configured: z.boolean(),
  credentialsFromEnv: z.boolean().optional(),
  appId: z.string(),
  hasAccessToken: z.boolean(),
  openApiAccessKeyId: z.string().default(""),
  hasOpenApiSecretKey: z.boolean().default(false),
  openApiFromEnv: z.boolean().optional(),
  openApiSecretKey: z.never().optional(),
  clearOpenApiCredentials: z.never().optional(),
  speaker: z.string().min(1),
  speakerGender: z.enum(voiceSpeakerGenderValues).default("female"),
  speechStyle: z.enum(voiceSpeechStyleValues).default(DOUBAO_DEFAULT_SPEECH_STYLE),
  idleTimeoutMinutes: VoiceIdleTimeoutMinutesSchema.default(DOUBAO_DEFAULT_IDLE_TIMEOUT_MINUTES),
  botName: z.string().min(1),
  resourceId: z.string().min(1),
  accessToken: z.never().optional(),
  clearCredentials: z.never().optional(),
});
export type VoiceProviderConfig = z.infer<typeof VoiceProviderConfigSchema>;

export const VoiceConfigUpdateSchema = z
  .object({
    provider: z.enum(voiceProviderValues).optional(),
    appId: z.string().trim().optional(),
    accessToken: z.string().trim().min(1).optional(),
    clearCredentials: z.boolean().optional(),
    openApiAccessKeyId: z.string().trim().optional(),
    openApiSecretKey: z.string().trim().min(1).optional(),
    clearOpenApiCredentials: z.boolean().optional(),
    speakerGender: z.enum(voiceSpeakerGenderValues).optional(),
    speechStyle: z.enum(voiceSpeechStyleValues).optional(),
    idleTimeoutMinutes: VoiceIdleTimeoutMinutesSchema.optional(),
    speaker: z.string().trim().min(1).max(128).optional(),
    botName: z.string().trim().min(1).max(24).optional(),
    resourceId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type VoiceConfigUpdate = z.infer<typeof VoiceConfigUpdateSchema>;

export const VoiceOptionSchema = z.object({
  value: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1).optional(),
  gender: z.enum(voiceOptionGenderValues).optional(),
  source: z.enum(voiceOptionSourceValues),
});
export type VoiceOption = z.infer<typeof VoiceOptionSchema>;

export const DOUBAO_OFFICIAL_VOICES: VoiceOption[] = [
  {
    value: DOUBAO_DEFAULT_SPEAKER,
    label: "VV",
    description: "灵动女声",
    gender: "female",
    source: "official",
  },
  {
    value: "zh_female_xiaohe_uranus_bigtts",
    label: "小荷",
    description: "温柔女声",
    gender: "female",
    source: "official",
  },
  {
    value: "zh_male_m191_uranus_bigtts",
    label: "云舟",
    description: "沉稳男声",
    gender: "male",
    source: "official",
  },
  {
    value: "zh_male_taocheng_uranus_bigtts",
    label: "小天",
    description: "清爽男声",
    gender: "male",
    source: "official",
  },
];

export function resolveDoubaoSpeakerGender(
  speaker: string,
  fallback: VoiceSpeakerGender = "female",
): VoiceSpeakerGender {
  const gender = DOUBAO_OFFICIAL_VOICES.find((v) => v.value === speaker)?.gender;
  return gender === "male" || gender === "female" ? gender : fallback;
}

export function isDoubaoOfficialVoice(speaker: string): boolean {
  return DOUBAO_OFFICIAL_VOICES.some((voice) => voice.value === speaker);
}

export function isValidDoubaoSpeaker(speaker: string): boolean {
  return isDoubaoOfficialVoice(speaker) || /^[A-Za-z0-9._:-]{1,128}$/.test(speaker);
}

export const VoiceCapabilitiesSchema = z.object({
  voices: z.array(VoiceOptionSchema),
  supportsCustomSpeaker: z.boolean().default(true),
  fetchedAt: z.number().optional(),
  customVoicesUnavailable: z.boolean().optional(),
});
export type VoiceCapabilities = z.infer<typeof VoiceCapabilitiesSchema>;

export function createBundledDoubaoVoiceCapabilities(fetchedAt?: number): VoiceCapabilities {
  return {
    voices: DOUBAO_OFFICIAL_VOICES.map((voice) => ({ ...voice })),
    supportsCustomSpeaker: true,
    ...(fetchedAt === undefined ? {} : { fetchedAt }),
  };
}
