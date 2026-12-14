import { describe, expect, it, vi } from "vitest";
import { DOUBAO_OFFICIAL_VOICES } from "@dev-anywhere/shared";
import { readVoiceCapabilities } from "./capabilities.js";

const credentials = {
  appId: "demo",
  openApiAccessKeyId: "test-only-access",
  openApiSecretKey: "test-only-signing",
};
const now = new Date("2025-01-02T03:04:05.123Z");

describe("Doubao voice catalog", () => {
  it.each(["appId", "openApiAccessKeyId", "openApiSecretKey"])(
    "stays offline without %s",
    async (key) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const config = { ...credentials, [key]: "" };
      const result = await readVoiceCapabilities(config, { fetchImpl, now });
      expect(result).toEqual({
        voices: DOUBAO_OFFICIAL_VOICES,
        supportsCustomSpeaker: true,
        fetchedAt: now.getTime(),
      });
      result.voices.pop();
      expect((await readVoiceCapabilities(config, { fetchImpl })).voices).toHaveLength(4);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("signs the exact JSON request and appends unique, usable custom voices", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        Result: {
          Statuses: [
            { SpeakerID: "S_demo", Alias: " 豆姐 ", State: "Active" },
            { SpeakerID: "S_demo", State: "Active" },
            { SpeakerID: "ICL_zh_example", Alias: " ", State: "Success" },
            { SpeakerID: DOUBAO_OFFICIAL_VOICES[0].value, State: "Success" },
            { SpeakerID: "not/valid", State: "Active" },
            null,
            {},
            ...["Expired", "Reclaimed", "Training", "Unknown"].map((State) => ({
              SpeakerID: "S_" + State,
              State,
            })),
          ],
        },
      }),
    );
    const result = await readVoiceCapabilities(credentials, { fetchImpl, now });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://open.volcengineapi.com/?Action=ListMegaTTSTrainStatus&Version=2023-11-07",
      {
        method: "POST",
        body: '{"AppID":"demo"}',
        redirect: "error",
        signal: expect.any(AbortSignal),
        headers: {
          Host: "open.volcengineapi.com",
          "Content-Type": "application/json; charset=utf-8",
          "X-Date": "20250102T030405Z",
          "X-Content-Sha256": "6271eb5db6a1258633ee32e6f19bd579c22b9394553307b59b562f41e92d7ffc",
          Authorization:
            "HMAC-SHA256 Credential=test-only-access/20250102/cn-beijing/speech_saas_prod/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=bc935da9827de8e79856574717013420fa526bfbbcf19437aa616606e44cf7ce",
        },
      },
    );
    expect(result.voices).toEqual([
      ...DOUBAO_OFFICIAL_VOICES,
      { value: "S_demo", label: "豆姐", source: "custom" },
      { value: "ICL_zh_example", label: "ICL_zh_example", source: "custom" },
    ]);
    expect(result.customVoicesUnavailable).toBeUndefined();
  });

  it("distinguishes empty lists from transport, metadata, HTTP and format errors", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ Result: { Statuses: [] } }))
      .mockRejectedValueOnce(new Error("test-only-signing"))
      .mockResolvedValueOnce(
        Response.json({ ResponseMetadata: { Error: {} }, Result: { Statuses: [] } }),
      )
      .mockResolvedValueOnce(new Response("", { status: 403 }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(new Response("malformed"));
    expect(
      (await readVoiceCapabilities(credentials, { fetchImpl })).customVoicesUnavailable,
    ).toBeUndefined();
    for (let i = 0; i < 5; ++i) {
      expect(await readVoiceCapabilities(credentials, { fetchImpl, now })).toEqual({
        voices: DOUBAO_OFFICIAL_VOICES,
        supportsCustomSpeaker: true,
        fetchedAt: now.getTime(),
        customVoicesUnavailable: true,
      });
    }
  });
});
