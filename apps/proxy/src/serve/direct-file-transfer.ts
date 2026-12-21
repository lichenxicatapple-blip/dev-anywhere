import type { DesktopChannelHandler } from "./remote-desktop/desktop-media.js";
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
import { loadFileRtc, activateIce } from "./native-file-channel.js";
import { FilePeerControl, type PreviewSource } from "./file-peer-control.js";
import { FilePeerStun } from "./file-peer-stun.js";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import type { RelayConnection } from "./relay-connection.js";
import type { SessionManager } from "./session-manager.js";

type Start = ControlMessage<"remote_file_peer_start">;
type Binding = { clientId: string; scope: PreviewScope };
type Pending = Binding & { candidates: RemoteIceCandidates };
type FilePeer = Pending & {
  peerId: string;
  connection: PeerConnection;
  renew(): void;
  retire(): void;
  fail(): void;
  close(): void;
  valid(): boolean;
};

const MAX_PEERS = 64;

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
    previewSource?: PreviewSource,
    desktop?: DesktopChannelHandler,
  ) {
    this.files = new FilePeerControl(sessions, uploads, previewSource, desktop);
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
    let attempt: ReturnType<FilePeerStun["select"]> | undefined;
    try {
      const rtc = await loadFileRtc();
      if (this.pending.get(peerId) !== pending) return;
      const local = new RemoteIceCandidates();
      const stun = this.stun.select(local, pending.candidates, "file");
      attempt = stun;
      const connection = new rtc.PeerConnection(peerId, {
        iceServers: [stun.url],
        maxMessageSize: DIRECT_FILE_CHUNK_BYTES,
      });
      const lifetime = new AbortController();
      let expires = performance.now() + FILE_PEER_LEASE_MS;
      const peer: FilePeer = {
        peerId,
        ...pending,
        connection,
        valid: () => {
          if (performance.now() >= expires) peer.close();
          return this.peers.get(peerId) === peer;
        },
        retire: () => files.retire(),
        fail: () => {
          if (!peer.valid()) return;
          stun.finish("failed");
          peer.close();
        },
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
      const health = setTimeout(stun.gathered, FILE_PEER_SETUP_MS).unref();
      const setup = setTimeout(() => {
        stun.finish("timeout");
        peer.close();
      }, FILE_PEER_SETUP_MS).unref();
      const lease = setTimeout(peer.close, FILE_PEER_LEASE_MS).unref();
      this.peers.set(peerId, peer);
      connection.onStateChange((state) => {
        if (state === "failed" || state === "closed") peer.fail();
      });
      connection.onLocalDescription((sdp, type) => {
        if (type === "offer" && peer.valid() && !offer(sdp)) peer.close();
      });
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
        if (candidate) local.add({ candidate, sdpMid });
      });
      connection.onGatheringStateChange((state) => {
        if (state !== "complete" || !peer.valid()) return;
        clearTimeout(health);
        stun.gathered();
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
          stun.finish("connected", connection);
        } catch {
          peer.fail();
        }
      };
      control.onClosed(peer.fail);
      control.onError(peer.fail);
      if (control.isOpen()) opened();
      else control.onOpen(opened);
    } catch {
      if (this.pending.get(peerId) !== pending) return;
      attempt?.finish("failed");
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
      activateIce(peer.connection, peer.candidates, peer.valid);
    } catch {
      peer.fail();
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
