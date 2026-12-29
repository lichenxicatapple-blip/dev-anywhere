import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { RelayCloseCode, RelayProtocolRejectReason } from "@dev-anywhere/shared";
import { E2eeRelay } from "#src/e2ee.js";
import { DeviceAdmission, type AuthenticatedSocket } from "#src/identity/admission.js";
import { RelayRegistry } from "#src/registry.js";
import { RemoteDesktopBridge } from "#src/remote-desktop-bridge.js";

function keys() {
  const format = { format: "der", type: "spki" } as const;
  return {
    ed25519PublicKey: generateKeyPairSync("ed25519").publicKey.export(format).toString("base64url"),
    x25519PublicKey: generateKeyPairSync("x25519").publicKey.export(format).toString("base64url"),
  };
}

function socket(deviceId?: string) {
  return {
    readyState: WebSocket.OPEN,
    authDeviceId: deviceId,
    authEpoch: 1,
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as AuthenticatedSocket;
}

describe("Relay binding policy", () => {
  let auth: DeviceAdmission;
  let registry: RelayRegistry;
  let desktop: RemoteDesktopBridge;
  let relay: E2eeRelay;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("RELAY_REQUIRE_DEVICE_AUTH", undefined);
    auth = new DeviceAdmission({});
    registry = new RelayRegistry();
    desktop = new RemoteDesktopBridge(registry);
    relay = new E2eeRelay(registry, auth, desktop);
  });
  afterEach(() => {
    desktop.dispose();
    auth.close();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
  function pair() {
    const clientKeys = keys(),
      proxyKeys = keys();
    const browser = auth.store.createClientSession({ ...clientKeys, deviceName: "viewer" }, true);
    const machine = auth.store.bindProxy(
      {
        ...proxyKeys,
        networkId: auth.store.networkId,
        pairId: "pair",
        serverNonce: "nonce",
        status: "approved",
        requestedProxyId: "p",
        deviceName: "workspace",
        osName: "macOS",
        expiresAt: Date.now() + 60000,
      },
      "workspace",
    );
    const proxy = socket(machine.deviceId);
    const client = Object.assign(socket(browser.deviceId), { clientId: "tab" });
    registry.registerProxy("p", proxy, "test");
    const bind = () => {
      const bindingId = registry.bindClientById("tab", "p", client)!;
      return { bindingId, selection: relay.selection(client, "p", bindingId) };
    };
    return { bind, client, proxy, browser, machine, proxyKeys };
  }
  it("expires an idle handshake and cancels the previous deadline on reselection", () => {
    const { client, proxy, bind, machine, proxyKeys } = pair();
    const first = bind();
    expect(first.selection).toMatchObject({
      e2eeRequired: true,
      peerDevice: { ...proxyKeys, deviceId: machine.deviceId, authEpoch: 1 },
    });
    vi.advanceTimersByTime(9000);
    const second = bind();
    expect(second.bindingId).not.toBe(first.bindingId);
    vi.advanceTimersByTime(3000);
    expect(client.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(9000);
    expect(client.close).toHaveBeenCalledWith(
      RelayCloseCode.CLIENT_PROTOCOL_REJECTED,
      RelayProtocolRejectReason.E2EE_FAILED,
    );
    expect(proxy.send).toHaveBeenCalledTimes(2);
    for (const { bindingId } of [first, second])
      expect(proxy.send).toHaveBeenCalledWith(
        JSON.stringify({ type: "e2ee_close", proxyId: "p", bindingId }),
      );
  });
  it.each(["anonymous", "epoch", "role", "revoked", "missing agreement key"])(
    "rejects a %s identity at selection even in open development",
    (fault) => {
      const { client, proxy, bind, browser, machine } = pair();
      switch (fault) {
        case "anonymous":
          client.authDeviceId = undefined;
          break;
        case "epoch":
          proxy.authEpoch = 2;
          break;
        case "role":
          client.authDeviceId = machine.deviceId;
          break;
        case "revoked":
          auth.store.revoke(browser.deviceId);
          break;
        case "missing agreement key":
          client.authDeviceId = auth.store.createClientSession(
            { ed25519PublicKey: keys().ed25519PublicKey, deviceName: "legacy" },
            true,
          ).deviceId;
          break;
      }
      expect(bind().selection).toBeUndefined();
      expect(client.close).toHaveBeenCalledWith(
        RelayCloseCode.CLIENT_PROTOCOL_REJECTED,
        RelayProtocolRejectReason.E2EE_FAILED,
      );
      expect(proxy.send).not.toHaveBeenCalled();
    },
  );
  it("retains the encrypted policy while the paired Proxy is offline", () => {
    const { client, proxy, bind } = pair();
    expect(bind().selection?.e2eeRequired).toBe(true);
    relay.disconnected(proxy);
    registry.transitionProxy("p", "online", "offline");
    expect(relay.protectedClient(client)).toBe(true);
    vi.advanceTimersByTime(20000);
    expect(client.close).not.toHaveBeenCalled();
  });
});
