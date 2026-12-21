import { createClientUuid } from "./client-operation-id";
import {
  DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX,
  REMOTE_DESKTOP_MEDIA_PREFIX,
  REMOTE_DESKTOP_INPUT_PREFIX,
  DEVICE_PREVIEW_INPUT_CHANNEL_PREFIX,
  FILE_PEER_SETUP_MS,
  DirectFileChannel,
  DirectFileConnectionError,
  FileVersionConflict,
  RemoteIceCandidates,
  expectFileControl,
  receiveDirectFile,
  sendDirectFile,
  type DirectTransfer,
  type FileIceCandidate,
  type FileUpload,
  type FileVersion,
  type RemoteFileDirectRange,
} from "@dev-anywhere/shared";
import { isTransferAbort } from "./file-transfer-routes";
import { readRelayRange } from "./relay-file-download";
import { onFileNetworkChange } from "./file-network";
import {
  connectFilePeer,
  waitForFileChannelOpen,
  type WarmPeer,
  type PeerSignaling,
} from "./file-peer";

export type FileTransferOptions = {
  signal?: AbortSignal;
  onTransport?: (transport: "direct" | "relay") => void;
  onProgress?: (bytes: number, size: number) => void;
};
export type DirectDownload = {
  bindingId: string;
  sessionId: string;
  path: string;
  version: FileVersion;
};

const OPEN_MS = 850;
const HEARTBEAT_MS = 10_000;
const TRANSFER_IDLE_MS = 60_000;
const UPLOAD_IDLE_MS = 10_000;

type PeerFileConnection = {
  channel: DirectFileChannel;
  size: number;
  signal: AbortSignal;
  close(completed?: boolean): void;
};

type MediaChannelListener = (
  channel: RTCDataChannel,
  markUnreachable: () => void,
  noteActivity: () => void,
  peerId: string,
  openInput: () => RTCDataChannel | undefined,
) => void;

export class DirectFileRoute {
  private peer?: WarmPeer;
  private readonly peerEvents = new EventTarget();
  private readonly failedDesktopPeers = new WeakSet<WarmPeer>();
  private readonly failedPreviewPeers = new WeakSet<WarmPeer>();
  private binding?: AbortController;
  private bindingId?: string;
  private negotiation?: { id: string; ice: RemoteIceCandidates; probe: AbortController };
  private retry?: ReturnType<typeof setTimeout>;

  get previewPeerId(): string | undefined {
    const peer = this.peer;
    return peer && this.ready && !this.failedPreviewPeers.has(peer) ? peer.peerId : undefined;
  }

  get ready(): boolean {
    return (
      this.peer?.control.readyState === "open" &&
      this.peer.pc.connectionState === "connected" &&
      !this.peer.suspect
    );
  }

  reset(): void {
    this.binding?.abort();
    this.binding = undefined;
    this.bindingId = undefined;
    this.negotiation = undefined;
    this.peer = undefined;
    clearTimeout(this.retry);
  }

  candidate(id: string, candidate: FileIceCandidate): void {
    if (this.negotiation?.id === id) this.negotiation.ice.add(candidate);
  }

  start(signaling: PeerSignaling): void {
    this.reset();
    if (typeof RTCPeerConnection === "undefined") return;
    const binding = new AbortController();
    this.binding = binding;
    this.bindingId = signaling.bindingId;
    let retryMs = 5_000;
    const schedule = () => {
      clearTimeout(this.retry);
      if (binding.signal.aborted || navigator.onLine === false || document.hidden) return;
      this.retry = setTimeout(refresh, retryMs);
      retryMs = Math.min(300_000, retryMs * 2);
    };
    const retire = (peer: WarmPeer) => {
      if (this.peer !== peer || binding.signal.aborted) return;
      this.peer = undefined;
      if (!peer.active) peer.close();
      refresh();
    };
    const refresh = () => {
      if (binding.signal.aborted) return;
      clearTimeout(this.retry);
      this.negotiation?.probe.abort();
      this.negotiation = undefined;
      if (navigator.onLine === false) return;
      const probe = new AbortController();
      const id = createClientUuid();
      const ice = new RemoteIceCandidates();
      this.negotiation = { id, ice, probe };
      const signal = AbortSignal.any([
        probe.signal,
        binding.signal,
        AbortSignal.timeout(FILE_PEER_SETUP_MS),
      ]);
      void connectFilePeer(
        signaling,
        id,
        ice,
        signal,
        binding.signal,
        retire,
        (peer) => void this.verify(peer),
      ).then((peer) => {
        if (binding.signal.aborted || probe.signal.aborted) {
          peer?.close();
          return;
        }
        if (peer) {
          this.peer = peer;
          this.peerEvents.dispatchEvent(new Event("ready"));
          retryMs = 5_000;
        } else {
          this.negotiation = undefined;
          schedule();
        }
      });
    };
    const check = () => {
      if (this.peer) void this.verify(this.peer);
      else refresh();
    };
    onFileNetworkChange(check, binding.signal);
    document.addEventListener(
      "visibilitychange",
      () => {
        if (!document.hidden) check();
      },
      { signal: binding.signal },
    );
    const heartbeat = setInterval(() => {
      if (!document.hidden && this.peer) this.checkIdle(this.peer);
    }, HEARTBEAT_MS);
    binding.signal.addEventListener("abort", () => clearInterval(heartbeat), { once: true });
    refresh();
  }

