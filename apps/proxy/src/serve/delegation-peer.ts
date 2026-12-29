import { randomUUID } from "node:crypto";
import type { DataChannel, PeerConnection } from "node-datachannel";
import {
  DIRECT_FILE_CHUNK_BYTES,
  DELEGATION_RECORD_OVERHEAD,
  RelayControlSchema,
  RemoteIceCandidates,
  expectFileControl,
  sendDirectFile,
  serializeControl,
  DirectFileChannel,
  type DelegationPeerMessage,
} from "@dev-anywhere/shared";
import type { RelayConnection } from "./relay-connection.js";
import type { DelegationCipher } from "../common/delegation-crypto.js";
import { readRecord, type AttachmentTransfer } from "./delegation-file-sender.js";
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
  constructor(
    private readonly relay: Relay,
    private readonly invalid: (deliveryId: string) => void,
  ) {}

  private create(identity: Identity, cipher?: DelegationCipher) {
    const { deliveryId } = identity;
    const peer = new DelegationPeer(
      identity,
      this.relay,
      this.stun,
      () => this.peers.delete(deliveryId),
      () => this.invalid(deliveryId),
      cipher,
    );
    this.peers.set(deliveryId, peer);
    return peer;
  }

  offer(deliveryId: string, cipher?: DelegationCipher) {
    if (this.peers.size >= MAX_PEERS || this.peers.has(deliveryId)) return;
    return this.create({ deliveryId, peerId: randomUUID() }, cipher);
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
      const incoming = this.create({ deliveryId, peerId }, receiver.peerCipher(deliveryId));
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

async function* chunks({ file, signal, cipher }: AttachmentTransfer, chunkBytes: number) {
  const { size } = file.manifest;
  file.verify();
  for (let offset = 0; offset < size; ) {
    signal.throwIfAborted();
    const bytes = cipher
      ? await readRecord(file, offset)
      : await file.read(offset, Math.min(size - offset, chunkBytes));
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
    private readonly invalid: () => void,
    private readonly cipher?: DelegationCipher,
  ) {}

  private signal(message: DelegationPeerMessage) {
    if (this.closed) return;
    if (this.cipher) {
      const { type, peerId } = message;
      if (type === "agent_delegate_peer_offer")
        message = { ...message, offer: this.cipher.encrypt(type, message.offer, peerId) };
      else if (type === "agent_delegate_peer_answer")
        message = { ...message, answer: this.cipher.encrypt(type, message.answer, peerId) };
      else if (type === "agent_delegate_peer_candidate")
        message = { ...message, candidate: this.cipher.encrypt(type, message.candidate, peerId) };
    }
    if (!this.relay.sendRawNow(serializeControl(message))) this.close(false);
  }

  private reject() {
    this.close(false);
    this.invalid();
  }

  // Authenticate the entire SDP (including every DTLS fingerprint and
  // in-band ICE candidate) before it can reach the native WebRTC stack.
  private sdp(kind: "offer" | "answer", value: string | { ciphertext: string }) {
    if (!this.cipher && typeof value === "string") return value;
    if (!this.cipher || typeof value === "string") throw new Error("委派 SDP 加密状态不匹配");
    const text = this.cipher.decrypt("agent_delegate_peer_" + kind, value, this.identity.peerId);
    if (typeof text !== "string" || text.length > 65536 || !/^a=fingerprint:/mu.test(text))
      throw new Error("委派 SDP 指纹无效");
    return text;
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
      case "agent_delegate_peer_candidate": {
        try {
          const { candidate } = message;
          if (candidate && "ciphertext" in candidate) {
            if (!this.cipher) return this.reject();
            const value = this.cipher.decrypt(message.type, candidate, message.peerId);
            const parsed = RelayControlSchema.parse({ ...message, candidate: value });
            if (
              parsed.type !== message.type ||
              (parsed.candidate && "ciphertext" in parsed.candidate)
            )
              return this.reject();
            return this.remote.add(parsed.candidate);
          }
          if (this.cipher) return this.reject();
          return this.remote.add(candidate);
        } catch {
          return this.reject();
        }
      }
      case "agent_delegate_peer_published":
        if (this.publication?.index === message.index) this.publication.confirm();
        return;
      case "agent_delegate_peer_answer":
        if (!pc || pc.signalingState() !== "have-local-offer") return;
        try {
          pc.setRemoteDescription(this.sdp("answer", message.answer), "answer");
          activateIce(pc, this.remote, () => !this.closed);
        } catch {
          if (this.cipher) return this.reject();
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
      maxMessageSize: DIRECT_FILE_CHUNK_BYTES + (this.cipher ? DELEGATION_RECORD_OVERHEAD : 0),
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

  answer(value: string | { ciphertext: string }, receiver: DelegationFileReceiver) {
    let offer: string;
    try {
      offer = this.sdp("offer", value);
    } catch {
      return this.reject();
    }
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

  private attach(
    data: DataChannel,
    records?: ReturnType<DelegationCipher["records"]>,
    sending = false,
  ) {
    let offset = 0;
    // DirectFileChannel's ACKs, windows and disk offsets stay in plaintext
    // units. Only the native SCTP boundary sees the extra record overhead.
    const channel =
      records && sending
        ? new DirectFileChannel(
            (frame) => {
              if (!data.isOpen()) throw new Error("文件直连已断开");
              let sent: boolean;
              if (typeof frame === "string") sent = data.sendMessage(frame);
              else {
                sent = data.sendMessageBinary(records.encrypt(offset, frame));
                offset += frame.byteLength;
              }
              if (!sent && !data.bufferedAmount()) throw new Error("文件直连发送失败");
            },
            {
              maxMessageSize: DIRECT_FILE_CHUNK_BYTES,
              bufferedAmount: () => data.bufferedAmount(),
              onLow(threshold, notify) {
                data.setBufferedAmountLowThreshold(threshold);
                data.onBufferedAmountLow(notify);
              },
            },
          )
        : nativeFileChannel(data);
    this.channel = channel;
    data.onClosed(() => channel.close());
    data.onError(() => channel.close());
    data.onMessage((value) => {
      if (this.closed || this.channel !== channel) return;
      const frame = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
      if (!records || typeof frame === "string") return channel.receive(frame);
      if (sending) return this.reject();
      try {
        const bytes = records.decrypt(offset, frame);
        offset += bytes.byteLength;
        channel.receive(bytes);
      } catch {
        this.reject();
      }
    });
    return channel;
  }

  private async accept(data: DataChannel, receiver: DelegationFileReceiver) {
    const match = /^delegate:(0|[1-9]\d{0,9})$/u.exec(data.getLabel());
    if (!match || this.channel) throw new Error("无效的委派文件通道");
    clearTimeout(this.timer);
    this.ice?.finish("connected", this.connection);
    const index = Number(match[1]);
    const channel = this.attach(
      data,
      receiver.directRecords(this.identity.deliveryId, index, this.identity.peerId),
    );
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
      const channel = this.attach(
        data,
        this.cipher?.records(this.identity.peerId, index, file.manifest.size),
        true,
      );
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
      // Before the answer arrives the native API reports a default 64 KiB.
      // Check the negotiated wire limit only after opening the channel.
      if (
        this.cipher &&
        data.maxMessageSize() < Math.min(size, DIRECT_FILE_CHUNK_BYTES) + DELEGATION_RECORD_OVERHEAD
      )
        throw new Error("委派直连记录长度超限");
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
