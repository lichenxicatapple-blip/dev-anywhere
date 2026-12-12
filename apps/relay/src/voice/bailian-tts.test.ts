import { describe, expect, it, vi } from "vitest";
import { createBailianTtsClient, type BailianTtsConfig } from "./bailian-tts.js";

const config: BailianTtsConfig = {
  region: "cn",
  apiKey: "sk-test",
  model: "qwen-audio-3.1-tts-plus",
  voice: "qwen-audio-3.1-tts-plus-demo-123456",
  sampleRate: 24000,
};
const download = "https://storage.example/audio.wav?signature=secret";
const samples = Buffer.from([0x1, 0x2, 0x3, 0x4]);

function makeWav() {
  const wav = Buffer.alloc(54 + samples.length);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24);
  wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  // Odd length metadata with one byte of RIFF padding.
  wav.write("JUNK", 36);
  wav.writeUInt32LE(1, 40);
  wav.write("data", 46);
  wav.writeUInt32LE(samples.length, 50);
  samples.copy(wav, 54);
  return wav;
}

function synthResponse(url = download) {
  return Response.json({ request_id: "r1", output: { audio: { url } } });
}

describe("Qwen Audio HTTP synthesis", () => {
  it("uses HTTPS for signed Beijing result URLs and reads the Qwen streaming WAV header", async () => {
    const wav = Buffer.alloc(44 + samples.length);
    makeWav().copy(wav, 0, 0, 36);
    wav.writeUInt32LE(0x7fffffbf, 4);
    wav.write("data", 36);
    wav.writeUInt32LE(0x7fffff9b, 40);
    samples.copy(wav, 44);
    const url =
      "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/clip.wav?Signature=x%2By%3D";
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(synthResponse(url))
      .mockResolvedValueOnce(new Response(wav));
    const client = createBailianTtsClient(config, { fetchImpl });
    const audio = new Promise<Buffer>((resolve, reject) => {
      client.on("audio", resolve).on("error", reject);
    });
    client.speak("试听");
    expect(await audio).toEqual(samples);
    expect(fetchImpl.mock.calls[1][0]).toBe(url.replace("http:", "https:"));
    expect(fetchImpl.mock.calls[1][1]?.headers).toBeUndefined();
  });

  it.each(["longanlingxin_v3.1", config.voice])(
    "downloads %s without credentials and emits only PCM",
    async (voice) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(synthResponse())
        .mockResolvedValueOnce(new Response(makeWav()));
      const client = createBailianTtsClient({ ...config, voice }, { fetchImpl });
      const events: unknown[] = [];
      const finished = new Promise<void>((resolve, reject) => {
        client.on("started", () => events.push("started"));
        client.on("audio", (pcm) => events.push(pcm));
        client.on("finished", () => resolve());
        client.on("error", reject);
      });
      client.speak("测试播报");
      expect(() => client.speak("另一段")).toThrow("正在合成");
      await finished;
      expect(events).toEqual(["started", samples]);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe(
        "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
      );
      expect(init).toMatchObject({
        method: "POST",
        headers: { Authorization: "Bearer sk-test", "Content-Type": "application/json" },
        redirect: "error",
      });
      expect(JSON.parse(String(init?.body))).toEqual({
        model: config.model,
        input: { text: "测试播报", voice, format: "wav", sample_rate: 24000 },
      });
      const [audioUrl, audioRequest] = fetchImpl.mock.calls[1];
      expect(audioUrl).toBe(download);
      expect(audioRequest?.headers).toBeUndefined();
      expect(audioRequest?.redirect).toBe("error");
      client.close();
    },
  );

  it("recovers after a failed request without exposing the key or raw provider message", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { request_id: "r2", code: "InvalidParameter", message: "sk-test" },
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(synthResponse())
      .mockResolvedValueOnce(new Response(makeWav()));
    const client = createBailianTtsClient(config, {
      fetchImpl,
      baseUrl: "https://workspace.cn-beijing.maas.aliyuncs.com/api/v1/",
    });
    const failure = new Promise<Error>((resolve) => client.on("error", resolve));
    client.speak("第一次");
    expect((await failure).message).toBe(
      "Qwen 语音合成失败 HTTP 400 InvalidParameter (request_id=r2)",
    );
    expect(fetchImpl.mock.calls[0][0]).toBe(
      "https://workspace.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
    );
    const audio = new Promise<Buffer>((resolve) => client.on("audio", resolve));
    client.speak("第二次");
    expect(await audio).toEqual(samples);
    client.close();
  });

  it.each([
    { url: "http://storage.example/test.wav", bytes: makeWav(), error: "HTTPS" },
    {
      url: "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com.example/test.wav",
      bytes: makeWav(),
      error: "HTTPS",
    },
    { url: download, bytes: makeWav().fill(0xff, 4, 8), error: "不完整" },
    { url: download, bytes: Buffer.from("html"), error: "不是 WAV" },
    { url: download, bytes: makeWav().subarray(0, 48), error: "不完整" },
    { url: download, bytes: makeWav().fill(2, 22, 23), error: "单声道" },
    { url: download, bytes: makeWav().fill(0, 24, 28), error: "24000 Hz" },
  ])("rejects invalid downloads ($error) with the request ID", async ({ url, bytes, error }) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(synthResponse(url))
      .mockResolvedValueOnce(new Response(bytes));
    const client = createBailianTtsClient(config, { fetchImpl });
    const failure = new Promise<Error>((resolve) => client.on("error", resolve));
    const audio = vi.fn();
    client.on("audio", audio);
    client.speak("测试");
    const { message } = await failure;
    expect(message).toContain(error);
    expect(message).toContain("request_id=r1");
    expect(message).not.toContain("secret");
    expect(audio).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(url === download ? 2 : 1);
    client.close();
  });

  it("aborts an active download without late audio, errors or completion", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(synthResponse())
      .mockImplementationOnce(
        (_, init) =>
          new Promise((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
          }),
      );
    const client = createBailianTtsClient(config, { fetchImpl });
    const unexpected = vi.fn();
    client.on("error", unexpected).on("audio", unexpected).on("finished", unexpected);
    client.speak("取消");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    client.close();
    expect(fetchImpl.mock.calls[1][1]?.signal?.aborted).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(unexpected).not.toHaveBeenCalled();
  });

  it("rejects whitespace, local aliases and voices from other models before sending a request", () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(() => createBailianTtsClient(config, { fetchImpl }).speak("  ")).toThrow("不能为空");
    for (const voice of ["demo-v1", "longanyang", "qwen-audio-3.1-tts-flash-demo-123"]) {
      expect(() =>
        createBailianTtsClient({ ...config, voice }, { fetchImpl }).speak("测试"),
      ).toThrow("不支持");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
