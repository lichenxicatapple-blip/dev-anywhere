import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocket } from "ws";
import {
  DELEGATION_IDLE_MS,
  isDelegationPeerMessage,
  serializeControl,
  type ControlMessage,
  type RelayControlMessage,
  type DelegationResult,
} from "@dev-anywhere/shared";
import { DelegationFileRoutes } from "./delegation-file-routes.js";
import type { RelayRegistry } from "./registry.js";

type Status = DelegationResult["status"];
type Send = ControlMessage<"agent_delegate_send">;
type PendingDelivery = {
  sourceId: string;
  source: WebSocket;
  targetId: string;
  destination: WebSocket;
  request: Send;
  phase: "preparing" | "transferring" | "committing";
  timeout: NodeJS.Timeout;
};

export class AgentDelegation {
  readonly files = new DelegationFileRoutes();
  private readonly pending = new Map<string, PendingDelivery>();

  constructor(
    private readonly registry: RelayRegistry,
    private readonly key: Buffer = randomBytes(32),
  ) {}

  handle(proxyId: string, socket: WebSocket, message: RelayControlMessage): void {
    if (this.registry.getProxy(proxyId) !== socket) return;
    if (isDelegationPeerMessage(message)) {
      const delivery = this.pending.get(message.deliveryId);
      if (
        !delivery ||
        delivery.phase !== "transferring" ||
        (socket !== delivery.source && socket !== delivery.destination)
      )
        return;
      const issue = this.targetIssue(delivery);
      if (issue) return this.finish(message.deliveryId, issue);
      this.files.signal(socket, message);
      return;
    }
    if (message.type === "agent_delegate_send") return this.send(proxyId, socket, message);
    if (message.type === "agent_delegate_cancel") {
      for (const [id, delivery] of this.pending) {
        if (
          delivery.source === socket &&
          delivery.request.requestId === message.requestId &&
          delivery.phase !== "committing"
        )
          this.finish(id, "transfer_failed");
      }
      return;
    }
    if (
      message.type !== "agent_delegate_prepared" &&
      message.type !== "agent_delegate_ack" &&
      message.type !== "agent_delegate_commit"
    )
      return;
    const { deliveryId } = message;
    const delivery = this.pending.get(deliveryId);
    if (!delivery) return;
    const { source, destination, targetId, request, phase } = delivery;
    if (message.type === "agent_delegate_commit") {
      if (source !== socket || phase !== "transferring" || message.requestId !== request.requestId)
        return;
      if (!this.current(delivery)) return this.finish(deliveryId, "transfer_failed");
      if (!this.files.complete(deliveryId)) return this.finish(deliveryId, "transfer_failed");
      const issue = this.targetIssue(delivery);
      if (issue) return this.finish(deliveryId, issue);
      delivery.phase = "committing";
      this.files.revoke(deliveryId);
      clearTimeout(delivery.timeout);
      delivery.timeout = setTimeout(
        () => this.finish(deliveryId, "delivery_unknown"),
        4_000,
      ).unref();
      destination.send(serializeControl(message), (error) => {
        if (error) this.finish(deliveryId, "delivery_unknown");
      });
      return;
    }
    if (destination !== socket) return;
    if (message.type === "agent_delegate_ack") {
      if (
        phase !== "committing" &&
        (message.status === "delivered" || message.status === "delivery_unknown")
      )
        return;
      return this.finish(deliveryId, message.status);
    }
    if (phase !== "preparing" || !this.current(delivery)) return;
    // Session ownership can change while preflight is in flight.
    const issue = this.targetIssue(delivery);
    if (issue) return this.finish(deliveryId, issue);
    delivery.phase = "transferring";
    clearTimeout(delivery.timeout);
    delivery.timeout = setTimeout(
      () => this.finish(deliveryId, "transfer_failed"),
      DELEGATION_IDLE_MS,
    ).unref();
    if (source !== destination && request.files.length) {
      this.files.authorize(deliveryId, {
        source,
        destination,
        files: request.files,
        current: () => this.current(delivery) && !this.targetIssue(delivery),
        progress: () => delivery.timeout.refresh(),
      });
    }
    source.send(
      serializeControl({
        type: "agent_delegate_ready",
        requestId: request.requestId,
        deliveryId,
        targetProxyId: targetId,
      }),
    );
  }

