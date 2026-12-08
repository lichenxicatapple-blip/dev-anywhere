import { describe, it, expect, beforeEach, vi } from "vitest";
import { RelayRegistry } from "#src/registry.js";
import { WebSocket } from "ws";

// 创建模拟 WebSocket 对象用于测试
function createMockWs(readyState: number = WebSocket.OPEN): WebSocket {
  return {
    readyState,
    close: vi.fn(),
    terminate: vi.fn(),
    send: vi.fn(),
  } as unknown as WebSocket;
}

function registerProxy(
  registry: RelayRegistry,
  proxyId: string,
  ws: WebSocket,
  name?: string,
): "new" | "reconnected" {
  return registry.registerProxy(proxyId, ws, "0.9.0", name);
}

function bindingIdentity(ws: WebSocket): { boundProxyId?: string; bindingId?: string } {
  return ws as WebSocket & { boundProxyId?: string; bindingId?: string };
}

describe("RelayRegistry", () => {
  let registry: RelayRegistry;

  beforeEach(() => {
    registry = new RelayRegistry();
  });

  describe("proxy registration", () => {
    it("preserves reported OS offline and replaces it with each new registration", () => {
      registry.registerProxy("p1", createMockWs(), "0.9.5", "Workstation", "Windows");
      registry.transitionProxy("p1", "online", "offline");
      expect(registry.listProxiesWithName()).toEqual([
        { proxyId: "p1", name: "Workstation", osName: "Windows", version: "0.9.5", online: false },
      ]);
      registry.registerProxy("p1", createMockWs(), "0.9.5", "Workstation", "Linux");
      expect(registry.listProxiesWithName()[0]?.osName).toBe("Linux");
      registry.registerProxy("p1", createMockWs(), "0.9.4", "Workstation");
      expect(registry.listProxiesWithName()[0]).not.toHaveProperty("osName");
    });

    it("registerProxy returns 'new' for first registration", () => {
      const ws = createMockWs();
      const status = registerProxy(registry, "p1", ws);
      expect(status).toBe("new");
      expect(registry.getProxy("p1")).toBe(ws);
    });

    it("registerProxy returns 'reconnected' for re-registration", () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      registerProxy(registry, "p1", ws1);
      const status = registerProxy(registry, "p1", ws2);
      expect(status).toBe("reconnected");
      expect(registry.getProxy("p1")).toBe(ws2);
    });

    it("registerProxy terminates existing open connection on re-register", () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      registerProxy(registry, "p1", ws1);
      registerProxy(registry, "p1", ws2);
      expect(ws1.terminate).toHaveBeenCalled();
    });

    it("unregisterProxy removes proxy and cleans up", () => {
      const ws = createMockWs();
      registerProxy(registry, "p1", ws);
      registry.unregisterProxy("p1");
      expect(registry.getProxy("p1")).toBeUndefined();
    });

    it("unregisterProxy unbinds all clients bound to that proxy", () => {
      const proxyWs = createMockWs();
      const client1 = createMockWs();
      const client2 = createMockWs();

      registerProxy(registry, "p1", proxyWs);
      registry.bindClientById("c1", "p1", client1);
      registry.bindClientById("c2", "p1", client2);

      registry.unregisterProxy("p1");

      expect(registry.getClientBinding("c1")).toBeUndefined();
      expect(registry.getClientBinding("c2")).toBeUndefined();
    });

    it("listProxies returns all registered proxyIds", () => {
      registerProxy(registry, "p1", createMockWs());
      registerProxy(registry, "p2", createMockWs());
      const list = registry.listProxies();
      expect(list).toContain("p1");
      expect(list).toContain("p2");
      expect(list).toHaveLength(2);
    });
  });

  describe("isProxyOnline", () => {
    it("returns true when proxy ws is open", () => {
      registerProxy(registry, "p1", createMockWs(WebSocket.OPEN));
      expect(registry.isProxyOnline("p1")).toBe(true);
    });

    it("returns false when proxy is offline", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.transitionProxy("p1", "online", "offline");
      expect(registry.isProxyOnline("p1")).toBe(false);
    });

    it("returns false for unknown proxy", () => {
      expect(registry.isProxyOnline("unknown")).toBe(false);
    });
  });

  describe("proxy offline and reconnect", () => {
    it("transition online->offline clears ws but preserves entry + sessions for reconnect", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.addSessionToProxy("p1", "s1");

      registry.transitionProxy("p1", "online", "offline");

      expect(registry.getProxy("p1")).toBeUndefined();
      expect(registry.hasProxy("p1")).toBe(true);
      expect(registry.getSessionsForProxy("p1")).toContain("s1");
    });

    it("reconnect after offline restores state", () => {
      const ws1 = createMockWs();
      registerProxy(registry, "p1", ws1);
      registry.addSessionToProxy("p1", "s1");

      registry.transitionProxy("p1", "online", "offline");
      expect(registry.getProxy("p1")).toBeUndefined();

      const ws2 = createMockWs();
      const status = registerProxy(registry, "p1", ws2);
      expect(status).toBe("reconnected");
      expect(registry.getProxy("p1")).toBe(ws2);
      expect(registry.isProxyOnline("p1")).toBe(true);
    });

    it("atomically removes only an offline proxy and its client bindings", () => {
      const currentClient = createMockWs() as WebSocket & {
        boundProxyId?: string;
        bindingId?: string;
      };
      const staleTab = createMockWs() as WebSocket & {
        boundProxyId?: string;
        bindingId?: string;
      };
      currentClient.boundProxyId = "p1";
      currentClient.bindingId = "current-binding";
      staleTab.boundProxyId = "p1";
      staleTab.bindingId = "stale-binding";
      registerProxy(registry, "p1", createMockWs());
      registry.addSessionToProxy("p1", "s1");
      registry.addClientWs(currentClient, { clientId: "c1" });
      registry.addClientWs(staleTab, { clientId: "c1" });
      registry.bindClientById("c1", "p1", currentClient);
      registry.transitionProxy("p1", "online", "offline");

      expect(registry.removeOfflineProxy("p1")).toBe("removed");
      expect(registry.hasProxy("p1")).toBe(false);
      expect(registry.getSessionsForProxy("p1")).toEqual([]);
      expect(registry.getClientBinding("c1")).toBeUndefined();
      expect(currentClient.boundProxyId).toBeUndefined();
      expect(currentClient.bindingId).toBeUndefined();
      expect(staleTab.boundProxyId).toBeUndefined();
      expect(staleTab.bindingId).toBeUndefined();
    });

    it("refuses to remove an online-state proxy even when its socket is already unavailable", () => {
      registerProxy(registry, "p1", createMockWs(WebSocket.CLOSING));

      expect(registry.isProxyOnline("p1")).toBe(false);
      expect(registry.removeOfflineProxy("p1")).toBe("online");
      expect(registry.hasProxy("p1")).toBe(true);
      expect(registry.getProxyConnectionState("p1")).toBe("online");
    });

    it("reports an unknown proxy without mutating the registry", () => {
      registerProxy(registry, "p1", createMockWs());

      expect(registry.removeOfflineProxy("missing")).toBe("not_found");
      expect(registry.listProxies()).toEqual(["p1"]);
    });
  });

  describe("session tracking", () => {
    it("addSessionToProxy tracks sessionId in proxy session set", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.addSessionToProxy("p1", "s1");
      registry.addSessionToProxy("p1", "s2");

      const sessions = registry.getSessionsForProxy("p1");
      expect(sessions).toContain("s1");
      expect(sessions).toContain("s2");
    });

    it("setSessionsForProxy replaces stale session ids from a fresh sync", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.addSessionToProxy("p1", "stale");
      registry.addSessionToProxy("p1", "s1");

      registry.setSessionsForProxy("p1", ["s1", "s2"]);

      expect(registry.getSessionsForProxy("p1")).toEqual(["s1", "s2"]);
      expect(registry.getProxyForSession("stale")).toBeUndefined();
    });

    it("unregisterProxy cleans up sessions", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.addSessionToProxy("p1", "s1");
      registry.unregisterProxy("p1");
      expect(registry.getSessionsForProxy("p1")).toEqual([]);
    });
  });

  describe("client binding by id", () => {
    it("bindClientById and getClientBinding work correctly", () => {
      const ws = createMockWs();
      registerProxy(registry, "p1", createMockWs());
      const bindingId = registry.bindClientById("c1", "p1", ws);
      expect(bindingId).toEqual(expect.any(String));

      const binding = registry.getClientBinding("c1");
      expect(binding?.proxyId).toBe("p1");
      expect(binding?.bindingId).toBe(bindingId);
      expect(binding?.ws).toBe(ws);
      expect(bindingIdentity(ws)).toMatchObject({ boundProxyId: "p1", bindingId });
    });

    it("bindClientById returns undefined for unknown proxy", () => {
      const ws = createMockWs();
      expect(registry.bindClientById("c1", "unknown", ws)).toBeUndefined();
    });

    it("unbindClientById clears ws but preserves binding for reconnect", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.bindClientById("c1", "p1", createMockWs());
      registry.unbindClientById("c1");
      const binding = registry.getClientBinding("c1");
      expect(binding?.proxyId).toBe("p1");
      expect(binding?.ws).toBeNull();
    });

    it("restoreClientBinding moves authority and rotates the binding generation", () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      registerProxy(registry, "p1", createMockWs());
      const oldBindingId = registry.bindClientById("c1", "p1", ws1);

      const restored = registry.restoreClientBinding("c1", ws2);
      expect(restored).toMatchObject({ proxyId: "p1" });
      expect(restored?.bindingId).not.toBe(oldBindingId);
      expect(registry.getClientBinding("c1")?.ws).toBe(ws2);
      expect(bindingIdentity(ws1).boundProxyId).toBeUndefined();
      expect(bindingIdentity(ws1).bindingId).toBeUndefined();
      expect(bindingIdentity(ws2)).toMatchObject({
        boundProxyId: "p1",
        bindingId: restored?.bindingId,
      });
    });

    it("only lets the current client socket clear its binding", () => {
      const oldWs = createMockWs();
      const currentWs = createMockWs();
      registerProxy(registry, "p1", createMockWs());
      registry.bindClientById("c1", "p1", oldWs);
      registry.restoreClientBinding("c1", currentWs);

      expect(registry.unbindClientSocket("c1", oldWs)).toBe(false);
      expect(registry.getClientBinding("c1")?.ws).toBe(currentWs);

      expect(registry.unbindClientSocket("c1", currentWs)).toBe(true);
      expect(registry.getClientBinding("c1")?.ws).toBeNull();
      expect(bindingIdentity(currentWs).boundProxyId).toBeUndefined();
      expect(bindingIdentity(currentWs).bindingId).toBeUndefined();
    });

    it("accepts only the exact authoritative Preview scope", () => {
      const oldWs = createMockWs();
      const currentWs = createMockWs();
      registerProxy(registry, "p1", createMockWs());
      const oldBindingId = registry.bindClientById("c1", "p1", oldWs)!;
      const restored = registry.restoreClientBinding("c1", currentWs)!;

      expect(
        registry.isCurrentClientBinding("c1", oldWs, {
          proxyId: "p1",
          bindingId: oldBindingId,
        }),
      ).toBe(false);
      expect(
        registry.isCurrentClientBinding("c1", currentWs, {
          proxyId: "p1",
          bindingId: oldBindingId,
        }),
      ).toBe(false);
      expect(registry.isCurrentClientBinding("c1", currentWs, restored)).toBe(true);
    });

    it("rotates bindingId when selecting the same Proxy again", () => {
      const ws = createMockWs();
      registerProxy(registry, "p1", createMockWs());
      const first = registry.bindClientById("c1", "p1", ws)!;
      const second = registry.bindClientById("c1", "p1", ws)!;

      expect(second).not.toBe(first);
      expect(registry.isCurrentClientBinding("c1", ws, { proxyId: "p1", bindingId: first })).toBe(
        false,
      );
      expect(registry.isCurrentClientBinding("c1", ws, { proxyId: "p1", bindingId: second })).toBe(
        true,
      );
    });

    it("warms a tunnel once for all interested bindings and replays its endpoint to later clients", () => {
      const proxy = createMockWs();
      registerProxy(registry, "p1", proxy);
      const first = createMockWs(),
        second = createMockWs();
      registry.bindClientById("c1", "p1", first);
      const bindingId = registry.bindClientById("c2", "p1", second);
      registry.setFileTunnelPreference(first, "p1", true);
      const origin = "https://files.trycloudflare.com";
      registry.publishFileTunnelEndpoint("p1", origin);
      expect(second.send).not.toHaveBeenCalled();
      registry.setFileTunnelPreference(second, "p1", true);
      expect(JSON.parse(vi.mocked(second.send).mock.calls[0]![0] as string)).toMatchObject({
        type: "remote_file_tunnel_endpoint",
        origin,
        scope: { proxyId: "p1", bindingId },
      });
      registry.unbindClientSocket("c1", first);
      expect(proxy.send).toHaveBeenCalledTimes(1);
      const replacement = createMockWs();
      registerProxy(registry, "p1", replacement);
      registry.syncFileTunnelDemand("p1");
      registry.setFileTunnelPreference(second, "p1", false);
      expect(
        vi.mocked(replacement.send).mock.calls.map(([raw]) => JSON.parse(raw as string).enabled),
      ).toEqual([true, false]);
    });

    it("getClientsForProxy includes clientId-bound clients", () => {
      const proxyWs = createMockWs();
      const clientWs = createMockWs();
      registerProxy(registry, "p1", proxyWs);
      registry.bindClientById("c1", "p1", clientWs);

      const clients = registry.getClientsForProxy("p1");
      expect(clients).toContain(clientWs);
    });
  });

  describe("countClients", () => {
    it("returns total bound clients", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.bindClientById("c1", "p1", createMockWs());
      registry.bindClientById("c2", "p1", createMockWs());
      expect(registry.countClients()).toBe(2);
    });

    it("excludes bindings whose ws has been unbound (clientId binding kept for reconnect)", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.bindClientById("c1", "p1", createMockWs());
      registry.bindClientById("c2", "p1", createMockWs());
      registry.unbindClientById("c1");
      expect(registry.countClients()).toBe(1);
    });

    it("excludes bindings whose ws is no longer OPEN", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.bindClientById("c1", "p1", createMockWs(WebSocket.CLOSED));
      registry.bindClientById("c2", "p1", createMockWs());
      expect(registry.countClients()).toBe(1);
    });
  });

  describe("getProxyDetail", () => {
    it("returns undefined for unknown proxy", () => {
      expect(registry.getProxyDetail("unknown")).toBeUndefined();
    });

    it("returns detail for online proxy with sessions", () => {
      const ws = createMockWs();
      registerProxy(registry, "p1", ws, "MacBook");
      registry.addSessionToProxy("p1", "s1");
      registry.addSessionToProxy("p1", "s2");

      const detail = registry.getProxyDetail("p1");
      expect(detail?.proxyId).toBe("p1");
      expect(detail?.name).toBe("MacBook");
      expect(detail?.online).toBe(true);
      expect(detail?.sessions).toContain("s1");
      expect(detail?.sessions).toContain("s2");
      expect(detail?.disconnectedAt).toBeNull();
    });

    it("returns detail for offline proxy with disconnectedAt timestamp", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.transitionProxy("p1", "online", "offline");

      const detail = registry.getProxyDetail("p1");
      expect(detail?.online).toBe(false);
      // disconnectedAt 必须是接近 Date.now() 的合理时间戳（不是 0 / 远古值 / NaN）
      expect(detail?.disconnectedAt).toBeGreaterThan(Date.now() - 5_000);
    });

    it("omits name field when proxy has no name", () => {
      registerProxy(registry, "p1", createMockWs());
      const detail = registry.getProxyDetail("p1");
      expect(detail && "name" in detail).toBe(false);
    });
  });

  describe("getClientDetails", () => {
    it("returns empty array when no clients bound", () => {
      expect(registry.getClientDetails()).toEqual([]);
    });

    it("returns all client bindings with online status", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.bindClientById("c1", "p1", createMockWs(WebSocket.OPEN));
      registry.bindClientById("c2", "p1", createMockWs(WebSocket.OPEN));

      const details = registry.getClientDetails();
      expect(details).toHaveLength(2);
      expect(details[0]).toEqual({
        clientId: "c1",
        proxyId: "p1",
        online: true,
        connectionState: "bound",
      });
      expect(details[1]).toEqual({
        clientId: "c2",
        proxyId: "p1",
        online: true,
        connectionState: "bound",
      });
    });

    it("shows offline status for unbound clients", () => {
      registerProxy(registry, "p1", createMockWs());
      registry.bindClientById("c1", "p1", createMockWs());
      registry.unbindClientById("c1");

      const details = registry.getClientDetails();
      expect(details).toHaveLength(1);
      expect(details[0].online).toBe(false);
    });
  });

  describe("connected client details", () => {
    it("lists registered connected clients including metadata and current marker", () => {
      const clientWs = createMockWs();
      registry.addClientWs(clientWs, {
        connectedAt: 1760000000000,
        userAgent: "Safari",
        platform: "MacIntel",
        maxTouchPoints: 5,
        browserName: "Safari",
        osName: "iPad",
        deviceKind: "tablet",
        remoteAddress: "127.0.0.1",
      });
      registry.updateConnectedClientId(clientWs, "c1");
      registerProxy(registry, "p1", createMockWs());
      registry.bindClientById("c1", "p1", clientWs);

      expect(registry.getConnectedClientDetails("c1")).toEqual([
        {
          clientId: "c1",
          proxyId: "p1",
          connectedAt: 1760000000000,
          current: true,
          userAgent: "Safari",
          platform: "MacIntel",
          maxTouchPoints: 5,
          browserName: "Safari",
          osName: "iPad",
          deviceKind: "tablet",
          remoteAddress: "127.0.0.1",
        },
      ]);
    });

    it("does not list unregistered or closed client sockets", () => {
      registry.addClientWs(createMockWs());
      registry.addClientWs(createMockWs(WebSocket.CLOSED), { clientId: "closed-client" });

      expect(registry.getConnectedClientDetails()).toEqual([]);
    });

    it("does not list registered client sockets without a device descriptor", () => {
      registry.addClientWs(createMockWs(), { clientId: "missing-descriptor-client" });

      expect(registry.getConnectedClientDetails()).toEqual([]);
    });

    it("returns open sockets for a connected client id", () => {
      const clientWs = createMockWs();
      registry.addClientWs(clientWs, { clientId: "c1" });
      registry.addClientWs(createMockWs(WebSocket.CLOSED), { clientId: "c1" });

      expect(registry.getConnectedClientSockets("c1")).toEqual([clientWs]);
    });
  });

  describe("state transitions", () => {
    describe("proxy connection state", () => {
      it("getProxyConnectionState returns 'online' after registration", () => {
        registerProxy(registry, "p1", createMockWs());
        expect(registry.getProxyConnectionState("p1")).toBe("online");
      });

      it("getProxyConnectionState returns 'offline' after transitionProxy to offline", () => {
        registerProxy(registry, "p1", createMockWs());
        registry.transitionProxy("p1", "online", "offline");
        expect(registry.getProxyConnectionState("p1")).toBe("offline");
      });

      it("getProxyConnectionState returns undefined for unknown proxy", () => {
        expect(registry.getProxyConnectionState("unknown")).toBeUndefined();
      });

      it("transitionProxy online->offline succeeds", () => {
        registerProxy(registry, "p1", createMockWs());
        registry.transitionProxy("p1", "online", "offline");
        expect(registry.getProxyConnectionState("p1")).toBe("offline");
      });

      it("transitionProxy offline->online succeeds", () => {
        registerProxy(registry, "p1", createMockWs());
        registry.transitionProxy("p1", "online", "offline");
        registry.transitionProxy("p1", "offline", "online");
        expect(registry.getProxyConnectionState("p1")).toBe("online");
      });

      it("transitionProxy online->online throws (same state)", () => {
        registerProxy(registry, "p1", createMockWs());
        expect(() => registry.transitionProxy("p1", "online", "online")).toThrow();
      });

      it("transitionProxy offline->offline throws (same state)", () => {
        registerProxy(registry, "p1", createMockWs());
        registry.transitionProxy("p1", "online", "offline");
        expect(() => registry.transitionProxy("p1", "offline", "offline")).toThrow();
      });

      it("transitionProxy throws for unknown proxy", () => {
        expect(() => registry.transitionProxy("unknown", "online", "offline")).toThrow();
      });

      it("transitionProxy throws on from-state mismatch", () => {
        registerProxy(registry, "p1", createMockWs());
        expect(() => registry.transitionProxy("p1", "offline", "online")).toThrow();
      });

      it("transitionProxy to offline sets ws to null and disconnectedAt", () => {
        registerProxy(registry, "p1", createMockWs());
        registry.transitionProxy("p1", "online", "offline");
        expect(registry.getProxy("p1")).toBeUndefined();
        expect(registry.isProxyOnline("p1")).toBe(false);
      });

      it("reconnect sets connectionState back to online", () => {
        registerProxy(registry, "p1", createMockWs());
        registry.transitionProxy("p1", "online", "offline");
        const ws2 = createMockWs();
        registerProxy(registry, "p1", ws2);
        expect(registry.getProxyConnectionState("p1")).toBe("online");
      });
    });

    describe("client connection state", () => {
      it("getClientConnectionState returns 'bound' after bindClientById", () => {
        registerProxy(registry, "p1", createMockWs());
        registry.bindClientById("c1", "p1", createMockWs());
        expect(registry.getClientConnectionState("c1")).toBe("bound");
      });

      it("getClientConnectionState returns undefined for unknown client", () => {
        expect(registry.getClientConnectionState("unknown")).toBeUndefined();
      });
    });

    describe("connectionState in detail APIs", () => {
      it("getProxyDetail includes connectionState field", () => {
        registerProxy(registry, "p1", createMockWs());
        const detail = registry.getProxyDetail("p1");
        expect(detail!.connectionState).toBe("online");

        registry.transitionProxy("p1", "online", "offline");
        const detailOffline = registry.getProxyDetail("p1");
        expect(detailOffline!.connectionState).toBe("offline");
      });

      it("getClientDetails includes connectionState field", () => {
        registerProxy(registry, "p1", createMockWs());
        registry.bindClientById("c1", "p1", createMockWs());

        const details = registry.getClientDetails();
        expect(details[0].connectionState).toBe("bound");
      });

      it("listProxiesWithName online field derives from connectionState", () => {
        registerProxy(registry, "p1", createMockWs());
        let list = registry.listProxiesWithName();
        expect(list[0].online).toBe(true);

        registry.transitionProxy("p1", "online", "offline");
        list = registry.listProxiesWithName();
        expect(list[0].online).toBe(false);
      });

      it("isProxyOnline reads from connectionState", () => {
        registerProxy(registry, "p1", createMockWs());
        expect(registry.isProxyOnline("p1")).toBe(true);

        registry.transitionProxy("p1", "online", "offline");
        expect(registry.isProxyOnline("p1")).toBe(false);
      });
    });
  });
});
