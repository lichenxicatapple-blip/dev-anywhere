import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { createRelayServer, type RelayServer } from "#src/server.js";
import { createLogger } from "@dev-anywhere/shared/logger";
import { getPort } from "../helpers.js";

const logger = createLogger({ name: "test", silent: true });

import { browser } from "../identity-helpers.js";

describe("/api/status, /api/proxies, /api/clients auth", () => {
  let relay: RelayServer;
  let port: number;

  async function start(opts: { clientToken?: string }): Promise<void> {
    relay = createRelayServer({
      port: 0,
      heartbeatInterval: 60000,
      logger,
      ...opts,
    });
    await new Promise<void>((resolve) => {
      relay.httpServer.listen(0, "127.0.0.1", resolve);
    });
    port = getPort(relay);
  }

  async function get(path: string, token?: string): Promise<Response> {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    return await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  }

  afterEach(async () => {
    await relay.close();
  });

  describe("dev mode (no authentication)", () => {
    beforeEach(() => start({}));

    it("公开放行 status/proxies/clients", async () => {
      for (const path of ["/api/status", "/api/proxies", "/api/clients"]) {
        const res = await get(path);
        expect(res.status, path).toBe(200);
      }
    });
  });

  describe("public-relay mode (device authentication)", () => {
    beforeEach(() => start({ clientToken: "client-secret" }));

    it("无 token 时拒绝 status/proxies/clients", async () => {
      for (const path of ["/api/status", "/api/proxies", "/api/clients"]) {
        const res = await get(path);
        expect(res.status, path).toBe(401);
        const body = (await res.json()) as { error?: string };
        expect(body.error, path).toBe("device_session_required");
      }
    });

    it("旧 Bearer 被拒绝 status/proxies/clients", async () => {
      for (const path of ["/api/status", "/api/proxies", "/api/clients"]) {
        const res = await get(path, "client-secret");
        expect(res.status, path).toBe(401);
      }
    });

    it("有效浏览器设备 Cookie 允许 status/proxies/clients", async () => {
      const origin = "http://127.0.0.1:" + port;
      const { cookie } = await browser(origin, "client-secret");
      for (const path of ["/api/status", "/api/proxies", "/api/clients"]) {
        const res = await fetch(origin + path, { headers: { cookie } });
        expect(res.status, path).toBe(200);
      }
    });
  });
});
