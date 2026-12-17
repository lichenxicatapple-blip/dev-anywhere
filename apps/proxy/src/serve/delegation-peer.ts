import { randomUUID } from "node:crypto";
import type { DataChannel, PeerConnection } from "node-datachannel";
import {
  DIRECT_FILE_CHUNK_BYTES,
  RemoteIceCandidates,
  expectFileControl,
  sendDirectFile,
  serializeControl,
  type DirectFileChannel,
  type DelegationPeerMessage,
} from "@dev-anywhere/shared";
import type { RelayConnection } from "./relay-connection.js";
import type { AttachmentTransfer } from "./delegation-file-sender.js";
import type { DelegationFileReceiver } from "./delegation-file-receiver.js";
import { FilePeerStun } from "./file-peer-stun.js";
import { activateIce, loadFileRtc, nativeFileChannel } from "./native-file-channel.js";

const SETUP_MS = 3500;
const READY_MS = 1200;
const STALL_MS = 6000;
const REPORT_MS = 500;
const MAX_PEERS = 32;
type Identity = { deliveryId: string; peerId: string };
type Relay = Pick<RelayConnection, "sendRawNow">;

/** One generation for an entire, ordered delivery. The first failure
 * retires it for good. No browser identity or file control API is involved. */
export class DelegationPeers {
  private readonly peers = new Map<string, DelegationPeer>();
  private readonly stun = new FilePeerStun();
  constructor(private readonly relay: Relay) {}

  private create(identity: Identity) {
    const { deliveryId } = identity;
    const peer = new DelegationPeer(identity, this.relay, this.stun, () =>
      this.peers.delete(deliveryId),
    );
    this.peers.set(deliveryId, peer);
    return peer;
  }

  offer(deliveryId: string) {
    if (this.peers.size >= MAX_PEERS || this.peers.has(deliveryId)) return;
    return this.create({ deliveryId, peerId: randomUUID() });
  }

  handle(message: DelegationPeerMessage, receiver: DelegationFileReceiver) {
    const { deliveryId, peerId } = message;
    const peer = this.peers.get(deliveryId);
    if (message.type === "agent_delegate_peer_offer") {
      if (peer) return;
      if (this.peers.size >= MAX_PEERS) {
        this.relay.sendRawNow(
          serializeControl({ type: "agent_delegate_peer_close", deliveryId, peerId }),
        );
        return;
      }
      const incoming = this.create({ deliveryId, peerId });
      if (!receiver.bindPeer(deliveryId, () => incoming.close(false))) return incoming.close();
      incoming.answer(message.offer, receiver);
      return;
    }
    if (peer?.identity.peerId === peerId) peer.handle(message);
  }

  disconnect() {
    for (const peer of this.peers.values()) peer.close(false);
  }
}

async function* chunks({ file, signal }: AttachmentTransfer, chunkBytes: number) {
  const { size } = file.manifest;
  file.verify();
  for (let offset = 0; offset < size; ) {
    signal.throwIfAborted();
    const bytes = await file.read(offset, Math.min(size - offset, chunkBytes));
    offset += bytes.length;
    yield bytes;
  }
  // sendDirectFile emits finish only after this check has succeeded.
  file.verify();
}

class DelegationPeer {
  private readonly remote = new RemoteIceCandidates();
  private connection?: PeerConnection;
  private channel?: DirectFileChannel;
  private timer?: NodeJS.Timeout;
  private ice?: ReturnType<FilePeerStun["select"]>;
  private closed = false;
  private interrupt?: () => void;
  private publication?: { index: number; confirm(): void };

  constructor(
    readonly identity: Identity,
    private readonly relay: Relay,
    private readonly stun: FilePeerStun,
    private readonly remove: () => void,
  ) {}

  private signal(message: DelegationPeerMessage) {
    if (!this.closed && !this.relay.sendRawNow(serializeControl(message))) this.close(false);
  }

