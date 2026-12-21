import { describe, expect, it } from "vitest";
import { voiceTtsToneValues } from "../voice-stream.js";
import {
  DOUBAO_DEFAULT_BOT_NAME,
  DOUBAO_DEFAULT_RESOURCE_ID,
  DOUBAO_DEFAULT_SPEAKER,
  DOUBAO_OFFICIAL_VOICES,
  DOUBAO_SPEECH_STYLES,
  voiceSpeechStyleValues,
  voiceIdleTimeoutValues,
  resolveDoubaoSpeakerGender,
  getDoubaoSpeechStyles,
  VoiceConfigUpdateSchema,
  VoiceCapabilitiesSchema,
  VoiceProviderConfigSchema,
  createBundledDoubaoVoiceCapabilities,
  isDoubaoOfficialVoice,
  isValidDoubaoSpeaker,
  voiceProviderValues,
} from "../voice.js";

describe("Doubao configuration", () => {
  const config = {
    provider: "volcengine-doubao",
    configured: false,
    appId: "",
    hasAccessToken: false,
    speaker: DOUBAO_DEFAULT_SPEAKER,
    botName: DOUBAO_DEFAULT_BOT_NAME,
    resourceId: DOUBAO_DEFAULT_RESOURCE_ID,
  };

  it("defaults old configs to five minutes without overwriting omitted updates", () => {
    expect(voiceIdleTimeoutValues).toEqual([5, 10, 15, 30, 0]);
    expect(VoiceConfigUpdateSchema.parse({})).toEqual({});
    for (const idleTimeoutMinutes of voiceIdleTimeoutValues) {
      expect(VoiceConfigUpdateSchema.parse({ idleTimeoutMinutes })).toEqual({ idleTimeoutMinutes });
      expect(
        VoiceProviderConfigSchema.parse({ ...config, idleTimeoutMinutes }).idleTimeoutMinutes,
      ).toBe(idleTimeoutMinutes);
    }
    for (const idleTimeoutMinutes of [null, -1, 1, 5.5, 60, "5", false]) {
      expect(VoiceConfigUpdateSchema.safeParse({ idleTimeoutMinutes }).success).toBe(false);
      expect(VoiceProviderConfigSchema.safeParse({ ...config, idleTimeoutMinutes }).success).toBe(
        false,
      );
    }
  });

  it("supports all four fixed speech styles and rejects unknown styles", () => {
    expect(voiceSpeechStyleValues).toEqual(voiceTtsToneValues);
    expect(VoiceConfigUpdateSchema.safeParse({ speechStyle: "auto" }).success).toBe(false);
    expect(DOUBAO_SPEECH_STYLES.map(({ value }) => value)).toEqual(voiceSpeechStyleValues);
    for (const speechStyle of voiceSpeechStyleValues) {
      expect(VoiceConfigUpdateSchema.parse({ speechStyle })).toEqual({ speechStyle });
      expect(VoiceProviderConfigSchema.parse({ ...config, speechStyle }).speechStyle).toBe(
        speechStyle,
      );
    }
    expect(VoiceConfigUpdateSchema.safeParse({ speechStyle: "unknown" }).success).toBe(false);
  });

  it.each([
    ["female", ["自然原声", "温柔甜美", "俏皮撒娇", "知性严肃"]],
    ["male", ["自然原声", "温和儒雅", "幽默讨喜", "冷峻威严"]],
  ] as const)("exposes only the label and value for %s speech styles", (gender, labels) => {
    expect(getDoubaoSpeechStyles(gender)).toStrictEqual(
      voiceSpeechStyleValues.map((value, index) => ({ value, label: labels[index] })),
    );
  });

  it("uses official speaker gender before the clone preference", () => {
    expect(resolveDoubaoSpeakerGender(DOUBAO_DEFAULT_SPEAKER, "male")).toBe("female");
    expect(resolveDoubaoSpeakerGender("zh_male_m191_uranus_bigtts")).toBe("male");
    expect(resolveDoubaoSpeakerGender("S_test")).toBe("female");
    expect(resolveDoubaoSpeakerGender("ICL_demo", "male")).toBe("male");
    expect(getDoubaoSpeechStyles("male").map((item) => item.value)).toEqual(voiceSpeechStyleValues);
    expect(VoiceConfigUpdateSchema.safeParse({ speakerGender: "unknown" }).success).toBe(false);
  });

  it("lists only TTS 2.0 official speakers", () => {
    expect(DOUBAO_OFFICIAL_VOICES.map((v) => v.value)).toEqual([
      "zh_female_vv_uranus_bigtts",
      "zh_female_xiaohe_uranus_bigtts",
      "zh_male_m191_uranus_bigtts",
      "zh_male_taocheng_uranus_bigtts",
    ]);
  });

  it("accepts only public config fields and the realtime provider", () => {
    expect(voiceProviderValues).toEqual(["volcengine-doubao"]);
    expect(VoiceProviderConfigSchema.parse({ ...config, extra: true })).toEqual({
      ...config,
      idleTimeoutMinutes: 5,
      speechStyle: "natural",
      speakerGender: "female",
      openApiAccessKeyId: "",
      hasOpenApiSecretKey: false,
    });
    for (const fields of [
      { provider: "aliyun-bailian" },
      { accessToken: "test-only" },
      { clearCredentials: false },
      { openApiSecretKey: "test-only" },
      { clearOpenApiCredentials: true },
      { speaker: "" },
      { botName: "" },
      { resourceId: "" },
    ]) {
      expect(VoiceProviderConfigSchema.safeParse({ ...config, ...fields }).success).toBe(false);
    }
  });

  it("trims update fields and rejects unknown or invalid settings", () => {
    expect(
      VoiceConfigUpdateSchema.parse({
        appId: " ",
        accessToken: " test-only ",
        openApiAccessKeyId: " preview ",
        openApiSecretKey: " test-signing ",
        speaker: " S_demo ",
        botName: " 助手 ",
        resourceId: " test ",
      }),
    ).toEqual({
      appId: "",
      accessToken: "test-only",
      openApiAccessKeyId: "preview",
      openApiSecretKey: "test-signing",
      speaker: "S_demo",
      botName: "助手",
      resourceId: "test",
    });
    for (const update of [
      { accessToken: " " },
      { botName: " " },
      { speaker: "" },
      { resourceId: " " },
      { botName: "a".repeat(25) },
      { speaker: "a".repeat(129) },
      { resourceId: "a".repeat(129) },
      { apiKey: "obsolete" },
      { turnIdleSeconds: 3 },
      { clearCredentials: 1 },
      { openApiSecretKey: " " },
      { clearOpenApiCredentials: 1 },
    ]) {
      expect(VoiceConfigUpdateSchema.safeParse(update).success).toBe(false);
    }
  });

  it("provides independent, offline voice options and custom speaker support", () => {
    const first = createBundledDoubaoVoiceCapabilities(0);
    expect(first.fetchedAt).toBe(0);
    expect(first.voices).toHaveLength(4);
    expect(first.voices[0].value).toBe(DOUBAO_DEFAULT_SPEAKER);
    expect(first.voices.every(({ value }) => isDoubaoOfficialVoice(value))).toBe(true);
    first.voices[0].label = "changed";
    const next = createBundledDoubaoVoiceCapabilities();
    expect(next.voices[0].label).toBe("VV");
    expect(next.voices[0].description).toBe("灵动女声");
    expect(next).toEqual(VoiceCapabilitiesSchema.parse({ voices: DOUBAO_OFFICIAL_VOICES }));
    expect(next.supportsCustomSpeaker).toBe(true);
  });

  it("distinguishes official speakers from valid custom IDs", () => {
    for (const speaker of ["S_demo", "ICL_zh_demo", "A.b-c:1", "x".repeat(128)]) {
      expect(isValidDoubaoSpeaker(speaker)).toBe(true);
      expect(isDoubaoOfficialVoice(speaker)).toBe(false);
    }
    for (const speaker of ["", "x".repeat(129), "中文", "bad/id", " white space ", "bad\n"]) {
      expect(isValidDoubaoSpeaker(speaker)).toBe(false);
    }
  });
});
