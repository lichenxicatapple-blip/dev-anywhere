import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProxyProtocolAdmissionDirection } from "@dev-anywhere/shared";
import { createLogger } from "@dev-anywhere/shared/logger";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import { identityPath, relayTarget, saveIdentity } from "#src/common/device-identity.js";
import { localApprover } from "#src/common/local-pairing.js";
import { pairDevice } from "#src/common/pair-device.js";
import {
  createRelayUpgradeBootstrapMonitor,
  fetchRelayUpgradeBootstrap,
} from "#src/relay-upgrade-bootstrap.js";
import { RelayConnection, RelayConnectionState } from "#src/serve/relay-connection.js";

const logger = createLogger({ name: "paired-upgrade-test", silent: true });
const password = "test-enrollment";
let root: string;
let relay: RelayServer | undefined;
let conn: RelayConnection | undefined;

async function start(port = 0) {
  relay = createRelayServer({
    logger,
    clientToken: password,
    dataDir: join(root, "relay"),
    webAssetDir: false,
  });
  relay.httpServer.listen(port, "127.0.0.1");
  await once(relay.httpServer, "listening");
  const address = relay.httpServer.address();
  if (!address || typeof address === "string") throw new Error("No Relay port");
  return { port: address.port, relayUrl: "ws://127.0.0.1:" + address.port };
}

afterEach(async () => {
  conn?.close();
  conn = undefined;
  await relay?.close();
  relay = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("device credentials across reconnects", () => {
  it("preserves the upgrade probe across Relay replacement and blocks revoked credentials even on startup", async () => {
    root = mkdtempSync(join(tmpdir(), "da-paired-upgrade-"));
    const { port, relayUrl } = await start();
    const admin = await localApprover(relayUrl, password);
    const identity = await pairDevice({
      relayUrl,
      deviceName: "CI",
      osName: process.platform,
      timeoutMs: 5000,
      onPending: admin.approve,
    });
    const proxyIdPath = join(root, "proxy-id");
    saveIdentity(proxyIdPath, identity);
    const first = new RelayConnection(relayUrl, { proxyIdPath });
    conn = first;
    const probe = { relayUrl, getTicket: (signal?: AbortSignal) => first.bootstrapTicket(signal) };
    const version = (await fetchRelayUpgradeBootstrap(probe))?.relayVersion;
    expect(version).toBeTruthy();
    await relay!.close();
    const onAdmission = vi.fn();
    // A pooled socket can reset during replacement. Exercise the actual
    // bootstrap monitor and its retry path before opening the control socket.
    const monitor = createRelayUpgradeBootstrapMonitor({
      ...probe,
      logger,
      onAdmission,
      retryInitialMs: 25,
      retryMaxMs: 50,
    });
    try {
      monitor.request();
      await start(port);
      await vi.waitFor(() =>
        expect(onAdmission).toHaveBeenCalledWith(
          expect.objectContaining({
            direction: ProxyProtocolAdmissionDirection.COMPATIBLE,
            relayVersion: version,
          }),
        ),
      );
    } finally {
      monitor.dispose();
    }
    first.connect();
    await vi.waitFor(() => expect(first.getStatus().connected).toBe(true));
    await admin.revoke(identity.deviceId);
    await vi.waitFor(() => expect(first.getStatus().authBlocked).toBe(true));
    first.close();

    const restarted = new RelayConnection(relayUrl, { proxyIdPath });
    conn = restarted;
    const dropped = vi.fn();
    restarted.on("envelope_dropped", dropped);
    restarted.sendRaw("queued-before-denial");
    restarted.connect();
    await vi.waitFor(() => expect(restarted.getStatus().authBlocked).toBe(true));
    restarted.sendRaw("while-revoked");
    restarted.applyProtocolAdmission(ProxyProtocolAdmissionDirection.COMPATIBLE);
    restarted.connect();
    expect(
      restarted.reloadAuth({
        relayKey: relayTarget("wss://other.example").relayKey,
        proxyId: identity.proxyId,
      }),
    ).toBe(false);
    expect(restarted.getStatus()).toMatchObject({
      connectionState: RelayConnectionState.BLOCKED_REMOTE,
      connected: false,
      reconnectAttempt: 0,
      queueDepth: 0,
    });
    expect(dropped.mock.calls).toEqual([["queued-before-denial"], ["while-revoked"]]);
    expect(relay!.registry.listProxies()).toEqual([]);
  });

  it("does not downgrade to an anonymous connection when a private key file is corrupt", async () => {
    root = mkdtempSync(join(tmpdir(), "da-invalid-identity-"));
    const { relayUrl } = await start();
    const admin = await localApprover(relayUrl, password);
    const identity = await pairDevice({
      relayUrl,
      deviceName: "Machine",
      osName: process.platform,
      timeoutMs: 5000,
      onPending: admin.approve,
    });
    const proxyIdPath = join(root, "proxy-id");
    saveIdentity(proxyIdPath, identity);
    writeFileSync(
      identityPath(root, relayUrl),
      JSON.stringify({ ...identity, ed25519PrivateKey: "invalid" }),
    );
    const upgrade = vi.fn();
    relay!.httpServer.on("upgrade", upgrade);
    conn = new RelayConnection(relayUrl, { proxyIdPath });
    conn.connect();
    expect(conn.getStatus().authBlocked).toBe(true);
    expect(upgrade).not.toHaveBeenCalled();
    await expect(conn.bootstrapTicket()).rejects.toThrow(/Invalid device identity/);
  });
});
