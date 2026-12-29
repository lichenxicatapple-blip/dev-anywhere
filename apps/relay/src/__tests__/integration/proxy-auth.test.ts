import { once } from "node:events";
import { describe, it, expect, afterEach } from "vitest";
import { WebSocket } from "ws";
import {
  ProxyUpgradeBootstrapResponseSchema,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayCloseCode,
} from "@dev-anywhere/shared";
import { createLogger } from "@dev-anywhere/shared/logger";
import { createRelayServer, type RelayServer } from "#src/server.js";
import { getPort, waitForMessageType, waitForOpen } from "../helpers.js";
import { browser, pairProxy, post } from "../identity-helpers.js";

const logger = createLogger({ name: "test", silent: true });

describe("device admission and revocation", () => {
  let relay: RelayServer;
  let origin: string;
  const sockets: WebSocket[] = [];

  async function start(clientToken?: string, proxyToken?: string) {
    relay = createRelayServer({ logger, clientToken, proxyToken });
    relay.httpServer.listen(0, "127.0.0.1");
    await once(relay.httpServer, "listening");
    origin = "http://127.0.0.1:" + getPort(relay);
  }

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await relay.close();
  });

  async function open(path: string, headers: Record<string, string> = {}) {
    const ws = new WebSocket(origin.replace("http:", "ws:") + path, { headers });
    sockets.push(ws);
    await waitForOpen(ws);
    return ws;
  }

  function register(ws: WebSocket, proxyId: string) {
    ws.send(
      JSON.stringify({
        type: "proxy_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        proxyId,
        proxyVersion: "0.21.1",
        subagentVersions: [1],
      }),
    );
  }

  it.each([
    ["admin", undefined],
    [undefined, "old"],
    ["admin", "old"],
  ])(
    "requires device credentials when configured with client=%s or proxy=%s",
    async (clientToken, proxyToken) => {
      await start(clientToken, proxyToken);
      const health = await fetch(origin + "/health");
      expect(health.headers.get("cache-control")).toBe("no-store");
      expect(await health.json()).toMatchObject({
        networkId: expect.any(String),
        auth: {
          deviceAuthEnabled: true,
          deviceAuthRequired: true,
          clientTokenRequired: true,
          hasEnrolledDevices: false,
        },
      });
      const headers = { authorization: "Bearer old" };
      expect((await fetch(origin + "/api/admin/client-token", { headers })).status).toBe(404);
      expect((await post(origin, "/auth/legacy-proxy-token", { enabled: true })).status).toBe(404);
      expect((await fetch(origin + "/api/proxy-upgrade-bootstrap", { headers })).status).toBe(401);
      for (const path of ["/client", "/voice/asr", "/voice/realtime", "/proxy", "/proxy-stream"]) {
        await expect(
          open(path + "?token=" + (path.startsWith("/proxy") ? "old" : "admin")),
        ).rejects.toThrow(/401/);
        await expect(open(path)).rejects.toThrow(/401/);
      }
      for (const path of [
        "/api/auth/client",
        "/api/devices",
        "/api/remote-desktop-streams/unused",
        "/api/device-preview-streams/unused",
      ]) {
        expect(
          (await fetch(origin + path, { headers: { authorization: "Bearer admin" } })).status,
        ).toBe(401);
      }
      await expect(browser(origin, "old")).rejects.toThrow(/invalid_client_token/);
    },
  );

  it("keeps the unconfigured development stack open but reserves enrolled identifiers", async () => {
    await start();
    expect((await fetch(origin + "/api/auth/client")).status).toBe(204);
    await open("/client");
    await open("/voice/asr");
    const proxy = await open("/proxy");
    const registered = waitForMessageType(proxy, "proxy_register_response");
    register(proxy, "migrate");
    expect(JSON.parse(await registered)).toMatchObject({ crossProxySubagents: false });
    const approval = await browser(origin);
    const closed = once(proxy, "close");
    const device = await pairProxy(origin, approval, "migrate");
    expect((await closed)[0]).toBe(4406);
    const signed = await open("/proxy", { "x-proxy-ticket": await device.ticket() });
    const ready = waitForMessageType(signed, "proxy_register_response");
    register(signed, "migrate");
    expect(JSON.parse(await ready)).toMatchObject({ crossProxySubagents: true });
    const anonymous = await open("/proxy");
    register(anonymous, "migrate");
    expect((await once(anonymous, "close"))[0]).toBe(4406);
    expect(relay.registry.isProxyOnline("migrate")).toBe(true);
    await post(origin, "/devices/" + device.deviceId + "/revoke", {}, { cookie: approval.cookie });
    const blocked = await open("/proxy");
    register(blocked, "migrate");
    expect((await once(blocked, "close"))[0]).toBe(4406);
    expect(relay.registry.hasProxy("migrate")).toBe(false);
  });

  it("checks origin for every session-bound socket, kicks all tabs and leaves other devices connected", async () => {
    await start("admin");
    const user = await browser(origin, "admin");
    const operator = await browser(origin, "admin");
    const survivor = await open("/client", { cookie: operator.cookie, origin });
    const headers = { origin, cookie: user.cookie };
    const waiting = [];
    for (const path of ["/client", "/client", "/voice/asr", "/voice/realtime"]) {
      await expect(open(path, { cookie: user.cookie })).rejects.toThrow(/403/);
      await expect(open(path, { ...headers, origin: "https://elsewhere.test" })).rejects.toThrow(
        /403/,
      );
      const ws = await open(path, headers);
      waiting.push(Promise.all([waitForMessageType(ws, "relay_client_kicked"), once(ws, "close")]));
    }
    const path = "/devices/" + user.deviceId + "/revoke";
    const csrf = await post(
      origin,
      path,
      {},
      { cookie: operator.cookie, origin: "https://elsewhere.test" },
    );
    expect(csrf.status).toBe(403);
    const response = await post(origin, path, {}, { cookie: operator.cookie });
    expect(await response.json()).toEqual({
      status: "revoked",
      revoked: true,
      deviceId: user.deviceId,
    });
    for (const [message, [code, reason]] of await Promise.all(waiting)) {
      expect(JSON.parse(message)).toMatchObject({ reason: "auth_revoked" });
      expect([code, String(reason)]).toEqual([RelayCloseCode.CLIENT_KICKED, "auth_revoked"]);
    }
    expect(survivor.readyState).toBe(WebSocket.OPEN);
    expect((await fetch(origin + "/api/auth/client", { headers })).status).toBe(401);
    await expect(open("/client", headers)).rejects.toThrow(/401/);
    await expect(browser(origin, "admin", user.key)).rejects.toThrow(/device_revoked/);
    const loggedOut = once(survivor, "close");
    const otherSession = await browser(origin, undefined, operator.key);
    expect(
      (await post(origin, "/auth/client/logout", {}, { cookie: otherSession.cookie })).status,
    ).toBe(204);
    const [logoutCode, logoutReason] = await loggedOut;
    expect([logoutCode, String(logoutReason)]).toEqual([4401, "logged_out"]);
    expect(
      (await fetch(origin + "/api/devices", { headers: { cookie: operator.cookie } })).status,
    ).toBe(401);
  });

  it("spends tickets once, binds both WebSockets to the assigned proxyId and revokes in-flight admission", async () => {
    await start("admin");
    const user = await browser(origin, "admin");
    const device = await pairProxy(origin, user, "desk");
    const fresh = async () => ({ "x-proxy-ticket": await device.ticket() });
    const bootstrap = await fresh();
    const response = await fetch(origin + "/api/proxy-upgrade-bootstrap", { headers: bootstrap });
    expect(ProxyUpgradeBootstrapResponseSchema.safeParse(await response.json()).success).toBe(true);
    await expect(open("/proxy", bootstrap)).rejects.toThrow(/401/);
    const wrong = await open("/proxy", await fresh());
    register(wrong, "other");
    expect((await once(wrong, "close"))[0]).toBe(4406);
    const main = await fresh();
    const proxy = await open("/proxy", main);
    await expect(open("/proxy-stream", main)).rejects.toThrow(/401/);
    const ready = waitForMessageType(proxy, "proxy_register_response");
    register(proxy, "desk");
    const { connectionId } = JSON.parse(await ready);
    const streamTicket = async (id: string) => ({ "x-proxy-ticket": await device.ticket(id) });
    await expect(open("/proxy-stream", await fresh())).rejects.toThrow(/401/);
    await expect(open("/proxy", await streamTicket(connectionId))).rejects.toThrow(/401/);
    const stale = await open("/proxy-stream", await streamTicket("previous-connection"));
    stale.send(
      JSON.stringify({ type: "device_preview_stream_register", proxyId: "desk", connectionId }),
    );
    expect((await once(stale, "close"))[0]).toBe(4406);
    const stream = await open("/proxy-stream", await streamTicket(connectionId));
    const streaming = waitForMessageType(stream, "device_preview_stream_register_response");
    stream.send(
      JSON.stringify({ type: "device_preview_stream_register", proxyId: "desk", connectionId }),
    );
    expect(JSON.parse(await streaming)).toMatchObject({ success: true });
    const another = await pairProxy(origin, user, "another");
    const mismatch = await open("/proxy-stream", {
      "x-proxy-ticket": await another.ticket(connectionId),
    });
    mismatch.send(
      JSON.stringify({ type: "device_preview_stream_register", proxyId: "desk", connectionId }),
    );
    expect((await once(mismatch, "close"))[0]).toBe(4406);
    const devices = await fetch(origin + "/api/devices", { headers: { cookie: user.cookie } });
    expect(await devices.json()).toMatchObject({
      currentDeviceId: user.deviceId,
      devices: expect.arrayContaining([
        expect.objectContaining({ deviceId: device.deviceId, online: true, version: "0.21.1" }),
      ]),
    });
    const inFlight = await open("/proxy", await fresh());
    const unused = await fresh();
    const closing = [proxy, stream, inFlight].map((ws) => once(ws, "close"));
    const result = await post(
      origin,
      "/devices/" + device.deviceId + "/revoke",
      {},
      { cookie: user.cookie },
    );
    expect(result.status).toBe(200);
    expect(relay.registry.hasProxy("desk")).toBe(false);
    for (const [code, reason] of await Promise.all(closing))
      expect([code, String(reason)]).toEqual([4406, "auth_revoked"]);
    await expect(open("/proxy", unused)).rejects.toThrow(/401/);
    await expect(device.ticket()).rejects.toThrow(/403.*device_revoked/);
    expect((await device.pair.claim()).status).toBe(403);
    const replacement = await pairProxy(origin, user, "desk");
    expect(replacement.deviceId).not.toBe(device.deviceId);
  });
});
