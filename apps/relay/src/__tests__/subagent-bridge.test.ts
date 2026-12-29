import { describe, it, expect, vi } from "vitest";
import { WebSocket } from "ws";
import type { ControlMessage, RelayControlMessage, SubagentSnapshot } from "@dev-anywhere/shared";
import { RelayRegistry } from "../registry.js";
import { SubagentBridge } from "../subagent-bridge.js";

const root = {
  id: "parent",
  kind: "agent",
  mode: "json",
  state: "idle",
  provider: "claude",
  cwd: "/project",
  instanceId: "p1",
} as const;
const child = {
  ...root,
  id: "child",
  instanceId: "relationship",
  parentSessionId: root.id,
  parentProxyId: "A",
};
const relation = {
  sessionId: child.id,
  relationId: child.instanceId,
  parentSessionId: root.id,
  parentInstanceId: root.instanceId,
  requestId: "create1",
};
const snapshot: SubagentSnapshot = { relation, status: "ready", state: "idle", revision: 1 };
const request: ControlMessage<"agent_subagent_request"> = {
  type: "agent_subagent_request",
  connectionId: "ca",
  rpcId: "rpc",
  targetProxyId: "B",
  operation: {
    kind: "create",
    relation,
    provider: "claude",
    permission: "default",
    parent: { name: "Lead", mode: "json", revision: 1 },
    cwd: "/project",
  },
};
type Sessions = ControlMessage<"session_sync">["sessions"];
function setup(trusted = true) {
  const registry = new RelayRegistry();
  const bridge = new SubagentBridge(registry, () => trusted);
  function attach(id: string, connectionId: string, initial: Sessions, supported = true) {
    const send = vi.fn<(data: string) => void>();
    const ws = {
      readyState: WebSocket.OPEN,
      send,
      close: vi.fn(),
      terminate: vi.fn(),
    } as unknown as WebSocket;
    registry.registerProxy(id, ws, "0.21.0");
    bridge.register(id, ws, connectionId, supported);
    function sync(sessions: Sessions, seq: number, generation = connectionId) {
      if (
        !bridge.sync(id, ws, {
          type: "session_sync",
          connectionId: generation,
          syncSeq: seq,
          sessions,
        })
      )
        return false;
      registry.setSessionsForProxy(
        id,
        sessions.map((s) => s.id),
      );
      return true;
    }
    sync(initial, 1);
    return {
      ws,
      sync,
      send,
      last: () => JSON.parse(send.mock.lastCall![0]),
      handle: (msg: RelayControlMessage) => bridge.handle(id, ws, msg),
    };
  }
  const a = attach("A", "ca", [root]);
  const b = attach("B", "cb", []);
  const finish = (rpcId: string, syncSeq = 2) =>
    b.handle({
      type: "agent_subagent_result",
      connectionId: "cb",
      rpcId,
      result: { kind: "snapshot", child: snapshot, syncSeq },
    });
  return { a, b, registry, bridge, finish, attach };
}

describe("current socket route barrier", () => {
  it("does not leak a target even for a close or discovery on an untrusted relay", () => {
    const { a, b } = setup(false);
    expect(a.last().peers).toEqual([expect.objectContaining({ proxyId: "A" })]);
    for (const targetProxyId of ["unknown", "B"])
      for (const operation of [
        { kind: "targets" },
        { kind: "close", relation, force: true, reason: "closed" },
        request.operation,
      ] as const) {
        a.handle({ ...request, targetProxyId, operation });
        expect(a.last().result.code).toBe("cross_proxy_untrusted_relay");
      }
    b.handle({
      type: "agent_subagent_child_update",
      connectionId: "cb",
      peerProxyId: "A",
      child: snapshot,
    });
    expect(a.last().type).toBe("agent_subagent_response");
    expect(b.last().type).toBe("agent_subagent_peers");
  });

  it("recognizes old peers without accepting stale or unscoped routes from a capable proxy", () => {
    const { a, b, attach, bridge } = setup();
    attach("C", "cc", [], false);
    expect(a.last().peers).toContainEqual(
      expect.objectContaining({ proxyId: "C", supported: false }),
    );
    a.handle({ ...request, targetProxyId: "C" });
    expect(a.last().result.code).toBe("unsupported");
    expect(bridge.sync("B", b.ws, { type: "session_sync", sessions: [child] })).toBe(false);
    expect(b.sync([child], 1)).toBe(false);
    expect(b.sync([child], 2, "old")).toBe(false);
    expect(b.sync([child], 2)).toBe(true);
  });

  it.each(["missing", "old", "foreign", "ambiguous", "parent", "instance"])(
    "rejects %s routes",
    (reason) => {
      const { a, b, finish, attach } = setup();
      if (reason === "old") b.sync([child], 2);
      a.handle(request);
      const { rpcId } = b.last();
      if (reason !== "missing" && reason !== "old")
        b.sync([reason === "foreign" ? { ...child, parentProxyId: "other" } : child], 2);
      if (reason === "ambiguous") attach("C", "cc", [child]);
      if (reason === "parent" || reason === "instance")
        a.sync(reason === "parent" ? [] : [{ ...root, instanceId: "p2" }], 2);
      finish(rpcId);
      expect(a.last().result).toMatchObject({ code: "route_unconfirmed", retryable: true });
    },
  );

  it("blocks forged results and ignores replies from replaced sockets", () => {
    const { a, b, bridge, finish, attach } = setup();
    a.handle(request);
    const { rpcId } = b.last();
    a.handle({
      type: "agent_subagent_result",
      connectionId: "ca",
      rpcId,
      result: { kind: "routed" },
    });
    expect(a.last().type).toBe("agent_subagent_peers");
    b.handle({
      type: "agent_subagent_result",
      connectionId: "cb",
      rpcId,
      result: { kind: "routed" },
    });
    expect(a.last().result.code).toBe("route_unconfirmed");
    a.handle(request);
    const rpc = b.last().rpcId;
    bridge.disconnect(b.ws);
    expect(a.send.mock.calls.map(([data]) => JSON.parse(data))).toContainEqual(
      expect.objectContaining({
        result: { kind: "error", code: "proxy_offline", retryable: true },
      }),
    );
    attach("B", "next", [child]);
    a.send.mockClear();
    finish(rpc);
    expect(a.send).not.toHaveBeenCalled();
  });

  it("only forwards updates about published ready children, or a tombstone after removal", () => {
    const { a, b } = setup();
    const update = {
      type: "agent_subagent_child_update",
      connectionId: "cb",
      peerProxyId: "A",
      child: snapshot,
    } as const;
    a.send.mockClear();
    b.handle(update);
    expect(a.send).not.toHaveBeenCalled();
    b.sync([child], 2);
    b.handle(update);
    expect(a.last()).toMatchObject({ connectionId: "ca", peerProxyId: "B", child: snapshot });
    b.sync([], 3);
    b.handle({
      ...update,
      child: {
        ...snapshot,
        status: "closed",
        state: "terminated",
        revision: 2,
        closeReason: "user_terminated",
      },
    });
    expect(a.last().child.status).toBe("closed");
  });
});
