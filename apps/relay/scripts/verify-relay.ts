/**
 * End-to-end relay verification script.
 *
 * Usage:
 *   pnpm --filter @dev-anywhere/relay exec tsx scripts/verify-relay.ts [relay-url]
 *
 * Authenticated relay:
 *   RELAY_CLIENT_TOKEN=... \
 *     pnpm --filter @dev-anywhere/relay exec tsx scripts/verify-relay.ts wss://dev-anywhere.example.com
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { RELAY_VERSION } from "../src/version.js";
import { browser, pairProxy, post, read } from "../src/__tests__/identity-helpers.js";
import {
  acceptE2ee,
  BrowserE2ee,
  MESSAGE_ENVELOPE_VERSION,
  RELAY_CONTROL_PROTOCOL_VERSION,
  type E2eeChannel,
  type E2eeVerifiedInit,
} from "@dev-anywhere/shared";

const RELAY_URL = process.argv[2] ?? "ws://localhost:3100";
function waitMessage<T>(ws: WebSocket, type: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error("Timed out waiting for " + type)), 10_000);
    function cleanup() {
      clearTimeout(timer);
      ws.off("message", receive);
      ws.off("close", closed);
    }
    function fail(error: Error) {
      cleanup();
      reject(error);
    }
    function closed() {
      fail(new Error("Disconnected waiting for " + type));
    }
    function receive(data: WebSocket.RawData) {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "relay_error") fail(new Error("Relay error: " + msg.code));
        if (msg.type !== type) return;
        cleanup();
        resolve(msg);
      } catch {
        fail(new Error("Invalid Relay frame"));
      }
    }
    ws.on("message", receive);
    ws.once("close", closed);
  });
}

async function verify(): Promise<void> {
  const url = new URL(RELAY_URL);
  if (
    !["http:", "https:", "ws:", "wss:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/(?:proxy|client)?$/.test(url.pathname)
  ) {
    throw new Error("Supply a Relay origin without credentials or query parameters");
  }
  const relayBaseUrl = url.origin.replace(/^http/, "ws");
  const healthUrl = relayBaseUrl.replace(/^ws/, "http");
  const proxyId = "verify-" + randomUUID();
  let admin: Awaited<ReturnType<typeof browser>> | undefined;
  let deviceId: string | undefined;
  console.log(`Verifying relay at ${relayBaseUrl}\n`);
  const passed: string[] = [];
  let proxy: WebSocket | null = null;
  let client: WebSocket | null = null;

  try {
    // 1. Health check (HTTP)
    const options = { redirect: "error" as const, signal: AbortSignal.timeout(15_000) };
    const health = await read<{
      auth: { deviceAuthEnabled: boolean; deviceAuthRequired: boolean };
    }>(await fetch(healthUrl + "/health", options));
    assert(health.auth.deviceAuthEnabled);
    passed.push("health check");

    // Use real browser and Proxy identities even on an open development Relay.
    const password = health.auth.deviceAuthRequired ? process.env.RELAY_CLIENT_TOKEN : undefined;
    if (health.auth.deviceAuthRequired && !password)
      throw new Error("Set RELAY_CLIENT_TOKEN to enroll the verification browser");
    admin = await browser(healthUrl, password);
    const device = await pairProxy(healthUrl, admin, proxyId);
    deviceId = device.deviceId;
    proxy = new WebSocket(relayBaseUrl + "/proxy", {
      headers: { "x-proxy-ticket": await device.ticket() },
      handshakeTimeout: 10_000,
    });
    await once(proxy, "open");
    const proxyRegistered = waitMessage(proxy, "proxy_register_response");
    proxy.send(
      JSON.stringify({
        type: "proxy_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        proxyId,
        proxyVersion: RELAY_VERSION,
      }),
    );
    await proxyRegistered;
    passed.push("proxy register");

    // 3. Connect a client and request the proxy list.
    const adminSession = admin;
    let proxyChannel: E2eeChannel | undefined;
    let resolveProxyChannel!: (channel: E2eeChannel) => void;
    const proxyChannelReady = new Promise<E2eeChannel>((resolve) => {
      resolveProxyChannel = resolve;
    });
    const proxyInbound: Record<string, unknown>[] = [];
    proxy.on("message", (raw, binary) => {
      if (binary) {
        if (!proxyChannel) return;
        void proxyChannel.open(new Uint8Array(raw as Buffer)).then(({ payload }) => {
          if (typeof payload === "string") proxyInbound.push(JSON.parse(payload));
        });
        return;
      }
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type === "e2ee_init") {
        void acceptE2ee(
          msg as unknown as E2eeVerifiedInit,
          { networkId: adminSession.networkId, proxyId, deviceId: device.deviceId },
          (text) => device.key.sign(text),
        ).then(({ ack, channel }) => {
          proxyChannel = channel;
          proxy?.send(JSON.stringify(ack));
          resolveProxyChannel(channel);
        });
      }
    });

    const clientSocket = new WebSocket(relayBaseUrl + "/client", {
      headers: { cookie: admin.cookie, origin: healthUrl },
      handshakeTimeout: 10_000,
    });
    client = clientSocket;
    const clientInbound: Record<string, unknown>[] = [];
    const secureClient = new BrowserE2ee({
      device: {
        deviceId: admin.deviceId,
        networkId: admin.networkId,
        required: health.auth.deviceAuthRequired,
      },
      signer: async () => async (text) => adminSession.key.sign(text),
      write: (data) => clientSocket.send(data),
      fail: () => clientSocket.close(4402, "e2ee_failed"),
      deliver: (data) => {
        if (typeof data === "string") clientInbound.push(JSON.parse(data));
      },
    });
    clientSocket.on("message", (raw, binary) => {
      secureClient.receive(binary ? new Uint8Array(raw as Buffer) : raw.toString());
    });
    clientSocket.on("close", () => secureClient.destroy());
    const waitDelivered = async <T>(list: Record<string, unknown>[], type: string): Promise<T> => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const idx = list.findIndex((item) => item.type === type);
        if (idx !== -1) return list.splice(idx, 1)[0] as unknown as T;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("Timed out waiting for " + type);
    };

    await once(clientSocket, "open");
    assert(
      secureClient.send(
        JSON.stringify({
          type: "client_register",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          clientId: "verify-" + randomUUID(),
          browserName: "verify-script",
          osName: process.platform,
          deviceKind: "desktop",
        }),
      ),
    );
    await waitDelivered(clientInbound, "client_register_response");
    assert(secureClient.send(JSON.stringify({ type: "proxy_list_request" })));
    assert(
      (
        await waitDelivered<{ proxies: { proxyId: string }[] }>(
          clientInbound,
          "proxy_list_response",
        )
      ).proxies.some((item) => item.proxyId === proxyId),
      "Proxy not found in list",
    );
    passed.push("proxy list");

    // 4. Select the registered proxy (completing E2EE handshake).
    assert(secureClient.send(JSON.stringify({ type: "proxy_select", proxyId })));
    assert(
      (await waitDelivered<{ success: boolean }>(clientInbound, "proxy_select_response")).success,
    );
    const establishedProxyChannel = await proxyChannelReady;
    passed.push("proxy select");

    // 5. Client -> relay -> proxy (encrypted).
    assert(
      secureClient.send(
        JSON.stringify({
          type: "user_input",
          seq: 1,
          sessionId: "verify-session",
          timestamp: Date.now(),
          source: "client",
          version: MESSAGE_ENVELOPE_VERSION,
          payload: { text: "hello from client" },
        }),
      ),
    );
    const fromClient = await waitDelivered<{ type: string; payload: { text: string } }>(
      proxyInbound,
      "user_input",
    );
    assert.equal(fromClient.payload.text, "hello from client");
    passed.push("client -> proxy routing");

    // 6. Proxy -> relay -> client (encrypted).
    proxy.send(
      await establishedProxyChannel.seal(
        JSON.stringify({
          type: "assistant_message",
          seq: 1,
          sessionId: "verify-session",
          timestamp: Date.now(),
          source: "proxy",
          version: MESSAGE_ENVELOPE_VERSION,
          payload: {
            turnId: "verify-turn",
            revision: 1,
            text: "hello from proxy",
            status: "completed",
          },
        }),
      ),
    );
    const fromProxy = await waitDelivered<{ type: string; payload: { text: string } }>(
      clientInbound,
      "assistant_message",
    );
    assert.equal(fromProxy.payload.text, "hello from proxy");
    passed.push("proxy -> client routing");

    // 7. Status check
    const status = await read<{ proxyCount: number }>(
      await fetch(healthUrl + "/api/status", {
        headers: { cookie: admin.cookie },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      }),
    );
    assert(status.proxyCount >= 1);
    passed.push("status endpoint");
  } finally {
    proxy?.close();
    client?.close();
    if (admin) {
      const headers = { cookie: admin.cookie };
      try {
        if (deviceId)
          await read(await post(healthUrl, "/devices/" + deviceId + "/revoke", {}, headers));
      } finally {
        assert.equal((await post(healthUrl, "/auth/client/logout", {}, headers)).status, 204);
      }
    }
  }

  console.log(`\n=== ALL PASSED (${passed.length}/${passed.length}) ===`);
  passed.forEach((p) => console.log(`  + ${p}`));
}

verify().catch((e) => {
  console.error(`\nFAILED: ${e.message}`);
  process.exit(1);
});
