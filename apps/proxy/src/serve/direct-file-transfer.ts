import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { DataChannel, PeerConnection } from "node-datachannel";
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
const MAX_PEERS = 8;
const PEER_IDLE_TIMEOUT_MS = 60_000;

export class DirectFileTransfers {
  private readonly peers = new Map<string, () => void>();
  private readonly pending = new Set<string>();

  constructor(
    private readonly sessions: Pick<SessionManager, "getSession">,
    private readonly relay: Pick<RelayConnection, "sendRaw">,
    private readonly uploads = new FileUploadReceiver(),
  ) {}

  async accept(message: DirectRequest): Promise<void> {
    const { requestId, sessionId, offer, transfer } = message;
    if (this.pending.has(requestId) || this.peers.has(requestId)) return;
    const answer = (response: { answer: string } | { error: string }) => {
      this.relay.sendRaw(
        serializeControl({ type: "remote_file_direct_response", requestId, ...response }),
      );
    };
    const session = this.sessions.getSession(sessionId);
    if (!session || this.peers.size + this.pending.size >= MAX_PEERS) {
      answer({ error: session ? "当前文件传输连接过多" : "会话不存在" });
      return;
    }

    this.pending.add(requestId);
    let peer: PeerConnection | undefined;
    try {
      const rtc = await import("node-datachannel");
      if (!this.pending.has(requestId)) return;
      peer = new rtc.PeerConnection(requestId, {
        iceServers: [],
      });
      const connection = peer;
      let channel: DirectFileChannel | undefined;
      let chosenDataChannel = false;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clearTimeout(idle);
        this.peers.delete(requestId);
        channel?.close();
        connection.close();
      };
      const idle = setTimeout(close, PEER_IDLE_TIMEOUT_MS);
      idle.unref();
      this.peers.set(requestId, close);
      connection.onStateChange((state) => {
        if (state === "failed" || state === "closed") close();
      });
      connection.onDataChannel((dataChannel: DataChannel) => {
        if (closed || chosenDataChannel || dataChannel.getLabel() !== DIRECT_FILE_CHANNEL) {
          dataChannel.close();
          return;
        }
        chosenDataChannel = true;
        channel = new DirectFileChannel((value) => {
          if (closed || !dataChannel.isOpen()) throw new Error("文件直连已断开");
          idle.refresh();
          if (typeof value === "string") dataChannel.sendMessage(value);
          else dataChannel.sendMessageBinary(value);
        });
        const fileChannel = channel;
        dataChannel.onClosed(close);
        dataChannel.onError(close);
        dataChannel.onMessage((data) => {
          if (closed) return;
          idle.refresh();
          fileChannel.receive(typeof data === "string" ? data : new Uint8Array(data));
        });
        const run = () => {
          idle.refresh();
          const operation =
            transfer.direction === "upload"
              ? this.uploads.receive(fileChannel, transfer)
              : this.sendDownload(fileChannel, session.cwd, transfer.path);
          void operation.catch((error: unknown) => {
            if (closed) return;
            try {
              fileChannel.send({
                type: "error",
                message: (error instanceof Error ? error.message : "文件传输失败").slice(0, 512),
              });
            } catch {
              close();
            }
          });
        };
        if (dataChannel.isOpen()) run();
        else dataChannel.onOpen(run);
      });
      connection.onGatheringStateChange((state) => {
        if (state !== "complete" || closed) return;
        const description = connection.localDescription();
        if (description?.type === "answer") answer({ answer: description.sdp });
      });
      connection.setRemoteDescription(offer, "offer");
    } catch {
      this.peers.get(requestId)?.();
      if (!this.peers.has(requestId) && peer && peer.state() !== "closed") peer.close();
      answer({ error: "开发机无法建立文件直连" });
    } finally {
      this.pending.delete(requestId);
    }
  }

  closeAll(): void {
    this.pending.clear();
    for (const close of this.peers.values()) close();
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
