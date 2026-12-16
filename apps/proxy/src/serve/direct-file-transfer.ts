import type { Socket } from "node:net";
import type { PeerConnection } from "node-datachannel";
import {
  DIRECT_FILE_CHANNEL,
  DIRECT_FILE_CHUNK_BYTES,
  DIRECT_FILE_PEER_READY,
  FILE_PEER_LEASE_MS,
  FILE_PEER_SETUP_MS,
  RemoteIceCandidates,
  serializeControl,
  type ControlMessage,
  type PreviewScope,
} from "@dev-anywhere/shared";
import { FilePeerControl } from "./file-peer-control.js";
import { FilePeerStun } from "./file-peer-stun.js";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import type { RelayConnection } from "./relay-connection.js";
import type { SessionManager } from "./session-manager.js";

type Start = ControlMessage<"remote_file_peer_start">;
type Binding = { clientId: string; scope: PreviewScope };
type Pending = Binding & { candidates: RemoteIceCandidates };
type FilePeer = Pending & {
  connection: PeerConnection;
  renew(): void;
  retire(): void;
  close(): void;
  valid(): boolean;
};

const MAX_PEERS = 64;
let rtcConfigured = false;

function matches(peer: Binding, msg: { clientId?: string; scope: PreviewScope }) {
  return (
    peer.clientId === msg.clientId &&
    peer.scope.proxyId === msg.scope.proxyId &&
    peer.scope.bindingId === msg.scope.bindingId
  );
}

export class DirectFileTransfers {
  private readonly peers = new Map<string, FilePeer>();
  private readonly pending = new Map<string, Pending>();
  private readonly files: FilePeerControl;
  private readonly stun = new FilePeerStun();

  constructor(
    sessions: Pick<SessionManager, "getSession">,
    private readonly relay: Pick<RelayConnection, "sendRawNow" | "getProxyId">,
    uploads: FileUploadReceiver,
    previewSource?: (leaseId: string, clientId: string, scope: PreviewScope) => Socket | undefined,
  ) {
    this.files = new FilePeerControl(sessions, uploads, previewSource);
  }

