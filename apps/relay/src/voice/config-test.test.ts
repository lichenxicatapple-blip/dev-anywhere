import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startVoiceUpstream } from "../__tests__/voice-upstream.js";
import { createDoubaoVoiceConfigTester } from "./config-test.js";
import { createVoiceConfigStore } from "./config-store.js";

describe("Doubao voice preview", () => {
  let upstream: Awaited<ReturnType<typeof startVoiceUpstream>>;
  const config = createVoiceConfigStore().readSecret({
    appId: "preview",
    accessToken: "test-only",
  });
  beforeEach(async () => {
    upstream = await startVoiceUpstream();
  });
  afterEach(async () => upstream.close());

  const prompts = {
    female: [
      "请用温柔甜美、轻柔体贴、耐心安抚的语气娓娓道来。",
      "请用甜美粘人、俏皮撒娇、带着一点娇嗔哄人、尾音轻轻拉长的语气说话。",
      "请用冷静知性、严肃沉稳、正式严谨且不容置疑的语气说话。",
    ],
    male: [
      "请用温和磁性、儒雅体贴、从容耐心的语气娓娓道来。",
      "请用阳光幽默、轻松逗趣、带着一点讨好撒娇和少年感活力的语气说话。",
      "请用非常严肃冷峻、沉稳威严、干脆利落且不容置疑的语气说话。",
    ],
  };
  for (const [speaker, speakerGender, effectiveGender, clone] of [
    ["zh_male_m191_uranus_bigtts", "female", "male", false],
    ["zh_female_vv_uranus_bigtts", "male", "female", false],
    ["S_preview", "female", "female", true],
    ["ICL_preview", "male", "male", true],
  ] as const) {
    const [gentle, playful, serious] = prompts[effectiveGender];
    it.each([
      ["natural", null, null],
      ["gentle", gentle, -8],
      ["playful", playful, -6],
      ["serious", serious, 6],
    ] as const)("previews %s with " + speaker, async (speechStyle, prompt, rate) => {
      const tester = createDoubaoVoiceConfigTester({ socketFactory: upstream.factory });
      const preview = tester.test({ ...config, speaker, speechStyle, speakerGender });
      await vi.waitFor(() => expect(upstream.synthesizers[0]?.frames.at(-1)?.event).toBe(102));
      const tts = upstream.synthesizers[0];
      const params = {
        speaker,
        audio_params: {
          format: "pcm",
          sample_rate: 24000,
          ...(clone && rate !== null ? { speech_rate: rate } : {}),
        },
        ...(prompt ? { additions: JSON.stringify({ context_texts: [prompt] }) } : {}),
      };
      expect(tts.frames[1].body).toHaveProperty("req_params", params);
      tts.event(352, Buffer.from([1, 2]));
      tts.event(152);
      await preview;
    });
  }

  it("synthesizes the preview directly over TTS, joining split PCM samples until 152", async () => {
    const tester = createDoubaoVoiceConfigTester({ socketFactory: upstream.factory });
    const preview = tester.test({ ...config, speaker: "S_preview" });
    await vi.waitFor(() => expect(upstream.synthesizers[0]?.frames.at(-1)?.event).toBe(102));
    const tts = upstream.synthesizers[0];
    expect(upstream.recognizers).toEqual([]);
    expect(tts.headers["x-api-resource-id"]).toBe("seed-icl-2.0");
    expect(tts.frames.map((f) => f.event)).toEqual([1, 100, 200, 102]);
    expect(tts.frames[2].body).toMatchObject({
      req_params: { text: "你好，豆包实时语音已就绪。" },
    });
    tts.event(352, Buffer.from([1]));
    tts.event(352, Buffer.from([2, 3, 4]));
    tts.event(152);
    await expect(preview).resolves.toEqual({
      audio: Buffer.from([1, 2, 3, 4]),
      sampleRate: 24000,
      transcript: "你好，豆包实时语音已就绪。",
    });
    await vi.waitFor(() => expect(tts.frames.at(-1)?.event).toBe(2));
  });

  it("never opens a socket for missing credentials or pre-aborted previews", async () => {
    const tester = createDoubaoVoiceConfigTester({ socketFactory: upstream.factory });
    await expect(tester.test({ ...config, appId: "" })).rejects.toMatchObject({
      code: "not_configured",
    });
    await expect(tester.test({ ...config, accessToken: undefined })).rejects.toMatchObject({
      code: "not_configured",
    });
    await expect(tester.test(config, AbortSignal.abort())).rejects.toThrow();
    expect(upstream.connections).toHaveLength(0);
  });

  it.each(["empty", "odd", "closed", "error", "aborted", "timeout"])(
    "settles and tears down on %s",
    async (failure) => {
      const controller = new AbortController();
      const tester = createDoubaoVoiceConfigTester({
        socketFactory: upstream.factory,
        timeoutMs: failure === "timeout" ? 10 : undefined,
      });
      const result = expect(tester.test(config, controller.signal)).rejects.toThrow();
      const attempts = failure === "closed" || failure === "error" ? 2 : 1;
      for (let i = 0; failure !== "timeout" && i < attempts; i++) {
        await vi.waitFor(() => expect(upstream.synthesizers[i]?.frames.at(-1)?.event).toBe(102));
        const tts = upstream.synthesizers[i];
        if (failure === "aborted") controller.abort();
        if (failure === "closed") tts.ws.close();
        if (failure === "error") tts.event(153);
        if (failure === "odd") tts.event(352, Buffer.from([0]));
        if (failure === "empty" || failure === "odd") tts.event(152);
      }
      await result;
      expect(upstream.connections).toHaveLength(attempts);
      await vi.waitFor(() =>
        expect(upstream.connections.every((c) => c.socket.readyState === 3)).toBe(true),
      );
    },
  );
});
