import { describe, expect, it } from "vitest";
import {
  VoiceConfigUpdateSchema,
  VoiceCapabilitiesSchema,
  VoiceProviderConfigSchema,
  createBundledBailianVoiceCapabilities,
  voiceProviderValues,
  voiceRegionValues,
} from "../voice.js";

describe("VoiceProviderConfigSchema", () => {
  it("accepts a redacted Bailian voice config response", () => {
    expect(
      VoiceProviderConfigSchema.parse({
        provider: "aliyun-bailian",
        configured: true,
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlingxin_v3.1",
        turnIdleSeconds: 5,
      }),
    ).toEqual({
      provider: "aliyun-bailian",
      configured: true,
      region: "cn",
      asrModel: "qwen3-asr-flash-realtime",
      ttsModel: "qwen-audio-3.1-tts-plus",
      ttsVoice: "longanlingxin_v3.1",
      turnIdleSeconds: 5,
    });
  });

  it("defaults the voice turn idle timeout for older config responses", () => {
    expect(
      VoiceProviderConfigSchema.parse({
        provider: "aliyun-bailian",
        configured: true,
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlingxin_v3.1",
      }).turnIdleSeconds,
    ).toBe(3);
  });

  it.each([
    ["apiKey", "sk-secret"],
    ["clearApiKey", true],
  ])("rejects write-only %s in config responses", (field, value) => {
    expect(() =>
      VoiceProviderConfigSchema.parse({
        provider: "aliyun-bailian",
        configured: true,
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlingxin_v3.1",
        [field]: value,
      }),
    ).toThrow();
  });

  it("strips descriptive config extensions without hiding invalid known fields", () => {
    const config = {
      provider: "aliyun-bailian",
      configured: true,
      region: "cn",
      asrModel: "qwen3-asr-flash-realtime",
      ttsModel: "qwen-audio-3.1-tts-plus",
      ttsVoice: "longanlingxin_v3.1",
      turnIdleSeconds: 3,
    };
    expect(VoiceProviderConfigSchema.parse({ ...config, displayName: "Voice" })).toEqual(config);
    expect(
      VoiceProviderConfigSchema.safeParse({ ...config, configured: "yes", displayName: "Voice" })
        .success,
    ).toBe(false);
  });
});

describe("VoiceCapabilitiesSchema", () => {
  it("strips descriptions at both capability and option levels", () => {
    const option = { value: "model-1", label: "Model", source: "official" };
    expect(
      VoiceCapabilitiesSchema.parse({
        asrModels: [{ ...option, languages: ["en"] }],
        ttsModels: [{ ...option, languages: ["en"] }],
        ttsVoices: [{ ...option, languages: ["en"] }],
        displayName: "Speech",
      }),
    ).toEqual({ asrModels: [option], ttsModels: [option], ttsVoices: [option] });
  });
});

describe("VoiceConfigUpdateSchema", () => {
  it("accepts write-only API key updates", () => {
    expect(
      VoiceConfigUpdateSchema.parse({
        provider: "aliyun-bailian",
        apiKey: "sk-secret",
        region: "intl",
        asrModel: "qwen3-asr-flash-realtime",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlingxin_v3.1",
        turnIdleSeconds: 5,
      }),
    ).toMatchObject({
      provider: "aliyun-bailian",
      apiKey: "sk-secret",
      region: "intl",
      turnIdleSeconds: 5,
    });
  });

  it("rejects empty optional update strings", () => {
    expect(() => VoiceConfigUpdateSchema.parse({ apiKey: "" })).toThrow();
    expect(() => VoiceConfigUpdateSchema.parse({ asrModel: "" })).toThrow();
    expect(() => VoiceConfigUpdateSchema.parse({ ttsVoice: "" })).toThrow();
  });

  it("rejects invalid voice turn idle timeout updates", () => {
    expect(() => VoiceConfigUpdateSchema.parse({ turnIdleSeconds: 0 })).toThrow();
    expect(() => VoiceConfigUpdateSchema.parse({ turnIdleSeconds: 1.5 })).toThrow();
    expect(() => VoiceConfigUpdateSchema.parse({ turnIdleSeconds: "3" })).toThrow();
  });
});

describe("voice constants", () => {
  it("exports provider and region values for UI controls", () => {
    expect(voiceProviderValues).toEqual(["aliyun-bailian"]);
    expect(voiceRegionValues).toEqual(["cn", "intl"]);
  });

  it("exports bundled Bailian voice capabilities for offline UI fallback", () => {
    const capabilities = createBundledBailianVoiceCapabilities(1760000000000);

    expect(capabilities.fetchedAt).toBe(1760000000000);
    expect(capabilities.asrModels).toContainEqual({
      value: "qwen3-asr-flash-realtime",
      label: "Qwen3 ASR Flash Realtime",
      source: "official",
    });
    expect(capabilities.ttsModels).toContainEqual({
      value: "qwen-audio-3.1-tts-plus",
      label: "Qwen Audio 3.1 TTS Plus",
      source: "official",
    });
    expect(capabilities.ttsVoices).toContainEqual({
      value: "longanlingxin_v3.1",
      label: "龙安灵心 · 女",
      gender: "female",
      model: "qwen-audio-3.1-tts-plus",
      source: "official",
    });
  });
});