  private async verify(peer: WarmPeer): Promise<void> {
    if (this.peer !== peer || peer.checking) return;
    peer.checking = true;
    const lastAlive = peer.lastAlive;
    try {
      const reply = await peer.request(
        { type: "ping", requestId: createClientUuid() },
        AbortSignal.timeout(1_500),
      );
      if (reply.type === "pong" && peer.suspect && this.peer === peer) {
        peer.suspect = false;
        this.peerEvents.dispatchEvent(new Event("ready"));
      }
    } catch {
      // Any reply, download chunk or upload ACK during the probe proves liveness.
      if (this.peer === peer && peer.lastAlive === lastAlive) peer.unresponsive();
    } finally {
      peer.checking = false;
    }
  }

  private checkIdle(peer: WarmPeer): void {
    if (peer.suspect || performance.now() - peer.lastAlive >= HEARTBEAT_MS) void this.verify(peer);
  }

  private suspect(peer: WarmPeer): void {
    if (this.peer !== peer) return;
    peer.suspect = true;
    if (++peer.failures >= 2) peer.retire();
    else void this.verify(peer);
  }

  async metadata(sessionId: string, path: string, signal?: AbortSignal) {
    const peer = this.peer;
    const bindingId = this.bindingId;
    if (!peer || !bindingId || !this.ready) return;
    this.checkIdle(peer);
    try {
      const response = await peer.request(
        { type: "metadata", requestId: createClientUuid(), sessionId, path },
        signal
          ? AbortSignal.any([signal, AbortSignal.timeout(OPEN_MS)])
          : AbortSignal.timeout(OPEN_MS),
      );
      if (response.type === "error")
        return {
          success: false as const,
          sessionId,
          error: response.error,
          errorCode: response.errorCode,
        };
      if (response.type !== "metadata") return;
      const direct = { bindingId, sessionId, path: response.path, version: response.version };
      return {
        success: true as const,
        sessionId,
        direct,
        path: response.path,
        size: response.version.size,
        mimeType: response.mimeType,
      };
    } catch {
      signal?.throwIfAborted();
      this.suspect(peer);
      return;
    }
  }

  async discard(sessionId: string, upload: FileUpload): Promise<boolean> {
    const peer = this.peer;
    if (!peer) return false;
    try {
      const result = await peer.request(
        { type: "discard", requestId: createClientUuid(), sessionId, upload },
        AbortSignal.timeout(OPEN_MS),
      );
      return result.type === "discarded";
    } catch {
      return false;
    }
  }

