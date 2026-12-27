import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { ControlMessage, RelayControlMessage } from "@dev-anywhere/shared";
import { RelayRegistry } from "../registry.js";
import { AgentDelegation } from "../agent-delegation.js";

function setup(ready: WebSocket["readyState"] = WebSocket.OPEN) {
  const registry = new RelayRegistry();
  const delegation = new AgentDelegation(registry);
  function proxy(
    id: string,
    sessions: string[],
    readyState: WebSocket["readyState"] = WebSocket.OPEN,
  ) {
    const send = vi.fn<(payload: string) => void>();
    const socket = { readyState, send } as unknown as WebSocket;
    registry.registerProxy(id, socket, "0.18.4");
    registry.setSessionsForProxy(id, sessions);
    return {
      socket,
      send,
      handle: (message: RelayControlMessage) => delegation.handle(id, socket, message),
      last: () => JSON.parse(send.mock.lastCall![0]),
    };
  }
  const a = proxy("proxy-a", ["session-a", "session-a-replacement"]);
  const b = proxy("proxy-b", ["session-b"], ready);
  const request: ControlMessage<"agent_delegate_send"> = {
    type: "agent_delegate_send",
    requestId: "request-a",
    sourceSessionId: "session-a",
    targetSessionId: "session-b",
    text: "Review this change",
    mode: "collaborative",
    files: [],
  };
  return { a, b, registry, delegation, request, proxy };
}

const files = [{ fileName: "说明.png", size: 100, mtimeMs: 1 }];

