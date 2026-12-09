import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocket } from "ws";
import { serializeControl, type ControlMessage, type DelegationResult } from "@dev-anywhere/shared";
import type { RelayRegistry } from "./registry.js";

type Status = DelegationResult["status"];
type Send = ControlMessage<"agent_delegate_send">;
type Ack = ControlMessage<"agent_delegate_ack">;

interface PendingDelivery {
  source: WebSocket;
  destination: WebSocket;
  originalRequestId: string;
  timeout: NodeJS.Timeout;
}

export class AgentDelegation {
  private readonly pending = new Map<string, PendingDelivery>();

  constructor(
    private readonly registry: RelayRegistry,
    private readonly key: Buffer = randomBytes(32),
  ) {}

  send(proxyId: string, source: WebSocket, request: Send): void {
    if (this.registry.getProxy(proxyId) !== source) return;
    const originalSender = this.registry.getProxyForSession(request.targetSessionId);
    if (request.sourceSessionId === request.targetSessionId) {
      this.result(source, request.requestId, "target_unavailable");
      return;
    }
    if (
      !request.replyProof &&
      !this.registry.getSessionsForProxy(proxyId).includes(request.sourceSessionId)
    ) {
      this.result(source, request.requestId, "target_unavailable");
      return;
    }
    if (!originalSender) {
      this.result(source, request.requestId, "session_missing");
      return;
    }
    if (request.replyProof) {
      const supplied = Buffer.from(request.replyProof, "utf8");
      const expected = this.replyProof(
        proxyId,
        request.sourceSessionId,
        originalSender,
        request.targetSessionId,
        request.replyTo ?? "",
      );
      if (
        !request.replyTo ||
        supplied.length !== expected.length ||
        !timingSafeEqual(supplied, expected)
      ) {
        this.result(source, request.requestId, "target_unavailable");
        return;
      }
    }
    const destination = this.registry.getProxy(originalSender);
    if (destination?.readyState !== WebSocket.OPEN) {
      this.result(source, request.requestId, "proxy_offline");
      return;
    }

    const requestId = randomUUID();
    const timeout = setTimeout(() => this.finish(requestId, "delivery_unknown"), 4_000);
    timeout.unref();
    this.pending.set(requestId, {
      source,
      destination,
      originalRequestId: request.requestId,
      timeout,
    });
    destination.send(
      serializeControl({
        type: "agent_delegate_deliver",
        messageId: request.requestId,
        requestId,
        sourceSessionId: request.sourceSessionId,
        targetSessionId: request.targetSessionId,
        text: request.text,
        replyTo: request.replyTo,
        replyProof: this.replyProof(
          originalSender,
          request.targetSessionId,
          proxyId,
          request.sourceSessionId,
          request.requestId,
        ).toString("utf8"),
      }),
      (error) => {
        if (error) this.finish(requestId, "delivery_unknown");
      },
    );
  }

  acknowledge(proxyId: string, socket: WebSocket, message: Ack): void {
    if (
      this.registry.getProxy(proxyId) === socket &&
      this.pending.get(message.requestId)?.destination === socket
    ) {
      this.finish(message.requestId, message.status);
    }
  }

  disconnect(socket: WebSocket): void {
    for (const [id, delivery] of this.pending) {
      if (delivery.source === socket || delivery.destination === socket) {
        this.finish(id, "delivery_unknown");
      }
    }
  }

  private replyProof(
    recipientProxyId: string,
    recipientSessionId: string,
    senderProxyId: string,
    senderSessionId: string,
    messageId: string,
  ): Buffer {
    return Buffer.from(
      createHmac("sha256", this.key)
        .update(
          JSON.stringify([
            recipientProxyId,
            recipientSessionId,
            senderProxyId,
            senderSessionId,
            messageId,
          ]),
        )
        .digest("base64url"),
      "utf8",
    );
  }

  private finish(requestId: string, status: Status): void {
    const delivery = this.pending.get(requestId);
    if (!delivery) return;
    this.pending.delete(requestId);
    clearTimeout(delivery.timeout);
    this.result(delivery.source, delivery.originalRequestId, status);
  }

  private result(socket: WebSocket, requestId: string, status: Status): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(serializeControl({ type: "agent_delegate_result", requestId, status }));
    }
  }
}