  watchDevicePreview(leaseId: string, signal: AbortSignal, onChannel: MediaChannelListener) {
    this.watchMedia(leaseId, signal, onChannel, false);
  }
  watchDesktop(leaseId: string, signal: AbortSignal, onChannel: MediaChannelListener) {
    this.watchMedia(leaseId, signal, onChannel, true);
  }
  /** A new file peer must not interrupt a live desktop or simulator channel. */
  private watchMedia(
    leaseId: string,
    signal: AbortSignal,
    onChannel: MediaChannelListener,
    desktop: boolean,
  ): void {
    if (signal.aborted) return;
    const failed = desktop ? this.failedDesktopPeers : this.failedPreviewPeers;
    const mediaPrefix = desktop
      ? REMOTE_DESKTOP_MEDIA_PREFIX
      : DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX;
    const inputPrefix = desktop ? REMOTE_DESKTOP_INPUT_PREFIX : DEVICE_PREVIEW_INPUT_CHANNEL_PREFIX;
    let watching = false;
    const open = () => {
      const peer = this.peer;
      if (watching || !peer || failed.has(peer) || !this.ready || signal.aborted) return;
      let channel: RTCDataChannel;
      try {
        channel = peer.pc.createDataChannel(mediaPrefix + leaseId);
      } catch {
        return;
      }
      let input: RTCDataChannel | undefined;
      watching = true;
      peer.traffic.previews++;
      peer.active++;
      channel.binaryType = "arraybuffer";
      const close = () => {
        signal.removeEventListener("abort", close);
        peer.lifetime.signal.removeEventListener("abort", close);
        channel.removeEventListener("close", close);
        input?.close();
        channel.close();
        watching = false;
        peer.traffic.previews--;
        if (--peer.active === 0 && this.peer !== peer) peer.close();
        if (this.peer !== peer && !signal.aborted) open();
      };
      channel.addEventListener("close", close, { once: true });
      signal.addEventListener("abort", close, { once: true });
      peer.lifetime.signal.addEventListener("abort", close, { once: true });
      onChannel(
        channel,
        () => failed.add(peer),
        () => {
          // Healthy preview traffic also covers the idle control probe. An
          // explicit file-open failure still requires its own control recheck.
          if (!peer.suspect && channel.readyState === "open" && !signal.aborted)
            peer.lastAlive = performance.now();
        },
        peer.peerId,
        () => {
          if (signal.aborted || peer.lifetime.signal.aborted || channel.readyState !== "open")
            return;
          try {
            input ??= peer.pc.createDataChannel(inputPrefix + leaseId, {
              ordered: true,
            });
            return input;
          } catch {
            return;
          }
        },
      );
    };
    this.peerEvents.addEventListener("ready", open, { signal });
    open();
  }

