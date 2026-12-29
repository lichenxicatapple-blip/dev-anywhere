import { once } from "node:events";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { RELAY_CONTROL_PROTOCOL_VERSION, RelayCloseCode } from "@dev-anywhere/shared";
import { createLogger } from "@dev-anywhere/shared/logger";
import { createRelayServer, type RelayServer } from "#src/server.js";
import { getPort, waitForMessage, waitForMessageType, waitForOpen } from "../helpers.js";
import { browser, pairProxy } from "../identity-helpers.js";

const logger = createLogger({ name: "preview-admission", silent: true });
const password = "private-preview-test";
let relay: RelayServer;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await relay?.close();
});

async function setup() {
  relay = createRelayServer({
    logger,
    webAssetDir: false,
    clientToken: password,
    previewOrigins: ["http://127.0.0.1:0"],
  });
  const internal = relay.previewServer!;
  internal.listen(0, "127.0.0.1");
  relay.httpServer.listen(0, "127.0.0.1");
  await Promise.all([once(relay.httpServer, "listening"), once(internal, "listening")]);
  const origin = "http://127.0.0.1:" + getPort(relay);
  const owner = await browser(origin, password);
  const paired = await pairProxy(origin, owner, "machine");
  const { proxyId } = paired;
  function socket(ticket?: string, path = "/proxy-preview") {
    const ws = new WebSocket(origin.replace("http:", "ws:") + path, {
      headers: ticket ? { "x-proxy-ticket": ticket } : {},
    });
    sockets.push(ws);
    return ws;
  }
  async function main() {
    const ws = socket(await paired.ticket(), "/proxy");
    await waitForOpen(ws);
    const response = waitForMessageType(ws, "proxy_register_response");
    ws.send(
      JSON.stringify({
        type: "proxy_register",
        proxyId,
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        proxyVersion: "0.21.1",
      }),
    );
    const { connectionId } = JSON.parse(await response) as { connectionId: string };
    return { ws, connectionId };
  }
  async function register(connectionId: string) {
    const ws = socket(await paired.ticket(connectionId));
    await waitForOpen(ws);
    const capability = waitForMessage(ws);
    ws.send(JSON.stringify({ type: "register", proxyId, connectionId }));
    expect(JSON.parse(await capability)).toMatchObject({
      type: "capability",
      enabled: true,
      mode: "port",
    });
    return ws;
  }
  function open(previewId: string) {
    return fetch(origin + "/api/preview/open", {
      method: "POST",
      body: JSON.stringify({ proxyId, previewId }),
      headers: { "content-type": "application/json", origin, cookie: owner.cookie },
    });
  }
  return { socket, main, paired, proxyId, register, open };
}

describe("signed /proxy-preview admission", () => {
  it("requires a fresh stream ticket, a matching registration and the online control connection", async () => {
    const { socket, main, paired, proxyId } = await setup();
    const denied = async (ticket?: string) => {
      const [error] = await once(socket(ticket), "error");
      expect(error.message).toContain("401");
    };
    await denied();
    await denied(await paired.ticket());
    await denied(await paired.ticket("offline"));
    const { connectionId } = await main();
    await denied(await paired.ticket("wrong-generation"));
    const ticket = await paired.ticket(connectionId);
    const stream = socket(ticket);
    await waitForOpen(stream);
    expect(stream.extensions).toBe("");
    await denied(ticket);
    const closed = once(stream, "close");
    stream.send(JSON.stringify({ type: "register", proxyId, connectionId: "wrong-generation" }));
    expect((await closed)[0]).toBe(RelayCloseCode.PROXY_AUTH_REVOKED);
    const pending = await paired.ticket(connectionId);
    await main();
    await denied(pending);
  });

  it("refuses external entry paths, drops superseded leases, and cleans up graceful disconnects", async () => {
    const { main, register, open } = await setup();
    const initial = await main();
    const a = await register(initial.connectionId);
    async function acquire(ws: WebSocket, entryPath: string) {
      const response = waitForMessage(ws);
      ws.send(
        JSON.stringify({ type: "acquire", requestId: "attempt", previewId: "site", entryPath }),
      );
      return JSON.parse(await response);
    }
    for (const path of ["//evil.test", "/\\evil.test", "/.././/evil.test"]) {
      expect(await acquire(a, path)).toMatchObject({ type: "refused" });
    }
    expect(await acquire(a, "/index.html")).toMatchObject({ type: "leased" });
    expect((await open("site")).status).toBe(200);
    const replaced = once(a, "close");
    const next = await main();
    await replaced;
    expect((await open("site")).status).toBe(404);
    const b = await register(next.connectionId);
    expect(await acquire(b, "/index.html")).toMatchObject({ type: "leased" });
    const closed = once(b, "close");
    next.ws.send(JSON.stringify({ type: "proxy_disconnect", proxyId: "machine" }));
    await closed;
    expect((await open("site")).status).toBe(404);
  });
});
