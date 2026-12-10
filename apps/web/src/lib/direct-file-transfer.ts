import { onFileNetworkChange } from "./file-network";
import { getLanDownloadPermission, openLanDownload, receiveLanDownload } from "./lan-download";
import {
  DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX,
  DIRECT_FILE_CHANNEL,
  DIRECT_FILE_CHUNK_BYTES,
  DIRECT_FILE_PEER_READY,
  DirectFileChannel,
  DirectFileConnectionError,
  expectFileControl,
  receiveDirectFile,
  sendDirectFile,
  type RelayUploadReason,
  type RemoteFileDirectRange,
} from "@dev-anywhere/shared";

export type FileTransferOptions = {
  signal?: AbortSignal;
  onTransport?: (
    transport: "direct" | "cloudflare" | "relay",
    relayReason?: RelayUploadReason,
  ) => void;
  onProgress?: (bytes: number, size: number) => void;
};

const ICE_GATHER_MS = 600;
const CONNECT_TIMEOUT_MS = 1_800;
const TRANSFER_IDLE_TIMEOUT_MS = 60_000;

function eventOrTimeout(
  target: EventTarget,
  event: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const complete = (received: boolean) => {
      cleanup();
      resolve(received);
    };
    const onEvent = () => complete(true);
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    const cleanup = () => {
      clearTimeout(timer);
      target.removeEventListener(event, onEvent);
      signal.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => complete(false), timeoutMs);
    target.addEventListener(event, onEvent, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

type PeerSignaling = {
  requestOffer(id: string, signal: AbortSignal): Promise<string | undefined>;
  sendAnswer(id: string, answer: string): boolean;
};
type WarmPeer = {
  id: string;
  pc: RTCPeerConnection;
  control: RTCDataChannel;
  active: number;
  close(): void;
};
type PeerFileConnection = {
  channel: DirectFileChannel;
  connection: RTCPeerConnection;
  signal: AbortSignal;
  setWaitingForPermission(waiting: boolean): void;
  onLanProgress(received: number, written: number): void;
  close(completed?: boolean): void;
};

function waitForReadyChannel(
  peer: RTCPeerConnection,
  signal: AbortSignal,
): Promise<RTCDataChannel | undefined> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
    peer.addEventListener(
      "datachannel",
      ({ channel }) => {
        if (channel.label !== DIRECT_FILE_CHANNEL) {
          channel.close();
          return;
        }
        channel.addEventListener(
          "message",
          ({ data }) => {
            // The browser can receive the channel before the Proxy can accept file grants.
            if (data === DIRECT_FILE_PEER_READY) resolve(channel);
          },
          { signal, once: true },
        );
      },
      { signal },
    );
  });
}

export class DirectFileRoute {
  private peer?: WarmPeer;
  private readonly peerEvents = new EventTarget();
  private readonly failedPreviewPeers = new WeakSet<WarmPeer>();
  private binding?: AbortController;
  private probe?: AbortController;
  private retry?: ReturnType<typeof setTimeout>;

  get ready(): boolean {
    return this.peer?.control.readyState === "open" && this.peer.pc.connectionState === "connected";
  }

  reset(): void {
    this.binding?.abort();
    this.probe?.abort();
    this.peer = undefined;
    clearTimeout(this.retry);
  }

