import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
  DOUBAO_OFFICIAL_VOICES,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayControlSchema,
} from "@dev-anywhere/shared";
import { createLogger } from "@dev-anywhere/shared/logger";
import { createRelayServer, type RelayServer } from "#src/server.js";
import type { VoiceConfigTester } from "#src/voice/config-test.js";
import { getPort, waitForMessageType, waitForOpen } from "../helpers.js";

const logger = createLogger({ name: "test", silent: true });
const audio = Buffer.from([1, 2, 3, 4]);
const transcript = "你好，豆包实时语音已就绪。";
const defaults = {
  provider: "volcengine-doubao",
  appId: "",
  hasAccessToken: false,
  openApiAccessKeyId: "",
  hasOpenApiSecretKey: false,
  configured: false,
  speaker: "zh_female_vv_uranus_bigtts",
  botName: "小助",
  speechStyle: "natural",
  idleTimeoutMinutes: 5,
  speakerGender: "female",
  resourceId: "volc.seedasr.sauc.duration",
};

describe("relay-local voice controls", () => {
  let relay: RelayServer;
  let dataDir: string;
  let client: WebSocket;
  const test = vi.fn<VoiceConfigTester["test"]>();

  const fetchImpl = vi.fn<typeof fetch>();

  async function start() {
    relay = createRelayServer({
      logger,
      dataDir,
      voiceConfigTester: { test },
      voiceFetchImpl: fetchImpl,
    });
    await new Promise<void>((resolve) => relay.httpServer.listen(0, "127.0.0.1", resolve));
    client = new WebSocket("ws://127.0.0.1:" + getPort(relay) + "/client");
    await waitForOpen(client);
    const registered = waitForMessageType(client, "client_register_response");
    client.send(
      JSON.stringify({
        type: "client_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        clientId: "voice-config",
        browserName: "Chrome",
        osName: "macOS",
        deviceKind: "desktop",
      }),
    );
    await registered;
  }

  async function request(
    type: string,
    config?: object,
    responseType = type.replace(/_request$/, "") + "_response",
  ) {
    const pending = waitForMessageType(client, responseType);
    client.send(JSON.stringify({ type, requestId: "voice-1", config }));
    const raw = await pending;
    expect(raw).not.toMatch(
      /test-token|accessToken|clearCredentials|openApiSecretKey|test-sk|clearOpenApiCredentials/,
    );
    const message = RelayControlSchema.parse(JSON.parse(raw));
    if (responseType !== "relay_error") expect(message).toMatchObject({ requestId: "voice-1" });
    return message;
  }

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "dev-anywhere-relay-voice-"));
    fetchImpl.mockReset();
    test.mockReset().mockResolvedValue({ audio, sampleRate: 24000, transcript });
    await start();
  });

  afterEach(async () => {
    client.close();
    await relay.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("reads defaults and returns bundled speakers without any proxy or provider credentials", async () => {
    await expect(request("voice_config_request")).resolves.toMatchObject({ config: defaults });
    await expect(request("voice_capabilities_request")).resolves.toMatchObject({
      capabilities: {
        voices: DOUBAO_OFFICIAL_VOICES,
        supportsCustomSpeaker: true,
        fetchedAt: expect.any(Number),
      },
    });
    expect(test).not.toHaveBeenCalled();
  });

  it("previews custom voices before saving and never echoes or persists the temporary secret", async () => {
    await request("voice_config_update", { appId: "saved" });
    const file = join(dataDir, "voice-config.json");
    const before = readFileSync(file, "utf8");
    fetchImpl.mockResolvedValueOnce(
      Response.json({
        Result: { Statuses: [{ SpeakerID: "S_test", Alias: "豆姐", State: "Active" }] },
      }),
    );
    await expect(
      request("voice_capabilities_request", {
        appId: "preview",
        openApiAccessKeyId: "test-ak",
        openApiSecretKey: "test-sk",
      }),
    ).resolves.toMatchObject({
      capabilities: {
        voices: [...DOUBAO_OFFICIAL_VOICES, { value: "S_test", label: "豆姐", source: "custom" }],
      },
    });
    expect(fetchImpl.mock.calls[0][1]?.body).toBe('{"AppID":"preview"}');
    expect(readFileSync(file, "utf8")).toBe(before);
    await request("voice_config_update", {
      openApiAccessKeyId: "test-ak",
      openApiSecretKey: "test-sk",
    });
    fetchImpl.mockRejectedValueOnce(new Error("test-sk"));
    await expect(request("voice_capabilities_request")).resolves.toMatchObject({
      capabilities: { voices: DOUBAO_OFFICIAL_VOICES, customVoicesUnavailable: true },
    });
    await request("voice_config_update", { clearOpenApiCredentials: true });
    await request("voice_capabilities_request");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("saves a redacted config, reloads after restart and clears both credentials", async () => {
    const update = {
      appId: "demo",
      accessToken: "stored-test-token",
      idleTimeoutMinutes: 0,
      speaker: "S_demo",
      botName: "小安",
    };
    const visible = {
      ...defaults,
      appId: "demo",
      configured: true,
      hasAccessToken: true,
      idleTimeoutMinutes: 0,
      speaker: "S_demo",
      botName: "小安",
    };
    await expect(request("voice_config_update", update)).resolves.toMatchObject({
      success: true,
      config: visible,
    });
    await relay.close();
    await start();
    await expect(request("voice_config_request")).resolves.toMatchObject({ config: visible });
    await expect(request("voice_config_update", { clearCredentials: true })).resolves.toMatchObject(
      {
        success: true,
        config: { ...defaults, speaker: "S_demo", botName: "小安", idleTimeoutMinutes: 0 },
      },
    );
    expect(readFileSync(join(dataDir, "voice-config.json"), "utf8")).not.toContain(
      "stored-test-token",
    );
  });

  it("previews temporary settings and returns a mono PCM payload without saving", async () => {
    await request("voice_config_update", { appId: "saved", accessToken: "stored-test-token" });
    await expect(
      request("voice_config_test", {
        accessToken: "preview-test-token",
        speaker: "ICL_zh_demo",
        speechStyle: "playful",
      }),
    ).resolves.toMatchObject({
      success: true,
      audioBase64: audio.toString("base64"),
      audioSampleRate: 24000,
      audioEncoding: "pcm_s16le",
      transcript,
    });
    expect(test.mock.calls[0][0]).toMatchObject({
      appId: "saved",
      accessToken: "preview-test-token",
      speaker: "ICL_zh_demo",
      speechStyle: "playful",
    });
    await request("voice_config_test");
    expect(test.mock.calls[1][0]).toMatchObject({
      appId: "saved",
      accessToken: "stored-test-token",
      speaker: defaults.speaker,
      speechStyle: "natural",
    });
    expect(readFileSync(join(dataDir, "voice-config.json"), "utf8")).not.toContain(
      "preview-test-token",
    );
  });

  it("keeps credentials out of invalid control errors, speaker validation and provider errors", async () => {
    const log = vi.spyOn(logger, "error");
    try {
      await request(
        "voice_config_update",
        { accessToken: "invalid-test-token", botName: "" },
        "relay_error",
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain("invalid-test-token");
    } finally {
      log.mockRestore();
    }
    await expect(
      request("voice_config_update", { speaker: "a/b", accessToken: "invalid-test-token" }),
    ).resolves.toMatchObject({ success: false });
    await expect(request("voice_config_test", { speaker: "a/b" })).resolves.toMatchObject({
      success: false,
    });
    expect(test).not.toHaveBeenCalled();
    test.mockRejectedValueOnce(new Error("unexpected preview-test-token"));
    await expect(
      request("voice_config_test", { appId: "demo", accessToken: "preview-test-token" }),
    ).resolves.toMatchObject({ success: false });
    await expect(request("voice_config_request")).resolves.toMatchObject({ config: defaults });
  });
});