  close(notify = true) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.remove();
    this.interrupt?.();
    this.channel?.close();
    this.connection?.close();
    if (notify)
      this.relay.sendRawNow(
        serializeControl({ type: "agent_delegate_peer_close", ...this.identity }),
      );
  }

  private arm(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (ms === SETUP_MS) this.ice?.finish("timeout");
      this.close();
    }, ms).unref();
  }

  handle(message: DelegationPeerMessage) {
    const pc = this.connection;
    switch (message.type) {
      case "agent_delegate_peer_close":
        this.ice?.finish("failed");
        return this.close(false);
      case "agent_delegate_peer_candidate":
        return this.remote.add(message.candidate);
      case "agent_delegate_peer_published":
        if (this.publication?.index === message.index) this.publication.confirm();
        return;
      case "agent_delegate_peer_answer":
        if (!pc || pc.signalingState() !== "have-local-offer") return;
        try {
          pc.setRemoteDescription(message.answer, "answer");
          activateIce(pc, this.remote, () => !this.closed);
        } catch {
          this.ice?.finish("failed");
          this.close();
        }
    }
  }

  private async connect(receiver?: DelegationFileReceiver) {
    const rtc = await loadFileRtc();
    if (this.closed) return;
    const local = new RemoteIceCandidates();
    const stun = this.stun.select(local, this.remote, "delegate");
    this.ice = stun;
    const pc = new rtc.PeerConnection(this.identity.peerId, {
      iceServers: [stun.url],
      maxMessageSize: DIRECT_FILE_CHUNK_BYTES,
    });
    this.connection = pc;
    pc.onLocalDescription((sdp, type) => {
      if (this.closed || type !== (receiver ? "answer" : "offer")) return;
      this.signal(
        receiver
          ? { type: "agent_delegate_peer_answer", ...this.identity, answer: sdp }
          : { type: "agent_delegate_peer_offer", ...this.identity, offer: sdp },
      );
      // Never allow a candidate to overtake the SDP that grants its generation.
      local.activate((candidate) =>
        this.signal({ type: "agent_delegate_peer_candidate", ...this.identity, candidate }),
      );
    });
    pc.onLocalCandidate((raw, sdpMid) => {
      if (this.closed) return;
      const candidate = raw.trim().replace(/^a=/u, "");
      if (candidate) local.add({ candidate, sdpMid });
    });
    pc.onGatheringStateChange((state) => {
      if (this.closed || state !== "complete") return;
      stun.gathered();
      local.add(null);
    });
    pc.onStateChange((state) => {
      if (this.closed) return;
      if (state === "connected") stun.finish("connected", pc);
      if (state === "failed" || state === "closed" || state === "disconnected") {
        stun.finish("failed");
        this.close();
      }
    });
    pc.onDataChannel((data) => {
      if (this.closed || !receiver) return data.close();
      const open = () => {
        if (this.closed) return data.close();
        void this.accept(data, receiver).catch(() => this.close());
      };
      if (data.isOpen()) open();
      else data.onOpen(open);
    });
    return pc;
  }

  answer(offer: string, receiver: DelegationFileReceiver) {
    this.arm(SETUP_MS);
    void this.connect(receiver)
      .then((pc) => {
        if (!pc || this.closed) return;
        pc.setRemoteDescription(offer, "offer");
        activateIce(pc, this.remote, () => !this.closed);
      })
      .catch(() => {
        if (!this.closed) this.ice?.finish("failed");
        this.close();
      });
  }

  private attach(data: DataChannel) {
    const channel = nativeFileChannel(data);
    this.channel = channel;
    data.onClosed(() => channel.close());
    data.onError(() => channel.close());
    data.onMessage((value) =>
      channel.receive(value instanceof ArrayBuffer ? new Uint8Array(value) : value),
    );
    return channel;
  }

  private async accept(data: DataChannel, receiver: DelegationFileReceiver) {
    const match = /^delegate:(0|[1-9]\d{0,9})$/u.exec(data.getLabel());
    if (!match || this.channel) throw new Error("无效的委派文件通道");
    clearTimeout(this.timer);
    this.ice?.finish("connected", this.connection);
    const channel = this.attach(data);
    const index = Number(match[1]);
    let lastReport = -Infinity;
    await receiver.receiveDirect(this.identity.deliveryId, index, channel, {
      written: (offset) => {
        const now = performance.now();
        if (now - lastReport < REPORT_MS) return;
        lastReport = now;
        this.signal({ type: "agent_delegate_peer_progress", ...this.identity, index, offset });
      },
      published: () =>
        this.signal({ type: "agent_delegate_peer_published", ...this.identity, index }),
    });
    // The sender closes the channel after observing saved, to avoid dropping it.
    this.channel = undefined;
  }

  async send(transfer: AttachmentTransfer): Promise<boolean> {
    if (this.closed) return false;
    const { file, index, signal, written } = transfer;
    const abort = () => this.close();
    signal.addEventListener("abort", abort, { once: true });
    const interrupted = new Promise<false>((resolve) => {
      this.interrupt = () => resolve(false);
    });
    this.arm(this.connection ? READY_MS : SETUP_MS);
    try {
      signal.throwIfAborted();
      const pc = this.connection ?? (await Promise.race([this.connect(), interrupted]));
      if (!pc || this.closed) return false;
      const data = pc.createDataChannel(`delegate:${index}`);
      const channel = this.attach(data);
      // A cold ICE budget must not hide a missing ready on connected SCTP.
      let waiting = true;
      const opened = () => {
        if (this.closed || !waiting) return;
        this.ice?.finish("connected", this.connection);
        this.arm(READY_MS);
      };
      if (data.isOpen()) opened();
      else data.onOpen(opened);
      const ready = expectFileControl(await channel.read(), "ready");
      waiting = false;
      const { size } = file.manifest;
      if (ready.size !== size) throw new Error("委派文件大小不一致");

      this.arm(STALL_MS);
      const published = new Promise<true>((resolve) => {
        this.publication = {
          index,
          confirm: () => {
            // A published file has no further data in flight. Bound a lost
            // SCTP saved receipt independently from a slow transfer.
            this.arm(READY_MS);
            resolve(true);
          },
        };
      });
      await sendDirectFile(channel, chunks(transfer, channel.chunkBytes), size, (offset) => {
        this.timer?.refresh();
        written(offset);
      });
      if (this.closed) return false;
      // SCTP saved and the destination's control receipt can arrive in either
      // order. Do not advance the index until Relay has accepted publication.
      this.arm(READY_MS);
      if (!(await Promise.race([published, interrupted])) || this.closed) return false;
      clearTimeout(this.timer);
      this.channel = undefined;
      channel.close();
      data.close();
      if (size) written(size);
      return true;
    } catch {
      if (!this.closed) this.ice?.finish("failed");
      this.close();
      return false;
    } finally {
      signal.removeEventListener("abort", abort);
      this.publication = undefined;
      this.interrupt = undefined;
    }
  }
}