describe("Agent delegation", () => {
  afterEach(() => vi.useRealTimers());
  it.each(["send", "prepare", "commit"])(
    "rejects ambiguous plain text ownership at %s",
    (phase) => {
      const { a, b, request, proxy } = setup();
      const duplicate = () => proxy("other", ["session-b"]);
      if (phase === "send") duplicate();
      a.handle(request);
      if (phase !== "send") {
        const { deliveryId } = b.last();
        if (phase === "prepare") duplicate();
        b.handle({ type: "agent_delegate_prepared", deliveryId });
        if (phase === "commit") {
          duplicate();
          a.handle({ type: "agent_delegate_commit", deliveryId, requestId: request.requestId });
        }
      }
      expect(a.last()).toMatchObject({
        type: "agent_delegate_result",
        status: "target_unavailable",
      });
    },
  );
  it("forwards one WebRTC generation only within an authenticated, transferring pair", () => {
    const { a, b, request, proxy } = setup();
    const other = proxy("other", []);
    a.handle({ ...request, files });
    const { deliveryId } = b.last();
    const peer = { deliveryId, peerId: crypto.randomUUID() };
    const offer = { type: "agent_delegate_peer_offer", ...peer, offer: "offer" } as const;
    const answer = { type: "agent_delegate_peer_answer", ...peer, answer: "answer" } as const;
    const candidate = {
      type: "agent_delegate_peer_candidate",
      ...peer,
      candidate: { candidate: "candidate:1 1 UDP 1 192.0.2.1 5555 typ host", sdpMid: "0" },
    } as const;
    const published = { type: "agent_delegate_peer_published", ...peer, index: 0 } as const;
    a.handle(offer);
    b.handle({ type: "agent_delegate_prepared", deliveryId });
    other.handle(offer);
    b.handle(offer);
    expect(b.send).toHaveBeenCalledOnce();
    a.handle(offer);
    a.handle({ ...offer, peerId: crypto.randomUUID() });
    expect(b.send).toHaveBeenCalledTimes(2);
    expect(b.last()).toEqual(offer);
    a.handle(answer);
    b.handle({ ...answer, peerId: crypto.randomUUID() });
    other.handle(answer);
    b.handle(published);
    expect(a.send).toHaveBeenCalledOnce();
    b.handle(answer);
    expect(a.last()).toEqual(answer);
    other.handle(candidate);
    for (const side of [a, b]) {
      side.handle(candidate);
      side.handle(candidate);
      side.handle({ ...candidate, candidate: null });
      side.handle({
        ...candidate,
        candidate: { ...candidate.candidate, candidate: "candidate:late" },
      });
    }
    expect(a.send).toHaveBeenCalledTimes(4);
    expect(b.send).toHaveBeenCalledTimes(4);
    expect(other.send).not.toHaveBeenCalled();
    a.handle(published);
    b.handle({ ...published, index: 1 });
    b.handle({ ...published, peerId: crypto.randomUUID() });
    expect(a.send).toHaveBeenCalledTimes(4);
    b.handle(published);
    b.handle(published);
    expect(a.send).toHaveBeenCalledTimes(5);
    expect(a.last()).toEqual(published);
    a.handle({ type: "agent_delegate_commit", deliveryId, requestId: request.requestId });
    b.handle({ type: "agent_delegate_peer_close", ...peer });
    expect(a.send).toHaveBeenCalledTimes(5);
    expect(b.last().type).toBe("agent_delegate_commit");
    b.handle({ type: "agent_delegate_ack", deliveryId, status: "delivered" });
    expect(a.last().status).toBe("delivered");
  });

  it("accepts prepare, commit and acknowledgement only from the authorized sockets in order", () => {
    const { a, b, request } = setup();
    a.handle(request);
    const delivery = b.last();
    expect(delivery).toMatchObject({
      type: "agent_delegate_prepare",
      messageId: "request-a",
      sourceSessionId: "session-a",
      sourceProxyId: "proxy-a",
      targetProxyId: "proxy-b",
      targetSessionId: "session-b",
      mode: "collaborative",
      files: [],
      text: "Review this change",
    });
    const { deliveryId } = delivery;
    expect(deliveryId).not.toBe(request.requestId);
    const ack = { type: "agent_delegate_ack", deliveryId, status: "delivered" } as const;
    const prepared = { type: "agent_delegate_prepared", deliveryId } as const;
    const commit = {
      type: "agent_delegate_commit",
      requestId: request.requestId,
      deliveryId,
    } as const;
    a.handle(prepared);
    a.handle(commit);
    b.handle(ack);
    expect(a.send).not.toHaveBeenCalled();
    b.handle(prepared);
    expect(a.last()).toEqual({
      type: "agent_delegate_ready",
      deliveryId,
      requestId: "request-a",
      targetProxyId: "proxy-b",
    });
    b.handle(commit);
    a.handle({ ...commit, requestId: "wrong" });
    expect(b.send).toHaveBeenCalledTimes(1);
    a.handle(commit);
    a.handle(commit);
    expect(b.last()).toEqual(commit);
    expect(b.send).toHaveBeenCalledTimes(2);
    a.handle(ack);
    expect(a.send).toHaveBeenCalledTimes(1);
    b.handle(ack);
    b.handle(ack);
    expect(a.send).toHaveBeenCalledTimes(2);
    expect(a.last()).toEqual({
      type: "agent_delegate_result",
      requestId: "request-a",
      status: "delivered",
    });
  });

  it("reports missing and offline recipients independently", () => {
    const { a, b, request } = setup(WebSocket.CLOSED);
    a.handle({ ...request, requestId: "missing", targetSessionId: "missing" });
    a.handle(request);
    expect(a.send.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual([
      { type: "agent_delegate_result", requestId: "missing", status: "session_missing" },
      { type: "agent_delegate_result", requestId: "request-a", status: "proxy_offline" },
    ]);
    expect(b.send).not.toHaveBeenCalled();
  });

  it("rejects ambiguous attachment ownership and unowned senders before preparation", () => {
    const { a, b, request, proxy } = setup();
    const c = proxy("proxy-c", ["session-b"]);
    a.handle({ ...request, files });
    expect(a.last().status).toBe("target_unavailable");
    c.handle(request);
    expect(c.last().status).toBe("target_unavailable");
    expect(b.send).not.toHaveBeenCalled();
  });

  it("never releases a manifest for transfer if another owner appears during preflight", () => {
    const { a, b, request, proxy } = setup();
    a.handle({ ...request, files });
    const { deliveryId } = b.last();
    proxy("proxy-c", ["session-b"]);
    b.handle({ type: "agent_delegate_prepared", deliveryId });
    expect(a.send).toHaveBeenCalledOnce();
    expect(a.last()).toMatchObject({ type: "agent_delegate_result", status: "target_unavailable" });
    expect(b.last()).toEqual({ type: "agent_delegate_abort", deliveryId });
  });

  it("rechecks session ownership, blocks incomplete streams and cancels uncommitted files", () => {
    for (const changed of [true, false]) {
      const { a, b, request, registry, proxy } = setup();
      a.handle({ ...request, files: changed ? [] : files });
      const { deliveryId } = b.last();
      b.handle({ type: "agent_delegate_prepared", deliveryId });
      if (changed) {
        registry.setSessionsForProxy("proxy-b", []);
        proxy("proxy-c", ["session-b"]);
      }
      a.handle({ type: "agent_delegate_commit", deliveryId, requestId: request.requestId });
      expect(a.last().status).toBe(changed ? "target_unavailable" : "transfer_failed");
      expect(b.last()).toEqual({ type: "agent_delegate_abort", deliveryId });
    }
  });

  it("distinguishes unanswered preflight, stalled transfer and a lost commit reply", () => {
    vi.useFakeTimers();
    for (const phase of ["preparing", "transferring", "committing"]) {
      const { a, b, request } = setup();
      a.handle(request);
      const { deliveryId } = b.last();
      if (phase !== "preparing") b.handle({ type: "agent_delegate_prepared", deliveryId });
      if (phase === "committing")
        a.handle({ type: "agent_delegate_commit", deliveryId, requestId: request.requestId });
      vi.advanceTimersByTime(30_001);
      expect(a.last().status).toBe(
        phase === "preparing"
          ? "target_unavailable"
          : phase === "transferring"
            ? "transfer_failed"
            : "delivery_unknown",
      );
      expect(b.last().type).toBe(
        phase === "committing" ? "agent_delegate_commit" : "agent_delegate_abort",
      );
    }
  });

  it("accepts a signed reply after the original recipient exits but rejects a different Proxy or target", () => {
    const { a, b, request, proxy, registry } = setup();
    const c = proxy("proxy-c", []);
    a.handle(request);
    const { deliveryId, replyProof, messageId } = b.last();
    b.handle({ type: "agent_delegate_prepared", deliveryId });
    a.handle({ type: "agent_delegate_commit", deliveryId, requestId: request.requestId });
    b.handle({ type: "agent_delegate_ack", deliveryId, status: "delivered" });
    a.send.mockClear();
    registry.setSessionsForProxy("proxy-b", ["session-b-replacement"]);
    const reply = {
      ...request,
      sourceSessionId: "session-b",
      targetSessionId: "session-a",
      requestId: "reply",
      replyTo: messageId,
      replyProof,
      text: "The result",
      files,
    };
    c.handle(reply);
    b.handle({ ...reply, targetSessionId: "session-a-replacement" });
    expect(c.last().status).toBe("target_unavailable");
    expect(b.last().status).toBe("target_unavailable");
    expect(a.send).not.toHaveBeenCalled();
    b.handle(reply);
    expect(a.last()).toMatchObject({
      sourceSessionId: "session-b",
      targetSessionId: "session-a",
      replyTo: "request-a",
      text: "The result",
      files,
    });
    b.handle({ type: "agent_delegate_cancel", requestId: "reply" });
    registry.setSessionsForProxy("proxy-a", ["session-a-replacement"]);
    a.send.mockClear();
    b.handle({ ...reply, requestId: "after-a-closed" });
    expect(b.last().status).toBe("session_missing");
    expect(a.send).not.toHaveBeenCalled();
  });
});
