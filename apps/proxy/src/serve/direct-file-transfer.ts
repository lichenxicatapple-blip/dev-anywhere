import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { Socket } from "node:net";
import type { DataChannel, PeerConnection } from "node-datachannel";
import {
  DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX,
  IdSchema,
  type PreviewScope,
  DIRECT_FILE_CHANNEL,
  DIRECT_FILE_CHUNK_BYTES,
  DIRECT_FILE_PEER_READY,
  DirectFileChannel,
  expectFileControl,
  isPrivateLanIpv4,
  sendDirectFile,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import { forwardDirectPreview } from "./device-preview/direct-preview-media.js";
import type { RelayConnection } from "./relay-connection.js";
import { resolveRemoteFilePath } from "./remote-file-path.js";
import { FileUploadReceiver } from "./file-upload-receiver.js";
import { isLanDownloadOrigin, openLanDownload, waitForLanDownloadSaved } from "./lan-download.js";
import type { SessionManager } from "./session-manager.js";

type DirectRequest = ControlMessage<"remote_file_direct_request">;
type PeerStart = ControlMessage<"remote_file_peer_start">;
type PeerAnswer = ControlMessage<"remote_file_peer_answer">;
type FilePeer = {
  clientId: string;
  scope: PeerStart["scope"];
  connection: PeerConnection;
  control?: DataChannel;
  ready: boolean;
  media: Set<AbortController>;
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
    private readonly previewSource?: (
      leaseId: string,
      clientId: string,
      scope: PreviewScope,
    ) => Socket | undefined,
  ) {}

  async start({ requestId, scope, clientId }: PeerStart): Promise<void> {
    if (!clientId || this.peers.has(requestId) || this.pending.has(requestId)) return;
    const offer = (sdp?: string) =>
      this.relay.sendRaw(
        serializeControl({
          type: "remote_file_peer_offer",
          requestId,
          scope,
          clientId,
          offer: sdp,
        }),
      );
    if (this.peers.size + this.pending.size >= MAX_PEERS) {
      offer();
      return;
    }
    this.pending.add(requestId);
    try {
      const rtc = await import("node-datachannel");
      if (!this.pending.has(requestId)) return;
      const connection = new rtc.PeerConnection(requestId, { iceServers: [] });
      const peer: FilePeer = {
        clientId,
        scope,
        connection,
        ready: false,
        grants: new Map(),
        media: new Set(),
        active: new Set(),
        close: () => {
          if (this.peers.get(requestId) !== peer) return;
          this.peers.delete(requestId);
          clearTimeout(deadline);
          for (const { timer } of peer.grants.values()) clearTimeout(timer);
          peer.grants.clear();
          for (const close of peer.active) close();
          for (const controller of peer.media) controller.abort();
          peer.control?.close();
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
        if (label.startsWith(DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX)) {
          const leaseId = label.slice(DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX.length);
          const source = this.previewSource;
          const load = [...this.peers.values()].reduce((n, p) => n + p.media.size, 0);
          if (
            !peer.ready ||
            !source ||
            !IdSchema.safeParse(leaseId).success ||
            load >= MAX_TRANSFERS
          ) {
            data.close();
            return;
          }
          const controller = new AbortController();
          peer.media.add(controller);
          forwardDirectPreview(
            data,
            () => source(leaseId, peer.clientId, peer.scope),
            controller.signal,
            () => peer.media.delete(controller),
          );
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
        if (state !== "complete" || this.peers.get(requestId) !== peer) return;
        const description = connection.localDescription();
        if (description?.type === "offer") offer(description.sdp);
      });
      // Let the Proxy nominate the route. Android's two Wi-Fi candidates can stall
      // the same transport when the browser is the offerer.
      const channel = connection.createDataChannel(DIRECT_FILE_CHANNEL);
      peer.control = channel;
      const opened = () => {
        if (this.peers.get(requestId) !== peer) return;
        clearTimeout(deadline);
        peer.ready = true;
        try {
          channel.sendMessage(DIRECT_FILE_PEER_READY);
        } catch {
          peer.close();
        }
      };
      channel.onClosed(peer.close);
      channel.onError(peer.close);
      if (channel.isOpen()) opened();
      else channel.onOpen(opened);
    } catch {
      this.peers.get(requestId)?.close();
      offer();
    } finally {
      this.pending.delete(requestId);
    }
  }

  answer({ requestId, clientId, scope, answer }: PeerAnswer): void {
    const peer = this.peers.get(requestId);
    if (
      !peer ||
      peer.clientId !== clientId ||
      peer.scope.proxyId !== scope.proxyId ||
      peer.scope.bindingId !== scope.bindingId ||
      peer.connection.signalingState() !== "have-local-offer"
    ) {
      return;
    }
    try {
      peer.connection.setRemoteDescription(answer, "answer");
    } catch {
      peer.close();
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
    const controller = new AbortController();
    let usingHttp = false;
    let idle: NodeJS.Timeout | undefined;
    const pauseIdle = () => {
      clearTimeout(idle);
      idle = undefined;
    };
    const close = () => {
      if (!peer.active.delete(close)) return;
      pauseIdle();
      controller.abort();
      channel.close();
      data.close();
    };
    const markActive = () => {
      if (controller.signal.aborted) return;
      if (idle) idle.refresh();
      else idle = setTimeout(close, TRANSFER_IDLE_TIMEOUT_MS).unref();
    };
    markActive();
    const channel = new DirectFileChannel((value) => {
      if (!data.isOpen()) throw new Error("文件直连已断开");
      idle?.refresh();
      if (typeof value === "string") data.sendMessage(value);
      else data.sendMessageBinary(value);
    });
    peer.active.add(close);
    data.onClosed(close);
    data.onError(close);
    data.onMessage((value) => {
      if (!usingHttp) idle?.refresh();
      channel.receive(typeof value === "string" ? value : new Uint8Array(value));
    });
    const run = () => {
      const operation =
        transfer.direction === "upload"
          ? this.uploads.receive(channel, transfer)
          : this.sendDownload(channel, session.cwd, transfer, {
              connection: peer.connection,
              signal: controller.signal,
              onActivity: markActive,
              onPermissionPrompt: pauseIdle,
              onLanUse: () => {
                usingHttp = true;
              },
            });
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

  private async sendDownload(
    channel: DirectFileChannel,
    cwd: string,
    { path, range }: Extract<DirectRequest["transfer"], { direction: "download" }>,
    network: {
      connection: PeerConnection;
      signal: AbortSignal;
      onActivity: () => void;
      onPermissionPrompt: () => void;
      onLanUse: () => void;
    },
  ): Promise<void> {
    const file = resolveRemoteFilePath(path, cwd);
    const metadata = await stat(file);
    if (!metadata.isFile()) throw new Error("路径不是普通文件");
    if (range && range.size !== metadata.size) throw new Error("预览文件大小已改变");
    const size = range ? range.end - range.start + 1 : metadata.size;
    const pair = !range && size > 0 ? network.connection.getSelectedCandidatePair() : null;
    const lan =
      pair?.local.type === "host" &&
      pair.remote.type === "host" &&
      isPrivateLanIpv4(pair.local.address) &&
      isPrivateLanIpv4(pair.remote.address)
        ? { localAddress: pair.local.address, remoteAddress: pair.remote.address }
        : undefined;
    channel.send({ type: "ready", size, ...(lan && { lanDownload: true as const }) });
    const ready = expectFileControl(await channel.read(), "ready");
    if (ready.size !== size) throw new Error("接收端的文件大小不一致");
    if (lan && ready.lanOrigin) {
      const download = isLanDownloadOrigin(ready.lanOrigin)
        ? await openLanDownload({
            ...lan,
            file,
            size,
            origin: ready.lanOrigin,
            signal: network.signal,
            onActivity: network.onActivity,
          }).catch(() => undefined)
        : undefined;
      try {
        channel.send({ type: "lan-download", source: download?.source });
        if (download) {
          if (ready.lanPermissionPending) network.onPermissionPrompt();
          const decision = await channel.read();
          network.onActivity();
          if (decision instanceof Uint8Array || decision.type !== "lan-fallback") {
            expectFileControl(decision, "lan-use");
            network.onLanUse();
            await waitForLanDownloadSaved(channel, size, network.onActivity);
            return;
          }
        }
      } finally {
        download?.close();
      }
    }
    await sendDirectFile(
      channel,
      createReadStream(file, {
        start: range?.start,
        end: range?.end,
        highWaterMark: DIRECT_FILE_CHUNK_BYTES,
      }),
      size,
    );
  }
}