  start(signaling: PeerSignaling): void {
    this.reset();
    if (typeof RTCPeerConnection === "undefined") return;
    const binding = new AbortController();
    this.binding = binding;
    let retryMs = 15_000;
    const schedule = () => {
      clearTimeout(this.retry);
      if (binding.signal.aborted || navigator.onLine === false || document.hidden) return;
      this.retry = setTimeout(refresh, retryMs);
      retryMs = Math.min(300_000, retryMs * 2);
    };
    const refresh = () => {
      clearTimeout(this.retry);
      this.probe?.abort();
      this.probe = undefined;
      const previous = this.peer;
      this.peer = undefined;
      if (previous && previous.active === 0) previous.close();
      if (binding.signal.aborted || navigator.onLine === false) return;
      const probe = new AbortController();
      this.probe = probe;
      const signal = AbortSignal.any([
        probe.signal,
        binding.signal,
        AbortSignal.timeout(CONNECT_TIMEOUT_MS),
      ]);
      void this.connect(signaling, signal, binding.signal, (peer) => {
        if (this.peer !== peer) return;
        this.peer = undefined;
        schedule();
      }).then((peer) => {
        if (binding.signal.aborted || probe.signal.aborted) {
          peer?.close();
          return;
        }
        this.probe = undefined;
        if (peer) {
          this.peer = peer;
          this.peerEvents.dispatchEvent(new Event("ready"));
          retryMs = 15_000;
        } else schedule();
      });
    };
    onFileNetworkChange(refresh, binding.signal);
    document.addEventListener(
      "visibilitychange",
      () => {
        if (!document.hidden && !this.ready && !this.probe) refresh();
      },
      { signal: binding.signal },
    );
    refresh();
  }

  private async connect(
    signaling: PeerSignaling,
    signal: AbortSignal,
    binding: AbortSignal,
    lost: (peer: WarmPeer) => void,
  ): Promise<WarmPeer | undefined> {
    let pc: RTCPeerConnection | undefined;
    let established = false;
    try {
      const id = crypto.randomUUID();
      const offer = await signaling.requestOffer(id, signal);
      signal.throwIfAborted();
      if (!offer) return;
      pc = new RTCPeerConnection({ iceServers: [] });
      const connection = pc;
      const ready = waitForReadyChannel(connection, signal);
      await pc.setRemoteDescription({ type: "offer", sdp: offer });
      await pc.setLocalDescription(await pc.createAnswer());
      const gatherUntil = performance.now() + ICE_GATHER_MS;
      while (pc.iceGatheringState !== "complete") {
        const remaining = gatherUntil - performance.now();
        if (
          remaining <= 0 ||
          !(await eventOrTimeout(pc, "icegatheringstatechange", signal, remaining))
        )
          break;
      }
      const answer = pc.localDescription?.sdp;
      signal.throwIfAborted();
      if (!answer?.includes("a=candidate:") || !signaling.sendAnswer(id, answer)) return;
      const control = await ready;
      signal.throwIfAborted();
      if (control?.readyState !== "open") return;
      const close = () => {
        binding.removeEventListener("abort", close);
        if (connection.signalingState !== "closed") connection.close();
      };
      const peer: WarmPeer = { id, pc, control, active: 0, close };
      const disconnected = () => {
        if (
          ["closed", "failed", "disconnected"].includes(connection.connectionState) ||
          ["closed", "failed", "disconnected"].includes(connection.iceConnectionState) ||
          control.readyState === "closed"
        ) {
          lost(peer);
          close();
        }
      };
      pc.addEventListener("connectionstatechange", disconnected);
      pc.addEventListener("iceconnectionstatechange", disconnected);
      control.addEventListener("close", disconnected);
      binding.addEventListener("abort", close, { once: true });
      established = true;
      return peer;
    } catch {
      return;
    } finally {
      if (!established) pc?.close();
    }
  }

  /** Open a media channel on the bound peer as soon as one is ready. The Proxy validates the
   * active Relay lease before serving any bytes. Files keep their own independent channels. */
  watchDevicePreview(
    leaseId: string,
    signal: AbortSignal,
    onChannel: (channel: RTCDataChannel, markUnreachable: () => void) => void,
  ): void {
    if (signal.aborted) return;
    const open = () => {
      const peer = this.peer;
      if (!peer || this.failedPreviewPeers.has(peer) || !this.ready || signal.aborted) return;
      let channel: RTCDataChannel;
      try {
        channel = peer.pc.createDataChannel(DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX + leaseId);
      } catch {
        return;
      }
      peer.active++;
      channel.binaryType = "arraybuffer";
      const close = () => {
        signal.removeEventListener("abort", close);
        channel.removeEventListener("close", close);
        channel.close();
        if (--peer.active === 0 && this.peer !== peer) peer.close();
      };
      channel.addEventListener("close", close, { once: true });
      signal.addEventListener("abort", close, { once: true });
      onChannel(channel, () => this.failedPreviewPeers.add(peer));
    };
    this.peerEvents.addEventListener("ready", open, { signal });
    open();
  }

