import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createVoiceConfigStore } from "./config-store.js";
import { createBailianVoiceCapabilitiesProvider } from "./capabilities.js";

describe("Bailian voice capabilities provider", () => {
  it("returns bundled official ASR, TTS, and voice options when no API key is configured", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      throw new Error(`unexpected URL ${url}`);
    });
    const provider = createBailianVoiceCapabilitiesProvider({
      fetchImpl,
      now: () => 1760000000000,
    });

    const capabilities = await provider.read({
      provider: "aliyun-bailian",
      region: "cn",
      asrModel: "ignored-asr",
      ttsModel: "ignored-tts",
      ttsVoice: "ignored-voice",
      turnIdleSeconds: 3,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(capabilities.asrModels).toContainEqual({
      value: "qwen3-asr-flash-realtime",
      label: "Qwen3 ASR Flash Realtime",
      source: "official",
    });
    expect(capabilities.ttsModels).toEqual([
      {
        value: "qwen-audio-3.1-tts-plus",
        label: "Qwen Audio 3.1 TTS Plus",
        source: "official",
      },
    ]);
    expect(capabilities.ttsVoices.map(({ value }) => value)).toEqual([
      "longanlingxin_v3.1",
      "xunanchuan_v3.1",
      "longanhuan_v3.1",
      "longanfengyue_v3.1",
    ]);
    expect(capabilities.fetchedAt).toBe(1760000000000);
  });

  it("shows private aliases only in Beijing and matches them by full ID after refresh", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "dev-anywhere-alias-"));
    try {
      const id = "qwen-audio-3.1-tts-plus-sample-123456";
      writeFileSync(join(dataDir, "voice-aliases.json"), JSON.stringify({ "demo-v1": id }));
      const config = createVoiceConfigStore().readSecret();
      const fetchImpl = vi.fn(async () =>
        Response.json({
          output: {
            voice_list: [
              { voice_id: id, status: "OK", target_model: config.ttsModel },
              { voice_id: id, status: "OK" },
              { voice_id: id + "b", status: "OK" },
              { voice_id: id + "c", status: "DEPLOYING" },
              { voice_id: id + "d", status: "OK", target_model: "qwen-audio-3.1-tts-flash" },
              { voice_id: "qwen-audio-3.1-tts-flash-other-123456", status: "OK" },
              { voice_id: "unknown", status: "OK" },
            ],
          },
        }),
      );
      const provider = createBailianVoiceCapabilitiesProvider({ dataDir, fetchImpl });
      const local = await provider.read(config);
      expect(
        local.ttsVoices.filter((v) => v.model === config.ttsModel && v.source === "official"),
      ).toHaveLength(4);
      expect(local.ttsVoices).toContainEqual({
        model: config.ttsModel,
        label: "demo-v1 · 自定义 · 待验证",
        source: "custom",
        value: id,
      });
      const international = await provider.read({ ...config, region: "intl" });
      expect(international.ttsVoices.some((v) => v.value === id)).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
      const current = await provider.read({ ...config, apiKey: "sk-test" });
      expect(current.ttsVoices.filter((v) => v.source === "custom")).toEqual([
        { model: config.ttsModel, label: "demo-v1 · 自定义", source: "custom", value: id },
        {
          model: config.ttsModel,
          label: "sample-123456b · 自定义",
          source: "custom",
          value: id + "b",
        },
      ]);
      fetchImpl.mockResolvedValueOnce(Response.json({ output: { voice_list: [] } }));
      expect(
        (await provider.read({ ...config, apiKey: "different" })).ttsVoices.some(
          (v) => v.value === id,
        ),
      ).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("paginates a workspace catalog before filtering by status and model", async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const { input } = JSON.parse(String(init.body));
      const voice_list =
        input.page_index === 0
          ? Array.from({ length: 100 }, () => ({ status: "DEPLOYING" }))
          : [{ voice_id: "qwen-audio-3.1-tts-plus-test-abcdef", status: "OK" }];
      return Response.json({ output: { voice_list } });
    });
    const provider = createBailianVoiceCapabilitiesProvider({
      fetchImpl,
      baseUrl: "https://workspace.cn-beijing.maas.aliyuncs.com/api/v1/",
    });
    const result = await provider.read({
      ...createVoiceConfigStore().readSecret(),
      apiKey: "sk-test",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][0]).toBe(
      "https://workspace.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/customization",
    );
    expect(result.ttsVoices.at(-1)).toMatchObject({
      model: "qwen-audio-3.1-tts-plus",
      source: "custom",
      value: "qwen-audio-3.1-tts-plus-test-abcdef",
    });
  });

  it("requests ready cloned and designed voices with the configured key", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({
        output: {
          voice_list: [
            {
              voice_id: "qwen-audio-3.1-tts-plus-vd-review-abc123",
              status: "OK",
              voice_prompt: "沉稳的代码审查助手",
            },
            { voice_id: "qwen-audio-3.1-tts-plus-demo-abc123", status: "OK" },
            { voice_id: "cosyvoice-v3.5-plus-myvoice-abc123", status: "OK" },
          ],
        },
      }),
    );
    const provider = createBailianVoiceCapabilitiesProvider({ fetchImpl });
    const capabilities = await provider.read({
      ...createVoiceConfigStore().readSecret(),
      apiKey: "sk-test",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ Authorization: "Bearer sk-test" });
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: "voice-enrollment",
      input: { action: "list_voice" },
    });
    expect(capabilities.ttsVoices.filter((voice) => voice.source === "custom")).toEqual([
      {
        value: "qwen-audio-3.1-tts-plus-vd-review-abc123",
        label: "vd-review-abc123 · 自定义 · 沉稳的代码审查助手",
        model: "qwen-audio-3.1-tts-plus",
        source: "custom",
      },
      {
        value: "qwen-audio-3.1-tts-plus-demo-abc123",
        label: "demo-abc123 · 自定义",
        model: "qwen-audio-3.1-tts-plus",
        source: "custom",
      },
    ]);
  });

  it("keeps bundled official choices when the custom voice API is unavailable", async () => {
    const fetchImpl = vi.fn(async () => new Response("down", { status: 503 }));
    const provider = createBailianVoiceCapabilitiesProvider({
      fetchImpl,
      now: () => 1760000000000,
    });

    const capabilities = await provider.read({
      provider: "aliyun-bailian",
      apiKey: "sk-test",
      region: "cn",
      asrModel: "ignored-asr",
      ttsModel: "ignored-tts",
      ttsVoice: "ignored-voice",
      turnIdleSeconds: 3,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(capabilities.customVoicesUnavailable).toBe(true);
    expect(capabilities.ttsModels.length).toBeGreaterThan(0);
    expect(capabilities.ttsVoices).toContainEqual({
      value: "longanlingxin_v3.1",
      label: "龙安灵心 · 女",
      gender: "female",
      model: "qwen-audio-3.1-tts-plus",
      source: "official",
    });
  });
});
