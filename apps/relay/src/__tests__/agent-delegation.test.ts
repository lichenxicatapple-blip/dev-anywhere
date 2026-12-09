import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { ControlMessage } from "@dev-anywhere/shared";
import { RelayRegistry } from "../registry.js";
import { AgentDelegation } from "../agent-delegation.js";

function proxySocket(readyState: WebSocket["readyState"] = WebSocket.OPEN) {
  const send = vi.fn<(payload: string) => void>();
  return { send, socket: { readyState, send } as unknown as WebSocket };
}

function request(
  targetSessionId: string,
  requestId = "request-a",
): ControlMessage<"agent_delegate_send"> {
  return {
    type: "agent_delegate_send",
    requestId,
    sourceSessionId: "session-a",
    targetSessionId,
    text: "Review this change",
  };
}

describe("Agent delegation", () => {
  it("routes across Proxies and accepts an acknowledgement only from the destination", () => {
    const registry = new RelayRegistry();
    const a = proxySocket();
    const b = proxySocket();
    registry.registerProxy("proxy-a", a.socket, "0.12.2");
    registry.registerProxy("proxy-b", b.socket, "0.12.2");
    registry.setSessionsForProxy("proxy-a", ["session-a"]);
    registry.setSessionsForProxy("proxy-b", ["session-b"]);
    const delegation = new AgentDelegation(registry);

    delegation.send("proxy-a", a.socket, request("session-b"));
    const delivery = JSON.parse(b.send.mock.calls[0][0]);
    expect(delivery).toMatchObject({
      type: "agent_delegate_deliver",
      messageId: "request-a",
      sourceSessionId: "session-a",
      targetSessionId: "session-b",
      text: "Review this change",
    });
    expect(delivery.requestId).not.toBe("request-a");

    const ack = {
      type: "agent_delegate_ack",
      requestId: delivery.requestId,
      status: "delivered",
    } as const;
    delegation.acknowledge("proxy-a", a.socket, ack);
    expect(a.send).not.toHaveBeenCalled();
    delegation.acknowledge("proxy-b", b.socket, ack);
    delegation.acknowledge("proxy-b", b.socket, ack);
    expect(a.send).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({
        type: "agent_delegate_result",
        requestId: "request-a",
        status: "delivered",
      }),
    );
  });

  it("reports missing and offline recipients independently without sending to them", () => {
    const registry = new RelayRegistry();
    const a = proxySocket();
    const b = proxySocket(WebSocket.CLOSED);
    registry.registerProxy("proxy-a", a.socket, "0.12.2");
    registry.registerProxy("proxy-b", b.socket, "0.12.2");
    registry.setSessionsForProxy("proxy-a", ["session-a"]);
    registry.setSessionsForProxy("proxy-b", ["session-b"]);
    const delegation = new AgentDelegation(registry);

    delegation.send("proxy-a", a.socket, request("missing", "missing-request"));
    delegation.send("proxy-a", a.socket, request("session-b", "offline-request"));

    expect(a.send.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual([
      { type: "agent_delegate_result", requestId: "missing-request", status: "session_missing" },
      { type: "agent_delegate_result", requestId: "offline-request", status: "proxy_offline" },
    ]);
    expect(b.send).not.toHaveBeenCalled();
  });

  it("accepts a reply from the original recipient's Proxy after that session ends", () => {
    const registry = new RelayRegistry();
    const a = proxySocket();
    const b = proxySocket();
    const c = proxySocket();
    registry.registerProxy("proxy-a", a.socket, "0.13.0");
    registry.registerProxy("proxy-b", b.socket, "0.13.0");
    registry.registerProxy("proxy-c", c.socket, "0.13.0");
    registry.setSessionsForProxy("proxy-a", ["session-a", "session-a-replacement"]);
    registry.setSessionsForProxy("proxy-b", ["session-b"]);
    const delegation = new AgentDelegation(registry);

    delegation.send("proxy-a", a.socket, request("session-b"));
    const delivery = JSON.parse(b.send.mock.lastCall![0]);
    delegation.acknowledge("proxy-b", b.socket, {
      type: "agent_delegate_ack",
      requestId: delivery.requestId,
      status: "delivered",
    });
    a.send.mockClear();
    registry.setSessionsForProxy("proxy-b", ["session-b-replacement"]);

    const reply = {
      ...request("session-a", "reply"),
      sourceSessionId: "session-b",
      replyTo: delivery.messageId,
      replyProof: delivery.replyProof,
      text: "The result",
    };
    delegation.send("proxy-c", c.socket, reply);
    delegation.send("proxy-b", b.socket, { ...reply, targetSessionId: "session-a-replacement" });
    expect(c.send).toHaveBeenLastCalledWith(
      expect.stringContaining('"status":"target_unavailable"'),
    );
    expect(b.send).toHaveBeenLastCalledWith(
      expect.stringContaining('"status":"target_unavailable"'),
    );
    expect(a.send).not.toHaveBeenCalled();

    delegation.send("proxy-b", b.socket, reply);
    expect(JSON.parse(a.send.mock.lastCall![0])).toMatchObject({
      sourceSessionId: "session-b",
      targetSessionId: "session-a",
      replyTo: "request-a",
      text: "The result",
    });
    delegation.acknowledge("proxy-a", a.socket, {
      type: "agent_delegate_ack",
      requestId: JSON.parse(a.send.mock.lastCall![0]).requestId,
      status: "delivered",
    });
    registry.setSessionsForProxy("proxy-a", ["session-a-replacement"]);
    a.send.mockClear();
    delegation.send("proxy-b", b.socket, { ...reply, requestId: "after-a-closed" });
    expect(b.send).toHaveBeenLastCalledWith(expect.stringContaining('"status":"session_missing"'));
    expect(a.send).not.toHaveBeenCalled();
  });
});