  async open(
    sessionId: string,
    transfer: DirectTransfer,
    signal?: AbortSignal,
  ): Promise<PeerFileConnection | undefined> {
    signal?.throwIfAborted();
    const peer = this.peer;
    if (!peer || !this.ready) return;
    this.checkIdle(peer);
    peer.active++;
    const lifetime = new AbortController();
    let data: RTCDataChannel | undefined;
    let channel: DirectFileChannel | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let opened = false;
    const dispose = (completed = false) => {
      if (closed) return;
      closed = true;
      clearTimeout(idle);
      clearTimeout(deadline);
      signal?.removeEventListener("abort", close);
      peer.transfers.signal.removeEventListener("abort", close);
      const error = signal?.reason ?? new DirectFileConnectionError("文件直连已断开");
      if (!completed) lifetime.abort(error);
      channel?.close(error);
      data?.close();
      if (--peer.active === 0 && this.peer !== peer) peer.close();
    };
    const close = () => dispose();
    // One budget covers the control grant, SCTP open and the first ready frame.
    const deadline = setTimeout(close, OPEN_MS);
    const resetIdle = () => {
      if (closed || !opened) return;
      clearTimeout(idle);
      idle = setTimeout(close, transfer.direction === "upload" ? UPLOAD_IDLE_MS : TRANSFER_IDLE_MS);
    };
    signal?.addEventListener("abort", close, { once: true });
    peer.transfers.signal.addEventListener("abort", close, { once: true });
    try {
      const response = await peer.request(
        { type: "open", requestId: createClientUuid(), sessionId, transfer },
        lifetime.signal,
      );
      if (closed || response.type !== "opened") return;
      const wire = peer.pc.createDataChannel(response.channelId);
      data = wire;
      wire.binaryType = "arraybuffer";
      const file = new DirectFileChannel(
        (value) => {
          if (wire.readyState !== "open") throw new DirectFileConnectionError("文件直连已断开");
          resetIdle();
          try {
            if (typeof value === "string") wire.send(value);
            else
              wire.send(
                value.buffer instanceof ArrayBuffer
                  ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
                  : Uint8Array.from(value),
              );
          } catch (error) {
            if (isTransferAbort(error)) throw error;
            // A closing transport can throw on the ACK before firing close.
            throw new DirectFileConnectionError("文件直连发送失败", { cause: error });
          }
        },
        {
          traffic: peer.traffic,
          maxMessageSize: peer.pc.sctp?.maxMessageSize ?? 0,
          bufferedAmount: () => wire.bufferedAmount,
          onLow: (threshold, notify) => {
            wire.bufferedAmountLowThreshold = threshold;
            wire.addEventListener("bufferedamountlow", notify);
          },
        },
      );
      channel = file;
      wire.addEventListener("message", ({ data: frame }) => {
        peer.lastAlive = performance.now();
        resetIdle();
        file.receive(typeof frame === "string" ? frame : new Uint8Array(frame as ArrayBuffer));
      });
      wire.addEventListener("close", close, { once: true });
      wire.addEventListener("error", close, { once: true });
      const { size } = expectFileControl(await file.read(), "ready");
      await waitForFileChannelOpen(wire, lifetime.signal);
      if (closed) return;
      clearTimeout(deadline);
      opened = true;
      peer.failures = 0;
      resetIdle();
      return {
        channel: file,
        size,
        signal: lifetime.signal,
        close: dispose,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (isTransferAbort(error) || error instanceof FileVersionConflict) throw error;
      if (error instanceof DirectFileConnectionError || closed) this.suspect(peer);
      return;
    } finally {
      if (!opened) close();
    }
  }

  matches(bindingId: string): boolean {
    return this.bindingId === bindingId;
  }
}

export async function uploadFileDirect(
  route: DirectFileRoute,
  sessionId: string,
  upload: FileUpload,
  file: File,
  options?: FileTransferOptions,
): Promise<string | undefined> {
  const peer = await route.open(sessionId, { direction: "upload", ...upload }, options?.signal);
  if (!peer) return;
  let completed = false;
  try {
    if (peer.size !== file.size) throw new Error("开发机确认的文件大小不一致");
    options?.onTransport?.("direct");
    const step = peer.channel.chunkBytes;
    async function* chunks() {
      // Amortize the browser's file IPC without queuing another transport window.
      const batch = step * 16;
      for (let offset = 0; offset < file.size; offset += batch) {
        options?.signal?.throwIfAborted();
        const bytes = new Uint8Array(await file.slice(offset, offset + batch).arrayBuffer());
        for (let index = 0; index < bytes.length; index += step) {
          options?.signal?.throwIfAborted();
          yield bytes.subarray(index, index + step);
        }
      }
    }
    const saved = await sendDirectFile(peer.channel, chunks(), file.size, (written) => {
      options?.onProgress?.(written, file.size);
    });
    if (!saved.path) throw new Error("开发机未返回上传路径");
    completed = true;
    options?.onProgress?.(file.size, file.size);
    return saved.path;
  } finally {
    peer.close(completed);
  }
}

export async function downloadFileDirect(
  route: DirectFileRoute,
  source: DirectDownload,
  openDestination: (
    size: number,
    signal: AbortSignal,
  ) => Promise<WritableStreamDefaultWriter<Uint8Array>>,
  options: FileTransferOptions & {
    range?: RemoteFileDirectRange;
    resumeUrl?: () => Promise<string>;
  },
): Promise<boolean> {
  if (!route.matches(source.bindingId)) return false;
  const { sessionId, path, version } = source;
  const peer = await route.open(
    sessionId,
    { direction: "download", path, version, range: options.range },
    options.signal,
  );
  if (!peer) return false;
  let destination: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let saved = false;
  try {
    const { size } = peer;
    if (size !== (options.range ? options.range.end - options.range.start + 1 : version.size))
      throw new Error("开发机确认的文件大小不一致");
    destination = await openDestination(size, peer.signal);
    const writer = destination;
    options.onTransport?.("direct");
    let written = 0;
    const write = async (chunk: Uint8Array) => {
      options.signal?.throwIfAborted();
      const length = chunk.byteLength;
      await writer.write(chunk);
      written += length;
      options.onProgress?.(written, size);
    };
    try {
      peer.channel.send({ type: "ready", size });
      await receiveDirectFile(peer.channel, size, write);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!(error instanceof DirectFileConnectionError) || !options.resumeUrl) throw error;
      const { start, end } = options.range ?? { start: 0, end: size - 1 };
      await readRelayRange(
        options.resumeUrl,
        { start: start + written, end, size: version.size },
        write,
        options.signal,
      );
    }
    await writer.close();
    // A lost receipt after the browser has saved the file must not replay it.
    try {
      peer.channel.send({ type: "saved" });
    } catch {
      // The same destination may have already finished over Relay.
    }
    saved = true;
    return true;
  } catch (error) {
    await destination?.abort(error).catch(() => {});
    throw error;
  } finally {
    peer.close(saved);
  }
}
