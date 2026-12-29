import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalEnv = { ...process.env };
const originalArgv = [...process.argv];
let homeDir = "";

async function importConfig() {
  vi.resetModules();
  vi.doMock("node:os", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:os")>()),
    homedir: () => homeDir,
  }));
  return import("../../common/config.js");
}

function writeConfig(content: unknown): void {
  const configDir = join(homeDir, ".dev-anywhere");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify(content), "utf8");
}

const currentConfig = {
  defaultProfile: "default",
  profiles: {
    default: { relay: "cloud" },
    local: { relay: "local" },
  },
  relays: {
    local: { url: "ws://localhost:3100" },
    cloud: { url: "wss://cloud.example.com", proxyToken: "secret" },
  },
};

describe("proxy config relay selection", () => {
  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "dev-anywhere-config-"));
    process.env = { ...originalEnv, HOME: homeDir };
    delete process.env.RELAY_URL;
    delete process.env.RELAY_PROXY_TOKEN;
    delete process.env.DEV_ANYWHERE_HOOK_PORT;
    delete process.env.CLAUDE_BIN;
    delete process.env.CODEX_BIN;
    delete process.env.KIMI_BIN;
    delete process.env.CURSOR_BIN;
    process.argv = ["node", "dev-anywhere"];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    process.argv = [...originalArgv];
    vi.doUnmock("node:os");
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("creates a missing profile for direct login and never redirects it on later logins", async () => {
    process.argv = ["node", "dev-anywhere", "login", "--name", "codex", "--profile", "work"];
    const { saveLoginTarget, loadConfig } = await importConfig();
    expect(saveLoginTarget("https://relay.example.com:443/", "work-cloud")).toBe("work-cloud");
    expect(loadConfig()).toMatchObject({
      profileName: "work",
      relayName: "work-cloud",
      relayUrl: "wss://relay.example.com",
    });
    expect(saveLoginTarget("wss://relay.example.com")).toBe("work-cloud");
    const secondary = saveLoginTarget("https://secondary.example.com", "work-cloud");
    expect(secondary).not.toBe("work-cloud");
    expect(loadConfig().relayName).toBe("work-cloud");
    expect(loadConfig({ relayName: secondary }).relayUrl).toBe("wss://secondary.example.com");
    expect(readFileSync(join(homeDir, ".dev-anywhere", "config.json"), "utf8")).not.toMatch(
      /proxyToken|PrivateKey|authEpoch|identity/,
    );
  });

  it("uses defaultProfile and its bound relay when no CLI profile or relay override is provided", async () => {
    writeConfig(currentConfig);

    const { loadConfig } = await importConfig();
    const config = loadConfig();

    expect(config.profileName).toBe("default");
    expect(config.autoUpdate).toBe(true);
    expect(config.keepAwakeOnAc).toBeUndefined();
    expect(config.relayName).toBe("cloud");
    expect(config.relayUrl).toBe("wss://cloud.example.com");
    expect(config).not.toHaveProperty("relayToken");
    expect(config.sources.relayName).toBe("profile");
  });

  it("allows Relay-directed automatic updates to be disabled explicitly", async () => {
    writeConfig({ ...currentConfig, autoUpdate: false });

    const { loadConfig } = await importConfig();
    expect(loadConfig().autoUpdate).toBe(false);
  });

  it("preserves the optional AC setting during unrelated config writes", async () => {
    const { loadConfig, saveAgentCliPath } = await importConfig();
    for (const value of [undefined, false, true]) {
      writeConfig({ ...currentConfig, keepAwakeOnAc: value });
      expect(loadConfig().keepAwakeOnAc).toBe(value);
      saveAgentCliPath("codex", join(homeDir, "codex"));
      expect(loadConfig().keepAwakeOnAc).toBe(value);
    }
    writeConfig({ ...currentConfig, keepAwakeOnAc: "false" });
    expect(() => loadConfig()).toThrow(/keepAwakeOnAc/);
  });

  it("uses --profile to select another profile and that profile's relay", async () => {
    writeConfig(currentConfig);

    process.argv = ["node", "dev-anywhere", "--profile", "local", "serve", "status"];
    const { loadConfig } = await importConfig();
    const config = loadConfig();

    expect(config.profileName).toBe("local");
    expect(config.relayName).toBe("local");
    expect(config.relayUrl).toBe("ws://localhost:3100");
    expect(config.sources.relayName).toBe("profile");
  });

  it("uses defaultProfile from config when no CLI or env profile is provided", async () => {
    writeConfig({
      ...currentConfig,
      defaultProfile: "local",
    });

    const { loadConfig } = await importConfig();
    const config = loadConfig();

    expect(config.profileName).toBe("local");
    expect(config.relayName).toBe("local");
  });

  it("does not parse Kimi pass-through flags as the Proxy profile", async () => {
    writeConfig({
      ...currentConfig,
      defaultProfile: "local",
    });
    process.argv = ["node", "dev-anywhere", "kimi", "--profile", "kimi-session"];

    const { loadConfig } = await importConfig();
    const config = loadConfig();

    expect(config.profileName).toBe("local");
    expect(config.relayName).toBe("local");
  });

  it("lets serve --relay override the profile-bound relay", async () => {
    writeConfig(currentConfig);
    process.argv = ["node", "dev-anywhere", "--profile", "local", "serve", "start"];

    const { loadConfig } = await importConfig();
    const config = loadConfig({ relayName: "cloud" });

    expect(config.profileName).toBe("local");
    expect(config.relayName).toBe("cloud");
    expect(config.relayUrl).toBe("wss://cloud.example.com");
    expect(config).not.toHaveProperty("relayToken");
    expect(config.sources.relayName).toBe("cli");
  });

  it("lets RELAY_URL temporarily override the selected relay URL", async () => {
    writeConfig(currentConfig);
    process.env.RELAY_URL = "ws://override.local:3100";

    const { loadConfig } = await importConfig();
    const config = loadConfig();

    expect(config.relayName).toBe("cloud");
    expect(config.relayUrl).toBe("ws://override.local:3100");
    expect(config.sources.relayUrl).toBe("env");
  });

  it("supports an isolated env-only profile when RELAY_URL is explicit", async () => {
    writeConfig(currentConfig);
    process.argv = ["node", "dev-anywhere", "--profile", "quick-tunnel", "serve", "start"];
    process.env.RELAY_URL = "ws://127.0.0.1:43100";
    process.env.RELAY_PROXY_TOKEN = "quick-secret";

    const { loadConfig } = await importConfig();
    const config = loadConfig();

    expect(config.profileName).toBe("quick-tunnel");
    expect(config.relayName).toBe("environment");
    expect(config.relayUrl).toBe("ws://127.0.0.1:43100");
    expect(config.sources.relayName).toBe("env");
    expect(config.sources.relayUrl).toBe("env");
  });

  it("loads Agent CLI paths from top-level agentCli and lets env vars override them", async () => {
    writeConfig({
      ...currentConfig,
      agentCli: {
        claudeBin: "/file/bin/claude",
        codexBin: "/file/bin/codex",
        kimiBin: "/file/bin/kimi",
        cursorBin: "/file/bin/agent",
      },
    });
    process.env.CLAUDE_BIN = "/env/bin/claude";
    process.env.KIMI_BIN = "/env/bin/kimi";

    const { buildProviderEnv, loadConfig } = await importConfig();
    const config = loadConfig();
    const providerEnv = buildProviderEnv(config, { PATH: "/usr/bin" });

    expect(config.claudeBin).toBe("/env/bin/claude");
    expect(config.codexBin).toBe("/file/bin/codex");
    expect(config.kimiBin).toBe("/env/bin/kimi");
    expect(config.cursorBin).toBe("/file/bin/agent");
    expect(config.sources.claudeBin).toBe("env");
    expect(config.sources.codexBin).toBe("file");
    expect(config.sources.kimiBin).toBe("env");
    expect(config.sources.cursorBin).toBe("file");
    expect(providerEnv.CLAUDE_BIN).toBe("/env/bin/claude");
    expect(providerEnv.CODEX_BIN).toBe("/file/bin/codex");
    expect(providerEnv.KIMI_BIN).toBe("/env/bin/kimi");
    expect(providerEnv.CURSOR_BIN).toBe("/file/bin/agent");
    expect(config.agentCliSuggestions.claude).toEqual(["/env/bin/claude", "/file/bin/claude"]);
    expect(config.agentCliSuggestions.codex).toEqual(["/file/bin/codex"]);
    expect(config.agentCliSuggestions.kimi).toEqual(["/env/bin/kimi", "/file/bin/kimi"]);
    expect(config.agentCliSuggestions.cursor).toEqual(["/file/bin/agent"]);
  });

  it("persists Kimi CLI paths and history into top-level agentCli config", async () => {
    writeConfig(currentConfig);

    const { loadConfig, saveAgentCliPath } = await importConfig();
    saveAgentCliPath("kimi", "/opt/kimi/v1/kimi");
    saveAgentCliPath("kimi", "/opt/kimi/v2/kimi");

    const configFile = JSON.parse(
      readFileSync(join(homeDir, ".dev-anywhere", "config.json"), "utf8"),
    );
    expect(configFile.agentCli.kimiBin).toBe("/opt/kimi/v2/kimi");
    expect(configFile.agentCli.kimiBinHistory).toEqual(["/opt/kimi/v2/kimi", "/opt/kimi/v1/kimi"]);

    const config = loadConfig();
    expect(config.kimiBin).toBe("/opt/kimi/v2/kimi");
    expect(config.sources.kimiBin).toBe("file");
    expect(config.agentCliSuggestions.kimi).toEqual(["/opt/kimi/v2/kimi", "/opt/kimi/v1/kimi"]);
  });

  it("persists Cursor CLI paths and history into top-level agentCli config", async () => {
    writeConfig(currentConfig);

    const { loadConfig, saveAgentCliPath } = await importConfig();
    saveAgentCliPath("cursor", "/opt/cursor/v1/agent");
    saveAgentCliPath("cursor", "/opt/cursor/v2/agent");

    const configFile = JSON.parse(
      readFileSync(join(homeDir, ".dev-anywhere", "config.json"), "utf8"),
    );
    expect(configFile.agentCli.cursorBin).toBe("/opt/cursor/v2/agent");
    expect(configFile.agentCli.cursorBinHistory).toEqual([
      "/opt/cursor/v2/agent",
      "/opt/cursor/v1/agent",
    ]);

    const config = loadConfig();
    expect(config.cursorBin).toBe("/opt/cursor/v2/agent");
    expect(config.sources.cursorBin).toBe("file");
    expect(config.agentCliSuggestions.cursor).toEqual([
      "/opt/cursor/v2/agent",
      "/opt/cursor/v1/agent",
    ]);
  });

  it("persists Agent CLI paths into top-level agentCli config", async () => {
    writeConfig(currentConfig);

    const { loadConfig, saveAgentCliPath } = await importConfig();
    saveAgentCliPath("claude", "/home/dev/.local/bin/claude");

    const configFile = JSON.parse(
      readFileSync(join(homeDir, ".dev-anywhere", "config.json"), "utf8"),
    );

    expect(configFile.agentCli.claudeBin).toBe("/home/dev/.local/bin/claude");

    const config = loadConfig();
    expect(config.claudeBin).toBe("/home/dev/.local/bin/claude");
    expect(config.sources.claudeBin).toBe("file");
    expect(config.agentCliSuggestions.claude).toEqual(["/home/dev/.local/bin/claude"]);
  });

  it("keeps user-entered Agent CLI paths as future suggestions", async () => {
    writeConfig(currentConfig);

    const { loadConfig, saveAgentCliPath } = await importConfig();
    saveAgentCliPath("claude", "/opt/claude/v1/claude");
    saveAgentCliPath("claude", "/opt/claude/v2/claude");

    const config = loadConfig();
    expect(config.claudeBin).toBe("/opt/claude/v2/claude");
    expect(config.agentCliSuggestions.claude).toEqual([
      "/opt/claude/v2/claude",
      "/opt/claude/v1/claude",
    ]);
  });

  it("rejects the legacy envs/defaultEnv config shape", async () => {
    writeConfig({
      defaultEnv: "local",
      envs: {
        local: { relayUrl: "ws://localhost:3100" },
      },
    });

    const { loadConfig } = await importConfig();

    // 新版 zod 校验在错误里同时给出多个 issue：缺 profiles/relays + 未识别的 defaultEnv/envs。
    expect(() => loadConfig()).toThrow(/profiles:.*expected record/);
    expect(() => loadConfig()).toThrow(/Unrecognized keys.*defaultEnv.*envs/);
  });

  it("rejects logLevel with an invalid value", async () => {
    writeConfig({
      ...currentConfig,
      logLevel: "verbose",
    });

    const { loadConfig } = await importConfig();

    expect(() => loadConfig()).toThrow(/logLevel:/);
  });

  it("throws a clear error for unknown relay names", async () => {
    writeConfig(currentConfig);

    const { loadConfig } = await importConfig();

    expect(() => loadConfig({ relayName: "staging" })).toThrow(
      'Unknown relay "staging". Available relays: cloud, local',
    );
  });
});
