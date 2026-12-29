import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocket } from "ws";
import {
  DELEGATION_IDLE_MS,
  delegationPlainSize,
  isDelegationPeerMessage,
  serializeControl,
  type ControlMessage,
  type RelayControlMessage,
  type DelegationResult,
} from "@dev-anywhere/shared";
import { DelegationFileRoutes } from "./delegation-file-routes.js";
import type { AuthenticatedSocket } from "./identity/admission.js";
import type { Device } from "./identity/store.js";
import type { RelayRegistry } from "./registry.js";

type Status = DelegationResult["status"];
type Send = ControlMessage<"agent_delegate_send" | "agent_delegate_init">;
type Peer = ControlMessage<"agent_delegate_challenge">["source"];
interface DeviceDirectory {
  required: boolean;
  networkId: string;
  device(id: string): Device | undefined;
}

type PendingDelivery = {
  sourceId: string;
  source: WebSocket;
  targetId: string;
  destination: WebSocket;
  request: Send;
  targetDevice?: Peer;
  files: readonly { size: number }[];
  phase: "preparing" | "payload" | "accepting" | "transferring" | "committing";
  timeout: NodeJS.Timeout;
};

export class AgentDelegation {
  readonly files = new DelegationFileRoutes();
  private readonly pending = new Map<string, PendingDelivery>();

  constructor(
    private readonly registry: RelayRegistry,
    private readonly key: Buffer = randomBytes(32),
    private readonly directory?: DeviceDirectory,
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
    if (message.type === "agent_delegate_send" || message.type === "agent_delegate_init")
      return this.send(proxyId, socket, message);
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
      message.type !== "agent_delegate_payload" &&
      message.type !== "agent_delegate_accepted" &&
      message.type !== "agent_delegate_ack" &&
      message.type !== "agent_delegate_commit"
    )
      return;
    const { deliveryId } = message;
    const delivery = this.pending.get(deliveryId);
    if (!delivery) return;
    const { source, destination, targetId, request, phase, targetDevice } = delivery;
    const fromSource =
      message.type === "agent_delegate_commit" || message.type === "agent_delegate_payload";
    if ((fromSource ? source : destination) !== socket) return;
    if ("requestId" in message && message.requestId !== request.requestId) return;
    if (message.type === "agent_delegate_ack") {
      if (
        phase !== "committing" &&
        (message.status === "delivered" || message.status === "delivery_unknown")
      )
        return;
      if (targetDevice && message.status === "delivered" && !message.proof)
        return this.finish(deliveryId, "delivery_unknown");
      return this.finish(deliveryId, message.status, message.proof);
    }
    if (phase === "committing") return;
    if (!this.current(delivery)) return this.finish(deliveryId, "transfer_failed");
    const issue = this.targetIssue(delivery);
    if (issue) return this.finish(deliveryId, issue);

    if (message.type === "agent_delegate_commit") {
      if (phase !== "transferring") return;
      if (!!message.proof !== !!targetDevice || !this.files.complete(deliveryId))
        return this.finish(deliveryId, "transfer_failed");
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
    if (message.type === "agent_delegate_payload") {
      if (phase !== "payload") return;
      delivery.phase = "accepting";
      destination.send(serializeControl(message));
      return;
    }
    if (message.type === "agent_delegate_accepted") {
      if (phase !== "accepting") return;
      // File and control sockets are independent. Only open a route after
      // the receiver has authenticated the payload and installed its writer.
      this.authorize(deliveryId, delivery);
      source.send(serializeControl(message));
      return;
    }
    if (phase !== "preparing") return;
    if (!!targetDevice !== !!message.answer) return this.finish(deliveryId, "transfer_failed");
    clearTimeout(delivery.timeout);
    delivery.timeout = setTimeout(
      () => this.finish(deliveryId, "transfer_failed"),
      DELEGATION_IDLE_MS,
    ).unref();
    if (targetDevice) delivery.phase = "payload";
    else this.authorize(deliveryId, delivery);
    source.send(
      serializeControl({
        type: "agent_delegate_ready",
        requestId: request.requestId,
        deliveryId,
        targetProxyId: targetId,
        security:
          targetDevice && message.answer
            ? { target: targetDevice, answer: message.answer }
            : undefined,
      }),
    );
  }

