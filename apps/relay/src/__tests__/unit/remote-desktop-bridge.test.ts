import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { RelayRegistry } from "#src/registry.js";
import { RemoteDesktopBridge } from "#src/remote-desktop-bridge.js";
import {
  RelayControlSchema,
  type RelayControlMessage,
  type RemoteDesktopAction,
} from "@dev-anywhere/shared";

function socket() {
  const messages: RelayControlMessage[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send: (s: string) => messages.push(RelayControlSchema.parse(JSON.parse(s))),
    terminate: vi.fn(),
  } as unknown as WebSocket;
  return { ws, messages };
}

function fixture() {
  const registry = new RelayRegistry();
  const bridge = new RemoteDesktopBridge(registry, "test-token");
  const proxy = socket();
  registry.registerProxy("p", proxy.ws, "0.19.5");
  bridge.register("p", proxy.ws, "connection", [1]);
  const client = (id: string) => {
    const { ws, messages } = socket();
    const bindingId = registry.bindClientById(id, "p", ws);
    if (!bindingId) throw new Error("missing test binding");
    const scope = { proxyId: "p", bindingId };
    function request(action: RemoteDesktopAction, requestId: string) {
      bridge.fromClient(id, ws, { type: "remote_desktop_request", requestId, scope, action }, true);
    }
    const login = () => {
      request({ kind: "auth", username: "demo", password: "only-here", quality: "auto" }, "auth");
      const sent = proxy.messages.at(-1);
      if (sent?.type !== "remote_desktop_command") throw Error("missing command");
      return () =>
        bridge.fromProxy(proxy.ws, {
          type: "remote_desktop_result",
          requestId: sent.requestId,
          scope,
          clientId: id,
          result: {
            kind: "authorized",
            leaseId: "lease" + id,
            controller: true,
            grantEpoch: 1,
            utf8: false,
            resumable: false,
          },
        });
    };
    return { ws, messages, request, login };
  };
  return { registry, bridge, proxy, client };
}
describe("desktop binding cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("revokes only this unfinished authentication and rejects late success", () => {
    const f = fixture(),
      a = f.client("a"),
      b = f.client("b");
    const late = a.login();
    b.request({ kind: "cancel_auth" }, "other");
    expect(f.proxy.messages).toHaveLength(1);
    a.request({ kind: "cancel_auth" }, "cancel");
    expect(f.proxy.messages.at(-1)).toMatchObject({ type: "remote_desktop_revoke", clientId: "a" });
    late();
    expect(a.messages).toMatchObject([
      { requestId: "auth", result: { kind: "error", code: "disconnected" } },
      { requestId: "cancel", result: { kind: "ok" } },
    ]);
    a.request({ kind: "relay", leaseId: "leasea" }, "attempt");
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "expired" } });
    f.bridge.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("expires an unacknowledged proof once, including when a new binding arrives late", async () => {
    const f = fixture(),
      a = f.client("a");
    const late = a.login();
    await vi.advanceTimersByTimeAsync(20001);
    expect(f.proxy.messages.at(-1)).toMatchObject({ type: "remote_desktop_revoke", clientId: "a" });
    expect(a.messages.at(-1)).toMatchObject({ result: { code: "timeout" } });
    const rebound = f.client("a");
    late();
    expect(rebound.messages).toHaveLength(0);
    expect(f.proxy.messages.filter((m) => m.type === "remote_desktop_revoke")).toHaveLength(1);
    f.bridge.dispose();
  });
  it("cancels an issued media offer on rebind and does not forward obsolete events", () => {
    const f = fixture(),
      a = f.client("a");
    a.login()();
    a.request({ kind: "relay", leaseId: "leasea" }, "offer");
    expect(a.messages.at(-1)).toMatchObject({ result: { kind: "relay" } });
    const old = f.registry.getClientBinding("a")!.bindingId;
    const again = f.client("a");
    expect(f.proxy.messages.at(-1)).toMatchObject({
      type: "remote_desktop_revoke",
      scope: { bindingId: old },
    });
    f.bridge.fromProxy(f.proxy.ws, {
      type: "remote_desktop_event",
      scope: { proxyId: "p", bindingId: old },
      leaseId: "leasea",
      event: { kind: "closed", code: "locked" },
    });
    expect(again.messages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    f.bridge.dispose();
  });
});