  async start({ peerId, scope, clientId }: Start): Promise<void> {
    if (
      !clientId ||
      scope.proxyId !== this.relay.getProxyId() ||
      this.peers.has(peerId) ||
      this.pending.has(peerId)
    )
      return;
    const identity = { peerId, scope, clientId };
    for (const [id, pending] of this.pending) {
      if (matches(pending, identity)) this.pending.delete(id);
    }
    for (const peer of this.peers.values()) {
      if (matches(peer, identity)) peer.retire();
    }
    const offer = (sdp?: string) =>
      this.relay.sendRawNow(
        serializeControl({ type: "remote_file_peer_offer", ...identity, offer: sdp }),
      );
    if (this.peers.size + this.pending.size >= MAX_PEERS) {
      offer();
      return;
    }
    const pending = { clientId, scope, candidates: new RemoteIceCandidates() };
    this.pending.set(peerId, pending);
    try {
      const rtc = await import("node-datachannel");
      if (this.pending.get(peerId) !== pending) return;
      // This setting is process-wide. Set it once, before creating the first
      // connection. 450ms prevents spurious T3-rtx collapses at 80–120ms RTT
      // while still recovering isolated losses inside preview (750ms) and file (850ms) budgets.
      if (!rtcConfigured) {
        rtc.setSctpSettings({ minRetransmitTimeout: 450 });
        rtcConfigured = true;
      }
      const stun = this.stun.select();
      const connection = new rtc.PeerConnection(peerId, {
        iceServers: [stun.url],
        maxMessageSize: DIRECT_FILE_CHUNK_BYTES,
      });
      const lifetime = new AbortController();
      let expires = performance.now() + FILE_PEER_LEASE_MS;
      const peer: FilePeer = {
        ...pending,
        connection,
        valid: () => {
          if (performance.now() >= expires) peer.close();
          return this.peers.get(peerId) === peer;
        },
        retire: () => files.retire(),
        renew: () => {
          if (!peer.valid()) return;
          expires = performance.now() + FILE_PEER_LEASE_MS;
          lease.refresh();
        },
        close: () => {
          if (this.peers.get(peerId) !== peer) return;
          this.peers.delete(peerId);
          clearTimeout(setup);
          clearTimeout(lease);
          clearTimeout(health);
          lifetime.abort();
          connection.close();
        },
      };
      const health = setTimeout(() => stun.report(false), FILE_PEER_SETUP_MS).unref();
      const setup = setTimeout(peer.close, FILE_PEER_SETUP_MS).unref();
      const lease = setTimeout(peer.close, FILE_PEER_LEASE_MS).unref();
      this.peers.set(peerId, peer);
      connection.onStateChange((state) => {
        if (state === "failed" && peer.valid()) stun.report(false);
        if (state === "failed" || state === "closed") peer.close();
      });
      connection.onLocalDescription((sdp, type) => {
        if (type === "offer" && peer.valid() && !offer(sdp)) peer.close();
      });
      const local = new RemoteIceCandidates();
      local.activate((candidate) => {
        if (peer.valid())
          this.relay.sendRawNow(
            serializeControl({
              type: "remote_file_peer_candidate",
              ...identity,
              candidate,
            }),
          );
      });
      connection.onLocalCandidate((raw, sdpMid) => {
        if (!peer.valid()) return;
        // Native emits SDP attribute lines. Browsers expect the candidate without "a=".
        const candidate = raw.trim().replace(/^a=/u, "");
        if (candidate.includes(" typ srflx")) stun.report(true);
        if (candidate) local.add({ candidate, sdpMid });
      });
      connection.onGatheringStateChange((state) => {
        if (state !== "complete" || !peer.valid()) return;
        clearTimeout(health);
        stun.report(false);
        local.add(null);
      });
      // Proxy nominates the route. Host candidates can connect before STUN answers.
      const control = connection.createDataChannel(DIRECT_FILE_CHANNEL);
      const files = this.files.attach(peer, control, lifetime.signal);
      connection.onDataChannel(files.accept);
      const opened = () => {
        if (!peer.valid()) return;
        clearTimeout(setup);
        try {
          control.sendMessage(DIRECT_FILE_PEER_READY);
        } catch {
          peer.close();
        }
      };
      control.onClosed(peer.close);
      control.onError(peer.close);
      if (control.isOpen()) opened();
      else control.onOpen(opened);
    } catch {
      if (this.pending.get(peerId) !== pending) return;
      this.peers.get(peerId)?.close();
      offer();
    } finally {
      if (this.pending.get(peerId) === pending) this.pending.delete(peerId);
    }
  }

  answer(msg: ControlMessage<"remote_file_peer_answer">): void {
    const peer = this.peers.get(msg.peerId);
    if (
      !peer?.valid() ||
      !matches(peer, msg) ||
      peer.connection.signalingState() !== "have-local-offer"
    )
      return;
    try {
      peer.connection.setRemoteDescription(msg.answer, "answer");
      peer.candidates.activate((candidate) => {
        // Native has no end-of-candidates API and rejects empty candidates.
        if (!candidate || !peer.valid()) return;
        try {
          peer.connection.addRemoteCandidate(candidate.candidate, candidate.sdpMid);
        } catch {
          // An unsupported interface (e.g. mDNS) must not poison other pairs.
        }
      });
    } catch {
      peer.close();
    }
  }

  candidate(msg: ControlMessage<"remote_file_peer_candidate">): void {
    const peer = this.peers.get(msg.peerId) ?? this.pending.get(msg.peerId);
    if (peer && matches(peer, msg)) peer.candidates.add(msg.candidate);
  }

  binding(msg: ControlMessage<"remote_file_peer_lease" | "remote_file_peer_revoke">): void {
    if (msg.type === "remote_file_peer_revoke") {
      for (const [id, pending] of this.pending) if (matches(pending, msg)) this.pending.delete(id);
    }
    for (const peer of this.peers.values()) {
      if (!matches(peer, msg)) continue;
      if (msg.type === "remote_file_peer_revoke") peer.close();
      else peer.renew();
    }
  }

  closeAll(): void {
    this.pending.clear();
    for (const peer of this.peers.values()) peer.close();
  }
}
