import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { DataChannel } from "node-datachannel";
import {
  DIRECT_FILE_CHANNEL,
  DIRECT_FILE_CHUNK_BYTES,
  DirectFileChannel,
  expectFileControl,
  sendDirectFile,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { RelayConnection } from "./relay-connection.js";
import { resolveRemoteFilePath } from "./remote-file-path.js";
import { FileUploadReceiver } from "./file-upload-receiver.js";
import type { SessionManager } from "./session-manager.js";

type DirectRequest = ControlMessage<"remote_file_direct_request">;
type PeerOffer = ControlMessage<"remote_file_peer_offer">;
type FilePeer = {
  clientId: string;
  ready: boolean;
  grants: Map<string, { request: DirectRequest; timer: NodeJS.Timeout }>;
  active: Set<() => void>;
  close(): void;
};

const MAX_PEERS = 64;
const MAX_TRANSFERS = 8;
const SETUP_TIMEOUT_MS = 10_000;
const TRANSFER_IDLE_TIMEOUT_MS = 60_000;

export class DirectFileTransfers {
  private readonly peers = new Map<string, FilePeer>();
  private readonly pending = new Set<string>();

  constructor(
    private readonly sessions: Pick<SessionManager, "getSession">,
    private readonly relay: Pick<RelayConnection, "sendRaw">,
    private readonly uploads = new FileUploadReceiver(),
  ) {}

  async accept({ requestId, offer, scope, clientId }: PeerOffer): Promise<void> {
    if (!clientId || this.peers.has(requestId) || this.pending.has(requestId)) return;
    const answer = (sdp?: string) =>
      this.relay.sendRaw(
        serializeControl({
          type: "remote_file_peer_answer",
          requestId,
          scope,
          clientId,
          answer: sdp,
        }),
      );
    if (this.peers.size + this.pending.size >= MAX_PEERS) {
      answer();
      return;
    }
    this.pending.add(requestId);
    try {
      const rtc = await import("node-datachannel");
      if (!this.pending.has(requestId)) return;
      const connection = new rtc.PeerConnection(requestId, { iceServers: [] });
      let control: DataChannel | undefined;
      const peer: FilePeer = {
        clientId,
        ready: false,
        grants: new Map(),
        active: new Set(),
        close: () => {
          if (!this.peers.delete(requestId)) return;
          clearTimeout(deadline);
          for (const { timer } of peer.grants.values()) clearTimeout(timer);
          peer.grants.clear();
          for (const close of peer.active) close();
          control?.close();
          connection.close();
        },
      };
      const deadline = setTimeout(peer.close, SETUP_TIMEOUT_MS);
      deadline.unref();
      this.peers.set(requestId, peer);
      connection.onStateChange((state) => {
        if (state === "failed" || state === "closed" || state === "disconnected") peer.close();
      });
      connection.onDataChannel((data) => {
        const label = data.getLabel();
        if (!control && label === DIRECT_FILE_CHANNEL) {
          control = data;
          const opened = () => {
            clearTimeout(deadline);
            peer.ready = true;
          };
          data.onClosed(peer.close);
          data.onError(peer.close);
          if (data.isOpen()) opened();
          else data.onOpen(opened);
          return;
        }
        const grant = peer.grants.get(label);
        if (!grant || !peer.ready) {
          data.close();
          return;
        }
        peer.grants.delete(label);
        clearTimeout(grant.timer);
        this.openTransfer(data, peer, grant.request);
      });
      connection.onGatheringStateChange((state) => {
        if (state !== "complete" || !this.peers.has(requestId)) return;
        const description = connection.localDescription();
        if (description?.type === "answer") answer(description.sdp);
      });
      connection.setRemoteDescription(offer, "offer");
    } catch {
      this.peers.get(requestId)?.close();
      answer();
    } finally {
      this.pending.delete(requestId);
    }
  }

  authorize(request: DirectRequest): void {
    const { requestId, peerId, clientId, sessionId } = request;
    const peer = this.peers.get(peerId);
    const load = [...this.peers.values()].reduce((n, p) => n + p.grants.size + p.active.size, 0);
    if (
      !peer?.ready ||
      peer.clientId !== clientId ||
      !this.sessions.getSession(sessionId) ||
      load >= MAX_TRANSFERS
    ) {
      this.relay.sendRaw(
        serializeControl({
          type: "remote_file_direct_response",
          requestId,
          error: "文件直连暂不可用",
        }),
      );
      return;
    }
    const channelId = randomUUID();
    const timer = setTimeout(() => peer.grants.delete(channelId), SETUP_TIMEOUT_MS);
    timer.unref();
    peer.grants.set(channelId, { request, timer });
    this.relay.sendRaw(
      serializeControl({ type: "remote_file_direct_response", requestId, channelId }),
    );
  }

  private openTransfer(
    data: DataChannel,
    peer: FilePeer,
    { sessionId, transfer }: DirectRequest,
  ): void {
    const session = this.sessions.getSession(sessionId);
    if (!session) {
      data.close();
      return;
    }
    const close = () => {
      if (!peer.active.delete(close)) return;
      clearTimeout(idle);
      channel.close();
      data.close();
    };
    const idle = setTimeout(close, TRANSFER_IDLE_TIMEOUT_MS);
    idle.unref();
    const channel = new DirectFileChannel((value) => {
      if (!data.isOpen()) throw new Error("文件直连已断开");
      idle.refresh();
      if (typeof value === "string") data.sendMessage(value);
      else data.sendMessageBinary(value);
    });
    peer.active.add(close);
    data.onClosed(close);
    data.onError(close);
    data.onMessage((value) => {
      idle.refresh();
      channel.receive(typeof value === "string" ? value : new Uint8Array(value));
    });
    const run = () => {
      const operation =
        transfer.direction === "upload"
          ? this.uploads.receive(channel, transfer)
          : this.sendDownload(channel, session.cwd, transfer.path);
      void operation.catch((error: unknown) => {
        try {
          channel.send({
            type: "error",
            message: (error instanceof Error ? error.message : "文件传输失败").slice(0, 512),
          });
        } catch {
          close();
        }
      });
    };
    if (data.isOpen()) run();
    else data.onOpen(run);
  }

  closeAll(): void {
    this.pending.clear();
    for (const peer of this.peers.values()) peer.close();
  }

  private async sendDownload(channel: DirectFileChannel, cwd: string, path: string): Promise<void> {
    const file = resolveRemoteFilePath(path, cwd);
    const metadata = await stat(file);
    if (!metadata.isFile()) throw new Error("路径不是普通文件");
    channel.send({ type: "ready", size: metadata.size });
    const ready = expectFileControl(await channel.read(), "ready");
    if (ready.size !== metadata.size) throw new Error("接收端的文件大小不一致");
    await sendDirectFile(
      channel,
      createReadStream(file, { highWaterMark: DIRECT_FILE_CHUNK_BYTES }),
      metadata.size,
    );
  }
}
