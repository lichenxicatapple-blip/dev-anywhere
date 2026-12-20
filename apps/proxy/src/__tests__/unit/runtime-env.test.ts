import { describe, expect, it } from "vitest";
import { loadProxyRuntimeEnv } from "../../common/runtime-env.js";

describe("loadProxyRuntimeEnv", () => {
  it("returns all-undefined / falsy defaults for an empty env", () => {
    const env = loadProxyRuntimeEnv({});
    expect(env).toEqual({
      relayUrl: undefined,
      relayProxyToken: undefined,
      hookPort: undefined,
      autoUpdateRetryInitialMs: undefined,
      keepAwakeOnAc: undefined,
      isCI: false,
      claudeBin: undefined,
      codexBin: undefined,
      kimiBin: undefined,
      cursorBin: undefined,
      logLevel: undefined,
      isVitest: false,
    });
  });

  it("trims empty strings to undefined", () => {
    const env = loadProxyRuntimeEnv({
      RELAY_URL: "",
      CLAUDE_BIN: "",
      KIMI_BIN: "",
    });
    expect(env.relayUrl).toBeUndefined();
    expect(env.claudeBin).toBeUndefined();
    expect(env.kimiBin).toBeUndefined();
  });

  it("reads CURSOR_BIN", () => {
    expect(loadProxyRuntimeEnv({ CURSOR_BIN: "/home/dev/.local/bin/agent" }).cursorBin).toBe(
      "/home/dev/.local/bin/agent",
    );
  });

  it("parses HOOK_PORT and rejects out-of-range values", () => {
    expect(loadProxyRuntimeEnv({ DEV_ANYWHERE_HOOK_PORT: "8000" }).hookPort).toBe(8000);
    expect(() => loadProxyRuntimeEnv({ DEV_ANYWHERE_HOOK_PORT: "0" })).toThrow(/TCP port/);
    expect(() => loadProxyRuntimeEnv({ DEV_ANYWHERE_HOOK_PORT: "70000" })).toThrow(/TCP port/);
    expect(() => loadProxyRuntimeEnv({ DEV_ANYWHERE_HOOK_PORT: "abc" })).toThrow(/TCP port/);
  });

  it("validates LOG_LEVEL against the allowed set", () => {
    expect(loadProxyRuntimeEnv({ LOG_LEVEL: "debug" }).logLevel).toBe("debug");
    expect(loadProxyRuntimeEnv({ LOG_LEVEL: "silent" }).logLevel).toBe("silent");
    expect(() => loadProxyRuntimeEnv({ LOG_LEVEL: "verbose" })).toThrow(/LOG_LEVEL/);
  });

  it("parses the update retry interval and rejects unsafe timer values", () => {
    expect(
      loadProxyRuntimeEnv({ DEV_ANYWHERE_AUTO_UPDATE_RETRY_INITIAL_MS: "10000" })
        .autoUpdateRetryInitialMs,
    ).toBe(10000);
    for (const value of ["0", "-1", "1.5", "NaN", "Infinity", "2147483648"]) {
      expect(() =>
        loadProxyRuntimeEnv({ DEV_ANYWHERE_AUTO_UPDATE_RETRY_INITIAL_MS: value }),
      ).toThrow(/DEV_ANYWHERE_AUTO_UPDATE_RETRY_INITIAL_MS/);
    }
  });

  it("flags VITEST as truthy whenever the var is set", () => {
    expect(loadProxyRuntimeEnv({ VITEST: "true" }).isVitest).toBe(true);
    expect(loadProxyRuntimeEnv({ VITEST: "1" }).isVitest).toBe(true);
    expect(loadProxyRuntimeEnv({ VITEST: "" }).isVitest).toBe(false);
  });

  it.each([
    ["0", false],
    [" false ", false],
    ["1", true],
    ["TRUE", true],
    ["", "invalid"],
    ["no", "invalid"],
  ])("parses the AC policy %j without breaking CLI startup", (raw, value) => {
    expect(loadProxyRuntimeEnv({ DEV_ANYWHERE_KEEP_AWAKE_ON_AC: raw }).keepAwakeOnAc).toBe(value);
  });
});