  private authorize(deliveryId: string, delivery: PendingDelivery) {
    delivery.phase = "transferring";
    const { source, destination, files, targetDevice } = delivery;
    if (source !== destination && files.length) {
      this.files.authorize(deliveryId, {
        source,
        destination,
        files,
        encrypted: !!targetDevice,
        current: () => this.current(delivery) && !this.targetIssue(delivery),
        progress: () => delivery.timeout.refresh(),
        reject: () => this.finish(deliveryId, "transfer_failed"),
      });
    }
  }

  // Admission binds the ticket and epoch to this exact control socket.
  // No public key or device ID supplied by a delegation request is trusted.
  private peer(id: string, socket: AuthenticatedSocket): Peer | undefined {
    const directory = this.directory;
    if (!directory || !socket.authDeviceId || socket.authProxyId !== id) return;
    const device = directory.device(socket.authDeviceId);
    if (
      device?.role !== "proxy" ||
      device.status !== "active" ||
      device.proxyId !== id ||
      device.authEpoch !== socket.authEpoch ||
      !device.x25519PublicKey
    )
      return;
    const { deviceId, ed25519PublicKey, x25519PublicKey, authEpoch } = device;
    return {
      networkId: directory.networkId,
      proxyId: id,
      deviceId,
      ed25519PublicKey,
      x25519PublicKey,
      authEpoch,
    };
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
      (request.type === "agent_delegate_send" && !request.text && !request.files.length) ||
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
    const route = {
      targetProxyId: targetId,
      messageId: request.requestId,
      deliveryId,
      sourceSessionId: request.sourceSessionId,
      targetSessionId: request.targetSessionId,
      replyTo: request.replyTo,
      replyProof: this.replyProof(
        targetId,
        request.targetSessionId,
        proxyId,
        request.sourceSessionId,
        request.requestId,
      ).toString("utf8"),
    };
    let targetDevice: Peer | undefined;
    let prepare: ControlMessage<"agent_delegate_challenge" | "agent_delegate_prepare">;
    const files: { size: number }[] = [];
    if (request.type === "agent_delegate_init") {
      const sourceDevice = this.peer(proxyId, source);
      targetDevice = this.peer(targetId, destination);
      if (!sourceDevice || !targetDevice)
        return this.result(source, request.requestId, "transfer_failed");
      for (const bytes of request.sizes) {
        const size = delegationPlainSize(bytes);
        if (size === undefined) return this.result(source, request.requestId, "transfer_failed");
        files.push({ size });
      }
      prepare = {
        type: "agent_delegate_challenge",
        ...route,
        source: sourceDevice,
        hello: request.hello,
        sizes: request.sizes,
      };
    } else {
      if (
        this.directory?.required ||
        (source as AuthenticatedSocket).authDeviceId ||
        (destination as AuthenticatedSocket).authDeviceId
      )
        return this.result(source, request.requestId, "transfer_failed");
      for (const { size } of request.files) files.push({ size });
      prepare = {
        type: "agent_delegate_prepare",
        ...route,
        sourceProxyId: proxyId,
        text: request.text,
        mode: request.mode,
        files: request.files,
      };
    }
    const timeout = setTimeout(() => this.finish(deliveryId, "target_unavailable"), 4_000).unref();
    this.pending.set(deliveryId, {
      sourceId: proxyId,
      source,
      targetId,
      destination,
      request,
      files,
      targetDevice,
      phase: "preparing",
      timeout,
    });
    destination.send(serializeControl(prepare), (error) => {
      if (error) this.finish(deliveryId, "proxy_offline");
    });
  }

  disconnect(socket: WebSocket): void {
    for (const [id, delivery] of this.pending) {
      if (delivery.source === socket || delivery.destination === socket) {
        this.finish(
          id,
          delivery.phase === "committing"
            ? "delivery_unknown"
            : delivery.phase === "preparing"
              ? "proxy_offline"
              : "transfer_failed",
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

  private finish(deliveryId: string, status: Status, proof?: string): void {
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
      this.result(delivery.source, delivery.request.requestId, status, proof);
  }

  private result(socket: WebSocket, requestId: string, status: Status, proof?: string): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(serializeControl({ type: "agent_delegate_result", requestId, status, proof }));
    }
  }
}
