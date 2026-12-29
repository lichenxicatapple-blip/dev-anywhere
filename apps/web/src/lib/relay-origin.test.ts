// @vitest-environment node

import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "vite";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllEnvs());

it.each(["http", "https"])(
  "keeps the browser origin on %s Relay requests and upgrades",
  async (scheme) => {
    const configPath = fileURLToPath(new URL("../../vite.config.ts", import.meta.url));
    // Only load the config. Any readable fixture suffices for the two TLS buffers.
    const fixture = scheme === "https" ? fileURLToPath(new URL(import.meta.url)) : undefined;
    vi.stubEnv("DEV_ANYWHERE_WEB_HTTPS_KEY", fixture);
    vi.stubEnv("DEV_ANYWHERE_WEB_HTTPS_CERT", fixture);
    vi.stubEnv("DEV_ANYWHERE_WEB_RELAY_TARGET", "http://relay.example:3100");
    const result = await loadConfigFromFile({ command: "serve", mode: "development" }, configPath);
    const proxies = result?.config.server?.proxy;
    for (const path of ["/api", "/client", "/voice"]) {
      expect(proxies?.[path]).toMatchObject({
        changeOrigin: false,
        headers: { "x-forwarded-proto": scheme },
        ...(path === "/api" ? {} : { ws: true }),
      });
    }
  },
);