  private targetIssue({ request, targetId }: PendingDelivery) {
    const owners = this.registry.getProxiesForSession(request.targetSessionId);
    if (!owners.length) return "session_missing";
    if (owners.length !== 1 || !owners.includes(targetId)) return "target_unavailable";
  }

  private current(delivery: PendingDelivery) {
    return (
      this.registry.getProxy(delivery.sourceId) === delivery.source &&
      this.registry.getProxy(delivery.targetId) === delivery.destination &&
      delivery.source.readyState === WebSocket.OPEN &&
      delivery.destination.readyState === WebSocket.OPEN
    );
  }

  private send(proxyId: string, source: WebSocket, request: Send): void {
    const owners = this.registry.getProxiesForSession(request.targetSessionId);
    if (!owners.length) return this.result(source, request.requestId, "session_missing");
    if (owners.length !== 1) return this.result(source, request.requestId, "target_unavailable");
    const [targetId] = owners;
    if (
      request.sourceSessionId === request.targetSessionId ||
      (!request.text && !request.files.length) ||
      (!request.replyProof &&
        !this.registry.getSessionsForProxy(proxyId).includes(request.sourceSessionId))
    ) {
      return this.result(source, request.requestId, "target_unavailable");
    }
    if (request.replyProof) {
      const supplied = Buffer.from(request.replyProof, "utf8");
      const expected = this.replyProof(
        proxyId,
        request.sourceSessionId,
        targetId,
        request.targetSessionId,
        request.replyTo ?? "",
      );
      if (
        !request.replyTo ||
        supplied.length !== expected.length ||
        !timingSafeEqual(supplied, expected)
      )
        return this.result(source, request.requestId, "target_unavailable");
    }
    const destination = this.registry.getProxy(targetId);
    if (destination?.readyState !== WebSocket.OPEN)
      return this.result(source, request.requestId, "proxy_offline");
    for (const pending of this.pending.values()) {
      if (pending.source === source && pending.request.requestId === request.requestId) return;
    }
    const deliveryId = randomUUID();
    const timeout = setTimeout(() => this.finish(deliveryId, "target_unavailable"), 4_000).unref();
    this.pending.set(deliveryId, {
      sourceId: proxyId,
      source,
      targetId,
      destination,
      request,
      phase: "preparing",
      timeout,
    });
    destination.send(
      serializeControl({
        type: "agent_delegate_prepare",
        sourceProxyId: proxyId,
        targetProxyId: targetId,
        messageId: request.requestId,
        deliveryId,
        sourceSessionId: request.sourceSessionId,
        targetSessionId: request.targetSessionId,
        text: request.text,
        mode: request.mode,
        files: request.files,
        replyTo: request.replyTo,
        replyProof: this.replyProof(
          targetId,
          request.targetSessionId,
          proxyId,
          request.sourceSessionId,
          request.requestId,
        ).toString("utf8"),
      }),
      (error) => {
        if (error) this.finish(deliveryId, "proxy_offline");
      },
    );
  }

  disconnect(socket: WebSocket): void {
    for (const [id, delivery] of this.pending) {
      if (delivery.source === socket || delivery.destination === socket) {
        this.finish(
          id,
          delivery.phase === "committing"
            ? "delivery_unknown"
            : delivery.phase === "transferring"
              ? "transfer_failed"
              : "proxy_offline",
        );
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

  private finish(deliveryId: string, status: Status): void {
    const delivery = this.pending.get(deliveryId);
    if (!delivery) return;
    this.pending.delete(deliveryId);
    clearTimeout(delivery.timeout);
    this.files.revoke(deliveryId);
    if (
      delivery.phase !== "committing" &&
      delivery.destination.readyState === WebSocket.OPEN &&
      this.registry.getProxy(delivery.targetId) === delivery.destination
    )
      delivery.destination.send(serializeControl({ type: "agent_delegate_abort", deliveryId }));
    if (this.registry.getProxy(delivery.sourceId) === delivery.source)
      this.result(delivery.source, delivery.request.requestId, status);
  }

  private result(socket: WebSocket, requestId: string, status: Status): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(serializeControl({ type: "agent_delegate_result", requestId, status }));
    }
  }
}
