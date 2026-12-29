import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import {
  serializeControl,
  type ControlMessage,
  type RelayControlMessage,
  type SubagentPeer,
  type SubagentRelation,
  type SubagentResult,
} from "@dev-anywhere/shared";
import type { RelayRegistry } from "./registry.js";

type Sync = ControlMessage<"session_sync">;
type Request = ControlMessage<"agent_subagent_request">;
interface Peer extends SubagentPeer {
  socket: WebSocket;
  connectionId: string;
  syncSeq: number;
  sessions: Map<string, Sync["sessions"][number]>;
}
interface Pending {
  source: Peer;
  target: Peer;
  request: Request;
  initialSeq: number;
  timer: NodeJS.Timeout;
}

function failure(code: string, retryable = false): SubagentResult {
  return { kind: "error", code, retryable };
}

// No durable state lives here. Only a registered socket can publish a routing
// snapshot, and an RPC is bound to both sockets for its entire lifetime.
export class SubagentBridge {
  private readonly peers = new Map<string, Peer>();
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly registry: RelayRegistry,
    readonly trusted: (ws: WebSocket) => boolean,
  ) {}

  register(
    proxyId: string,
    socket: WebSocket,
    connectionId: string,
    supported: boolean,
    name?: string,
  ) {
    const previous = this.peers.get(proxyId);
    if (previous) this.disconnect(previous.socket);
    this.peers.set(proxyId, {
      proxyId,
      socket,
      connectionId,
      supported,
      name: (name || proxyId).slice(0, 256),
      syncSeq: 0,
      sessions: new Map(),
      generation: randomUUID(),
    });
    if (!supported) this.advertise();
  }

  disconnect(socket: WebSocket) {
    const peer = [...this.peers.values()].find((p) => p.socket === socket);
    if (!peer) return;
    this.peers.delete(peer.proxyId);
    for (const [id, pending] of this.pending) {
      if (pending.source === peer || pending.target === peer)
        this.finish(id, failure("proxy_offline", true));
    }
    this.advertise();
  }

  sync(proxyId: string, socket: WebSocket, message: Sync) {
    const peer = this.peers.get(proxyId);
    if (!peer || peer.socket !== socket || !this.current(peer)) return false;
    if (!peer.supported) return true;
    if (
      message.connectionId !== peer.connectionId ||
      !message.syncSeq ||
      message.syncSeq <= peer.syncSeq
    )
      return false;
    const first = peer.syncSeq === 0;
    peer.syncSeq = message.syncSeq;
    peer.sessions = new Map(message.sessions.map((s) => [s.id, s]));
    // Announce readiness only after registration AND a current full sync.
    if (first) this.advertise();
    return true;
  }

  private advertise() {
    const peers = [...this.peers.values()].filter((p) => !p.supported || p.syncSeq > 0);
    for (const peer of peers) {
      if (!peer.supported) continue;
      this.send(peer, {
        type: "agent_subagent_peers",
        connectionId: peer.connectionId,
        peers: (this.trusted(peer.socket)
          ? peers.filter((p) => this.trusted(p.socket))
          : [peer]
        ).map(({ proxyId, name, supported, generation }) => ({
          proxyId,
          name,
          supported,
          generation,
        })),
      });
    }
  }

  private current(peer: Peer) {
    return (
      this.peers.get(peer.proxyId) === peer &&
      peer.socket.readyState === WebSocket.OPEN &&
      this.registry.getProxy(peer.proxyId) === peer.socket
    );
  }
  private send(peer: Peer, message: RelayControlMessage) {
    if (this.current(peer)) peer.socket.send(serializeControl(message));
  }
  private parentLive(peer: Peer, r: SubagentRelation) {
    const parent = peer.sessions.get(r.parentSessionId);
    return (
      parent?.kind === "agent" &&
      parent.state !== "terminated" &&
      (parent.mode !== "json" || !parent.parentSessionId) &&
      parent.instanceId === r.parentInstanceId &&
      this.registry.getSessionsForProxy(peer.proxyId).includes(r.parentSessionId)
    );
  }
  private routed(source: Peer, target: Peer, r: SubagentRelation, seq?: number) {
    const owners = this.registry.getProxiesForSession(r.sessionId);
    const session = target.sessions.get(r.sessionId);
    return (
      this.current(source) &&
      this.current(target) &&
      !!seq &&
      target.syncSeq >= seq &&
      this.parentLive(source, r) &&
      owners.length === 1 &&
      owners[0] === target.proxyId &&
      session?.kind === "agent" &&
      session.mode === "json" &&
      session.state !== "terminated" &&
      session.instanceId === r.relationId &&
      session.parentSessionId === r.parentSessionId &&
      session.parentProxyId === source.proxyId
    );
  }

  handle(proxyId: string, socket: WebSocket, message: RelayControlMessage) {
    const source = this.peers.get(proxyId);
    if (
      !source?.supported ||
      source.socket !== socket ||
      !this.current(source) ||
      !("connectionId" in message) ||
      message.connectionId !== source.connectionId
    )
      return;
    if (message.type === "agent_subagent_child_update") {
      if (!this.trusted(socket) || message.peerProxyId === proxyId) return;
      const destination = this.peers.get(message.peerProxyId);
      if (
        destination?.supported &&
        this.trusted(destination.socket) &&
        destination.syncSeq &&
        (message.child.status !== "ready" ||
          this.routed(destination, source, message.child.relation, source.syncSeq))
      )
        this.send(destination, {
          ...message,
          connectionId: destination.connectionId,
          peerProxyId: proxyId,
        });
      return;
    }
    if (message.type === "agent_subagent_result") {
      const pending = this.pending.get(message.rpcId);
      if (pending?.target !== source) return;
      const { operation } = pending.request;
      const result = message.result;
      if (
        result.kind !== "error" &&
        result.kind !== (operation.kind === "targets" ? "target" : "snapshot")
      )
        return this.finish(message.rpcId, failure("route_unconfirmed", true));
      if (result.kind === "snapshot") {
        const { relation: r, status } = result.child;
        if (
          !("relation" in operation) ||
          r.relationId !== operation.relation.relationId ||
          r.requestId !== operation.relation.requestId ||
          r.sessionId !== operation.relation.sessionId ||
          r.parentSessionId !== operation.relation.parentSessionId ||
          r.parentInstanceId !== operation.relation.parentInstanceId ||
          (status === "ready" &&
            (operation.kind === "close" ||
              (result.syncSeq ?? 0) <= pending.initialSeq ||
              !this.routed(pending.source, source, r, result.syncSeq)))
        ) {
          return this.finish(message.rpcId, failure("route_unconfirmed", true));
        }
      }
      return this.finish(message.rpcId, result);
    }
    if (message.type !== "agent_subagent_request") return;
    const { targetProxyId, operation } = message;
    const reply = (result: SubagentResult) => this.respond(source, message, result);
    if (targetProxyId === proxyId) {
      if (operation.kind !== "barrier") return reply(failure("unsupported"));
      return reply(
        this.routed(source, source, operation.relation, operation.syncSeq)
          ? { kind: "routed" }
          : failure("route_unconfirmed", true),
      );
    }
    // Check deployment trust before *any* lookup of the requested peer.
    if (!this.trusted(socket)) return reply(failure("cross_proxy_untrusted_relay"));
    if (operation.kind === "barrier") return reply(failure("unsupported"));
    if (
      (operation.kind === "create" || operation.kind === "reconcile") &&
      !this.parentLive(source, operation.relation)
    )
      return reply(failure("parent_unavailable", true));
    const target = this.peers.get(targetProxyId);
    if (target && !this.trusted(target.socket)) return reply(failure("proxy_offline", true));
    if (target && !target.supported) return reply(failure("unsupported"));
    if (!target?.syncSeq || !this.current(target)) return reply(failure("proxy_offline", true));
    if (this.pending.size >= 2048) return reply(failure("busy", true));
    const rpcId = randomUUID();
    const timer = setTimeout(() => this.finish(rpcId, failure("timeout", true)), 40_000).unref();
    this.pending.set(rpcId, {
      source,
      target,
      request: message,
      timer,
      initialSeq: target.syncSeq,
    });
    this.send(target, {
      type: "agent_subagent_command",
      connectionId: target.connectionId,
      rpcId,
      sourceProxyId: proxyId,
      operation,
    });
  }

  private finish(id: string, result: SubagentResult) {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    this.respond(pending.source, pending.request, result);
  }
  private respond(peer: Peer, request: Request, result: SubagentResult) {
    this.send(peer, {
      type: "agent_subagent_response",
      connectionId: peer.connectionId,
      rpcId: request.rpcId,
      result,
    });
  }
}
