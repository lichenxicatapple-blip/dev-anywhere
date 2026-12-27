import { randomUUID } from "node:crypto";
import {
  serializeControl,
  type RelayControlMessage,
  type SubagentOperation,
  type SubagentResult,
  type SubagentSnapshot,
  type SubagentPeer,
} from "@dev-anywhere/shared";
import type { RelayConnection } from "./relay-connection.js";

export function failed(
  code: string,
  retryable = false,
): Extract<SubagentResult, { kind: "error" }> {
  return { kind: "error", code, retryable };
}

interface Handlers {
  operation(source: string, operation: SubagentOperation): Promise<SubagentResult>;
  receive(source: string, child: SubagentSnapshot): void;
  reconcile(): void;
}

// Only the current, negotiated main socket can carry RPCs. Never enqueue an
// operation or response on RelayConnection's reconnect buffer.
export class SubagentLink {
  readonly peers = new Map<string, SubagentPeer>();
  private readonly pending = new Map<string, (result: SubagentResult) => void>();
  constructor(
    private readonly relay: RelayConnection,
    private readonly handlers: Handlers,
  ) {}
  get trusted() {
    return this.relay.subagentConnection?.crossProxy === true;
  }
  get supported() {
    return !!this.relay.subagentConnection;
  }
  disconnect() {
    this.peers.clear();
    for (const done of this.pending.values()) done(failed("proxy_offline", true));
  }
  request(targetProxyId: string, operation: SubagentOperation): Promise<SubagentResult> {
    const connection = this.relay.subagentConnection;
    if (!connection) return Promise.resolve(failed("unsupported"));
    if (targetProxyId !== this.relay.getProxyId() && !connection.crossProxy)
      return Promise.resolve(failed("cross_proxy_untrusted_relay"));
    const rpcId = randomUUID();
    return new Promise((resolve) => {
      const done = (result: SubagentResult) => {
        clearTimeout(timer);
        this.pending.delete(rpcId);
        resolve(result);
      };
      const timer = setTimeout(() => done(failed("timeout", true)), 42_000).unref();
      this.pending.set(rpcId, done);
      if (
        !this.relay.sendRawNow(
          serializeControl({
            type: "agent_subagent_request",
            connectionId: connection.id,
            rpcId,
            targetProxyId,
            operation,
          }),
        )
      )
        done(failed("proxy_offline", true));
    });
  }
  push(peerProxyId: string, child: SubagentSnapshot) {
    const connection = this.relay.subagentConnection;
    if (!connection?.crossProxy || !this.peers.get(peerProxyId)?.supported) return;
    this.relay.sendRawNow(
      serializeControl({
        type: "agent_subagent_child_update",
        connectionId: connection.id,
        peerProxyId,
        child,
      }),
    );
  }
  async handle(message: RelayControlMessage) {
    const connection = this.relay.subagentConnection;
    if (!connection || !("connectionId" in message) || message.connectionId !== connection.id)
      return;
    if (message.type === "agent_subagent_peers") {
      this.peers.clear();
      for (const peer of message.peers)
        if (connection.crossProxy || peer.proxyId === this.relay.getProxyId())
          this.peers.set(peer.proxyId, peer);
      this.handlers.reconcile();
    } else if (message.type === "agent_subagent_response") {
      this.pending.get(message.rpcId)?.(message.result);
    } else if (connection.crossProxy && message.type === "agent_subagent_child_update") {
      this.handlers.receive(message.peerProxyId, message.child);
    } else if (
      connection.crossProxy &&
      message.type === "agent_subagent_command" &&
      message.sourceProxyId !== this.relay.getProxyId()
    ) {
      const result = await this.handlers
        .operation(message.sourceProxyId, message.operation)
        .catch(() => failed("service_unavailable", true));
      if (this.relay.subagentConnection === connection)
        this.relay.sendRawNow(
          serializeControl({
            type: "agent_subagent_result",
            connectionId: connection.id,
            rpcId: message.rpcId,
            result,
          }),
        );
    }
  }
}