  async open(
    url: string,
    signal?: AbortSignal,
    range?: RemoteFileDirectRange,
  ): Promise<PeerFileConnection | undefined> {
    signal?.throwIfAborted();
    const peer = this.peer;
    if (!peer || !this.ready) return;
    peer.active++;
    const lifetime = new AbortController();
    let data: RTCDataChannel | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let report: ReturnType<typeof setTimeout> | undefined;
    let reportedAt = performance.now();
    let waitingForPermission = false;
    let progress: { type: "lan-progress"; received: number; written: number } | undefined;
    let closed = false;
    const dispose = (completed = false) => {
      if (closed) return;
      closed = true;
      clearTimeout(idle);
      clearTimeout(report);
      signal?.removeEventListener("abort", close);
      if (!completed)
        lifetime.abort(signal?.reason ?? new DirectFileConnectionError("文件直连已断开"));
      channel.close();
      data?.close();
      if (--peer.active === 0 && this.peer !== peer) peer.close();
    };
    const close = () => dispose();
    const resetIdle = () => {
      clearTimeout(idle);
      if (!closed && !waitingForPermission) idle = setTimeout(close, TRANSFER_IDLE_TIMEOUT_MS);
    };
    const channel = new DirectFileChannel((value) => {
      if (data?.readyState !== "open") throw new DirectFileConnectionError("文件直连已断开");
      if (!progress) resetIdle();
      if (typeof value === "string") data.send(value);
      else data.send(Uint8Array.from(value));
    });
    const reportProgress = () => {
      clearTimeout(report);
      report = undefined;
      if (closed || !progress) return;
      try {
        channel.send(progress);
        reportedAt = performance.now();
      } catch {
        close();
      }
    };
    const onLanProgress = (received: number, written: number) => {
      lifetime.signal.throwIfAborted();
      resetIdle();
      progress = { type: "lan-progress", received, written };
      // The sender may have buffered its last byte while the browser is still reading or saving.
      const remaining = TRANSFER_IDLE_TIMEOUT_MS / 4 - (performance.now() - reportedAt);
      if (remaining <= 0) reportProgress();
      else if (report === undefined) report = setTimeout(reportProgress, remaining);
    };
    signal?.addEventListener("abort", close, { once: true });
    let opened = false;
    try {
      const deadline = AbortSignal.timeout(CONNECT_TIMEOUT_MS);
      const setup = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const response = await fetch(url, {
        method: "POST",
        signal: setup,
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transport: "direct", peerId: peer.id, range }),
      });
      if (!response.ok || this.peer !== peer) return;
      const { channelId } = (await response.json()) as { channelId?: string };
      if (!channelId) return;
      data = peer.pc.createDataChannel(channelId);
      data.binaryType = "arraybuffer";
      data.addEventListener("message", ({ data: frame }) => {
        if (!progress) resetIdle();
        channel.receive(typeof frame === "string" ? frame : new Uint8Array(frame as ArrayBuffer));
      });
      data.addEventListener("close", close, { once: true });
      data.addEventListener("error", close, { once: true });
      if (
        data.readyState !== "open" &&
        !(await eventOrTimeout(data, "open", setup, CONNECT_TIMEOUT_MS))
      )
        return;
      if (closed) return;
      opened = true;
      resetIdle();
      return {
        channel,
        connection: peer.pc,
        signal: lifetime.signal,
        setWaitingForPermission(waiting) {
          waitingForPermission = waiting;
          resetIdle();
        },
        onLanProgress,
        close: dispose,
      };
    } catch {
      signal?.throwIfAborted();
      return;
    } finally {
      if (!opened) close();
    }
  }
}

