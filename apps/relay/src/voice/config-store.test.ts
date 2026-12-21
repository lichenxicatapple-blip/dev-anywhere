import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVoiceConfigStore } from "./config-store.js";

const defaults = {
  provider: "volcengine-doubao",
  configured: false,
  appId: "",
  hasAccessToken: false,
  openApiAccessKeyId: "",
  hasOpenApiSecretKey: false,
  speaker: "zh_female_vv_uranus_bigtts",
  botName: "小助",
  speechStyle: "natural",
  idleTimeoutMinutes: 5,
  speakerGender: "female",
  resourceId: "volc.seedasr.sauc.duration",
};

describe("Doubao VoiceConfigStore", () => {
  let dataDir: string;
  let file: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "dev-anywhere-voice-config-"));
    file = join(dataDir, "voice-config.json");
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it("persists the timeout including zero and rejects invalid updates without changing it", () => {
    const store = createVoiceConfigStore({ dataDir });
    for (const idleTimeoutMinutes of [5, 10, 15, 30, 0] as const) {
      expect(store.update({ idleTimeoutMinutes }).idleTimeoutMinutes).toBe(idleTimeoutMinutes);
      expect(createVoiceConfigStore({ dataDir }).readSecret().idleTimeoutMinutes).toBe(
        idleTimeoutMinutes,
      );
    }
    expect(() => store.update(JSON.parse('{"idleTimeoutMinutes":8}'))).toThrow();
    expect(store.update({ botName: "助手" }).idleTimeoutMinutes).toBe(0);
  });

  it.each([
    ["zh_female_vv_jupiter_bigtts", "zh_female_vv_uranus_bigtts"],
    ["zh_female_xiaohe_jupiter_bigtts", "zh_female_xiaohe_uranus_bigtts"],
    ["zh_male_yunzhou_jupiter_bigtts", "zh_male_m191_uranus_bigtts"],
    ["zh_male_xiaotian_jupiter_bigtts", "zh_male_taocheng_uranus_bigtts"],
    ["S_demo", "S_demo"],
    ["ICL_demo", "ICL_demo"],
  ])("migrates saved speaker %s without rewriting credentials on read", (old, speaker) => {
    const saved = JSON.stringify({
      provider: defaults.provider,
      appId: "demo",
      speaker: old,
      resourceId: "volc.speech.dialog",
    });
    writeFileSync(file, saved);
    const store = createVoiceConfigStore({ dataDir });
    expect(store.readSecret()).toMatchObject({
      appId: "demo",
      speaker,
      resourceId: defaults.resourceId,
      idleTimeoutMinutes: 5,
      speechStyle: "natural",
    });
    expect(readFileSync(file, "utf8")).toBe(saved);
    expect(store.update({})).toMatchObject({ speaker });
    expect(JSON.parse(readFileSync(file, "utf8")).speaker).toBe(speaker);
  });

  it("migrates a retired auto style without losing credentials or overwriting the file on read", () => {
    const saved = {
      provider: defaults.provider,
      appId: "legacy",
      accessToken: "fixture-only",
      speaker: "S_demo",
      speakerGender: "male",
      speechStyle: "auto",
    };
    writeFileSync(file, JSON.stringify(saved));
    const store = createVoiceConfigStore({ dataDir });
    expect(store.readSecret()).toMatchObject({ ...saved, speechStyle: "natural" });
    expect(store.read()).toMatchObject({ configured: true, speechStyle: "natural" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
    store.update({ botName: "助手" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      ...saved,
      speechStyle: "natural",
      botName: "助手",
    });
  });

  it("previews styles without replacing the persisted choice", () => {
    const store = createVoiceConfigStore({ dataDir });
    expect(store.read().speechStyle).toBe("natural");
    expect(store.read().speakerGender).toBe("female");
    store.update({ speakerGender: "male" });
    expect(store.readSecret({ speakerGender: "female" }).speakerGender).toBe("female");
    expect(createVoiceConfigStore({ dataDir }).readSecret().speakerGender).toBe("male");
    expect(store.update({ speechStyle: "playful" }).speechStyle).toBe("playful");
    expect(store.readSecret({ speechStyle: "serious" }).speechStyle).toBe("serious");
    expect(createVoiceConfigStore({ dataDir }).readSecret().speechStyle).toBe("playful");
  });

  it("requires both credentials, tracks token presence and supports memory-only settings", () => {
    const store = createVoiceConfigStore();
    expect(store.read()).toEqual(defaults);
    expect(store.update({ accessToken: " test-only " })).toEqual({
      ...defaults,
      hasAccessToken: true,
    });
    expect(store.update({ appId: " demo " })).toEqual({
      ...defaults,
      appId: "demo",
      hasAccessToken: true,
      configured: true,
    });
    expect(store.readSecret().accessToken).toBe("test-only");
    expect(store.update({ appId: "" }).configured).toBe(false);
    expect(store.update({ clearCredentials: true })).toEqual(defaults);
    expect(store.readSecret().accessToken).toBeUndefined();
    expect(store.update({ appId: "demo" }).configured).toBe(false);
  });

  it.each([
    "not json",
    "null",
    "[]",
    JSON.stringify({ provider: "aliyun-bailian", apiKey: "obsolete", ttsVoice: "old" }),
    JSON.stringify({ apiKey: "obsolete", region: "cn" }),
    JSON.stringify({ provider: "volcengine-doubao", speaker: "bad id", accessToken: "invalid" }),
  ])("loads safe defaults for a missing, old or damaged file (%s)", (contents) => {
    const store = createVoiceConfigStore({ dataDir });
    expect(store.read()).toEqual(defaults);
    writeFileSync(file, contents);
    expect(store.read()).toEqual(defaults);
    expect(store.readSecret().accessToken).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(contents);
    store.update({ botName: "新名字" });
    expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("apiKey");
  });

  it("persists trimmed overrides privately even when replacing an existing permissive file", () => {
    const store = createVoiceConfigStore({ dataDir });
    writeFileSync(file, "{}");
    chmodSync(file, 0o644);
    store.update({ appId: " user ", accessToken: " saved-test-token " });
    const visible = store.update({
      botName: " 新名字 ",
      speaker: " S_demo ",
      resourceId: "custom.resource",
    });
    expect(visible).toEqual({
      ...defaults,
      configured: true,
      hasAccessToken: true,
      appId: "user",
      botName: "新名字",
      speaker: "S_demo",
      resourceId: "custom.resource",
    });
    expect(createVoiceConfigStore({ dataDir }).read()).toEqual(visible);
    expect(createVoiceConfigStore({ dataDir }).readSecret().accessToken).toBe("saved-test-token");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dataDir)).toEqual(["voice-config.json"]);
    store.update({ clearCredentials: true });
    expect(readFileSync(file, "utf8")).not.toContain("saved-test-token");
    expect(store.read()).toMatchObject({
      configured: false,
      appId: "",
      hasAccessToken: false,
      speaker: "S_demo",
    });
  });

  it("never persists environment credentials and restores them after clearing overrides", () => {
    const store = createVoiceConfigStore({
      dataDir,
      environmentAppId: "env-app",
      environmentAccessToken: "env-test-token",
      defaults: { speaker: "ICL_zh_demo", resourceId: "env.resource" },
    });
    const first = store.update({ botName: "小云" });
    expect(first).toMatchObject({
      configured: true,
      hasAccessToken: true,
      credentialsFromEnv: true,
      appId: "env-app",
      speaker: "ICL_zh_demo",
      resourceId: "env.resource",
    });
    expect(first).not.toHaveProperty("accessToken");
    expect(readFileSync(file, "utf8")).not.toMatch(/env-app|env-test-token/);
    store.update({ appId: "saved", accessToken: "saved-test-token" });
    expect(store.read().credentialsFromEnv).toBeUndefined();
    expect(store.readSecret().accessToken).toBe("saved-test-token");
    expect(store.update({ clearCredentials: true })).toEqual(first);
    expect(store.readSecret().accessToken).toBe("env-test-token");
    expect(readFileSync(file, "utf8")).not.toMatch(/test-token|env-app/);
  });

  it("stores and clears OpenAPI keys independently, without exposing or persisting environment secrets", () => {
    const store = createVoiceConfigStore({
      dataDir,
      environmentOpenApiAccessKeyId: "env-ak",
      environmentOpenApiSecretKey: "env-sk",
    });
    const env = store.update({ appId: "demo", accessToken: "test-token" });
    expect(env).toMatchObject({
      configured: true,
      openApiFromEnv: true,
      openApiAccessKeyId: "env-ak",
      hasOpenApiSecretKey: true,
    });
    expect(env).not.toHaveProperty("openApiSecretKey");
    expect(readFileSync(file, "utf8")).not.toMatch(/env-ak|env-sk/);
    const saved = store.update({ openApiAccessKeyId: " test-ak ", openApiSecretKey: " test-sk " });
    expect(saved.openApiFromEnv).toBeUndefined();
    expect(saved).not.toHaveProperty("openApiSecretKey");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(createVoiceConfigStore({ dataDir }).readSecret()).toMatchObject({
      openApiAccessKeyId: "test-ak",
      openApiSecretKey: "test-sk",
    });
    expect(store.readSecret({ clearCredentials: true })).toMatchObject({
      openApiSecretKey: "test-sk",
      appId: "",
    });
    expect(store.update({ clearOpenApiCredentials: true })).toEqual(env);
    expect(store.readSecret()).toMatchObject({
      accessToken: "test-token",
      openApiSecretKey: "env-sk",
    });
    expect(readFileSync(file, "utf8")).not.toMatch(/test-ak|test-sk|env-ak|env-sk/);
  });

  it("validates previews exactly like saves without modifying stored credentials", () => {
    const store = createVoiceConfigStore({ dataDir });
    store.update({ appId: "saved", accessToken: "saved-test-token" });
    const before = readFileSync(file, "utf8");
    expect(store.readSecret({ speaker: " S_other ", accessToken: "preview-only" })).toMatchObject({
      appId: "saved",
      speaker: "S_other",
      accessToken: "preview-only",
    });
    expect(store.readSecret({ clearCredentials: true }).accessToken).toBeUndefined();
    expect(() => store.update({ speaker: "invalid speaker" })).toThrow("音色");
    expect(() => store.readSecret({ speaker: "not/allowed" })).toThrow("音色");
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});
