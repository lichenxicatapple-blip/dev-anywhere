import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVoiceConfigStore } from "./config-store.js";

describe("createVoiceConfigStore", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "dev-anywhere-voice-config-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("returns default redacted config when no file exists", () => {
    const store = createVoiceConfigStore({ dataDir });

    expect(store.read()).toEqual({
      provider: "aliyun-bailian",
      configured: false,
      region: "cn",
      asrModel: "qwen3-asr-flash-realtime",
      ttsModel: "qwen-audio-3.1-tts-plus",
      ttsVoice: "longanlingxin_v3.1",
      turnIdleSeconds: 3,
    });
  });

  it("never writes an environment key to disk and falls back to it when an override is cleared", () => {
    const store = createVoiceConfigStore({ dataDir, environmentApiKey: "sk-env" });
    expect(store.read()).toMatchObject({ configured: true, apiKeyFromEnv: true });
    expect(store.readSecret().apiKey).toBe("sk-env");
    const saved = store.update({ ttsVoice: "qwen-audio-3.1-tts-plus-speaker-1234" });
    expect(JSON.stringify(saved)).not.toContain("sk-env");
    expect(readFileSync(join(dataDir, "voice-config.json"), "utf8")).not.toContain("sk-env");
    store.update({ apiKey: "sk-override" });
    expect(store.read().apiKeyFromEnv).toBeUndefined();
    expect(store.readSecret().apiKey).toBe("sk-override");
    store.update({ clearApiKey: true });
    expect(store.readSecret().apiKey).toBe("sk-env");
  });

  it.each([
    ["cosyvoice-v3-flash", "longanyang"],
    ["cosyvoice-v3.5-plus", "cosyvoice-v3.5-plus-demo-1234"],
  ])(
    "migrates the stored %s model and voice without changing other settings",
    (ttsModel, ttsVoice) => {
      const file = join(dataDir, "voice-config.json");
      const existing = {
        region: "intl",
        apiKey: "sk-existing",
        asrModel: "my-asr",
        turnIdleSeconds: 7,
        ttsModel,
        ttsVoice,
      };
      writeFileSync(file, JSON.stringify(existing));
      const store = createVoiceConfigStore({ dataDir });
      const migrated = {
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlingxin_v3.1",
      };
      expect(store.readSecret()).toMatchObject({ ...existing, ...migrated });
      expect(store.read()).toMatchObject({ ...migrated, configured: true });
      expect(store.read()).not.toHaveProperty("apiKey");
      expect(createVoiceConfigStore({ defaults: { ttsModel, ttsVoice } }).read()).toMatchObject(
        migrated,
      );
      store.update({ turnIdleSeconds: 5 });
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        ...existing,
        ...migrated,
        turnIdleSeconds: 5,
      });
      expect(() => store.update({ ttsModel, ttsVoice })).toThrow("当前音色不可用");
      expect(() => store.update({ ttsVoice: "local-alias" })).toThrow("当前音色不可用");
    },
  );

  it("persists API key but never returns it in read responses", () => {
    const store = createVoiceConfigStore({ dataDir });

    const config = store.update({
      provider: "aliyun-bailian",
      apiKey: "sk-secret",
      region: "intl",
      asrModel: "qwen3-asr-flash-realtime-2026-02-10",
      ttsModel: "qwen-audio-3.1-tts-plus",
      ttsVoice: "longanlingxin_v3.1",
      turnIdleSeconds: 5,
    });

    expect(config).toEqual({
      provider: "aliyun-bailian",
      configured: true,
      region: "intl",
      asrModel: "qwen3-asr-flash-realtime-2026-02-10",
      ttsModel: "qwen-audio-3.1-tts-plus",
      ttsVoice: "longanlingxin_v3.1",
      turnIdleSeconds: 5,
    });
    expect(store.read()).not.toHaveProperty("apiKey");
    expect(readFileSync(join(dataDir, "voice-config.json"), "utf8")).toContain("sk-secret");
  });

  it("keeps the existing API key when updating non-secret fields", () => {
    const store = createVoiceConfigStore({ dataDir });
    store.update({ apiKey: "sk-secret" });
    store.update({ ttsVoice: "xunanchuan_v3.1" });

    expect(store.read()).toMatchObject({
      configured: true,
      ttsVoice: "xunanchuan_v3.1",
    });
    expect(readFileSync(join(dataDir, "voice-config.json"), "utf8")).toContain("sk-secret");
  });

  it("defaults old config files without voice turn idle timeout", () => {
    const store = createVoiceConfigStore({ dataDir });
    store.update({ apiKey: "sk-secret" });
    const raw = JSON.parse(readFileSync(join(dataDir, "voice-config.json"), "utf8")) as Record<
      string,
      unknown
    >;
    delete raw.turnIdleSeconds;
    const file = join(dataDir, "voice-config.json");
    // Simulate a pre-setting persisted config; the store should migrate it at read time.
    writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);

    expect(store.read().turnIdleSeconds).toBe(3);
    expect(store.readSecret().turnIdleSeconds).toBe(3);
  });

  it("clears the existing API key when requested", () => {
    const store = createVoiceConfigStore({ dataDir });
    store.update({ apiKey: "sk-secret" });

    const config = store.update({ clearApiKey: true });

    expect(config.configured).toBe(false);
    expect(store.readSecret().apiKey).toBeUndefined();
    expect(readFileSync(join(dataDir, "voice-config.json"), "utf8")).not.toContain("sk-secret");
  });

  it("writes the config file with 0600 permissions", () => {
    const store = createVoiceConfigStore({ dataDir });

    store.update({ apiKey: "sk-secret" });

    expect(statSync(join(dataDir, "voice-config.json")).mode & 0o777).toBe(0o600);
  });
});