export async function uploadFileDirect(
  route: DirectFileRoute,
  url: string,
  file: File,
  options: FileTransferOptions | undefined,
): Promise<string | undefined> {
  const peer = await route.open(url, options?.signal);
  if (!peer) return;
  let committing = false;
  try {
    const ready = expectFileControl(await peer.channel.read(), "ready");
    if (ready.size !== file.size) throw new Error("开发机确认的文件大小不一致");
    options?.onTransport?.("direct");
    async function* chunks() {
      for (let offset = 0; offset < file.size; offset += DIRECT_FILE_CHUNK_BYTES) {
        options?.signal?.throwIfAborted();
        const end = Math.min(offset + DIRECT_FILE_CHUNK_BYTES, file.size);
        yield new Uint8Array(await file.slice(offset, end).arrayBuffer());
        options?.onProgress?.(end, file.size);
      }
    }
    const saved = await sendDirectFile(peer.channel, chunks(), file.size, () => {
      committing = true;
    });
    if (!saved.path) throw new Error("开发机未返回上传路径");
    return saved.path;
  } catch (error) {
    options?.signal?.throwIfAborted();
    // Before the finish message the receiver can only have a partial file.
    // After that point receipt of the final path may have been interrupted.
    if (error instanceof DirectFileConnectionError && !committing) return;
    throw error;
  } finally {
    peer.close();
  }
}

export async function downloadFileDirect(
  route: DirectFileRoute,
  url: string,
  openDestination: (
    size: number,
    signal: AbortSignal,
  ) => Promise<WritableStreamDefaultWriter<Uint8Array>>,
  options: FileTransferOptions & { range?: RemoteFileDirectRange; allowLanDownload?: boolean },
): Promise<boolean> {
  const peer = await route.open(url, options.signal, options.range);
  if (!peer) return false;
  let destination: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let download: Awaited<ReturnType<typeof openLanDownload>>;
  let saved = false;
  try {
    const { size, lanDownload } = expectFileControl(await peer.channel.read(), "ready");
    const permission =
      lanDownload && options.allowLanDownload ? await getLanDownloadPermission() : undefined;
    if (permission) {
      const pending = permission.state === "prompt";
      peer.channel.send({
        type: "ready",
        size,
        lanOrigin: location.origin,
        ...(pending && { lanPermissionPending: true as const }),
      });
      const { source } = expectFileControl(await peer.channel.read(), "lan-download");
      if (source) {
        if (pending) peer.setWaitingForPermission(true);
        try {
          download = await openLanDownload(
            source,
            peer.connection,
            size,
            permission,
            CONNECT_TIMEOUT_MS,
            peer.signal,
          );
        } finally {
          if (pending) peer.setWaitingForPermission(false);
        }
        peer.channel.send({ type: download ? "lan-use" : "lan-fallback" });
      }
    }
    destination = await openDestination(size, peer.signal);
    const writer = destination;
    if (options.allowLanDownload) {
      console.debug("[file-download] direct transport selected", {
        transport: download ? "lan-http" : "webrtc",
        size,
      });
    }
    options.onTransport?.("direct");
    if (!permission) peer.channel.send({ type: "ready", size });
    let written = 0;
    const write = async (chunk: Uint8Array) => {
      options.signal?.throwIfAborted();
      await writer.write(chunk);
      written += chunk.byteLength;
      options.onProgress?.(written, size);
    };
    if (download) await receiveLanDownload(download, size, write, peer.onLanProgress);
    else await receiveDirectFile(peer.channel, size, write);
    await writer.close();
    peer.channel.send({ type: "saved" });
    saved = true;
    return true;
  } catch (error) {
    await destination?.abort(error).catch(() => {});
    throw error;
  } finally {
    if (!saved) void download?.body.cancel().catch(() => {});
    peer.close(saved);
  }
}
