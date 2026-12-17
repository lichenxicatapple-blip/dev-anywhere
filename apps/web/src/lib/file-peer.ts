import {
  DIRECT_FILE_CHANNEL,
  DIRECT_FILE_PEER_READY,
  DirectFileConnectionError,
  FILE_PEER_STUN_SERVERS,
  FilePeerResponseSchema,
  FilePeerTraffic,
  RemoteIceCandidates,
  type FileIceCandidate,
  type FilePeerRequest,
  type FilePeerResponse,
} from "@dev-anywhere/shared";

export type PeerSignaling = {
  bindingId: string;
  requestOffer(id: string, signal: AbortSignal): Promise<string | undefined>;
  sendAnswer(id: string, answer: string): boolean;
  sendCandidate(id: string, candidate: FileIceCandidate): void;
};

type Reply = { resolve(value: FilePeerResponse): void; reject(reason: unknown): void };

export class WarmPeer {
  readonly lifetime = new AbortController();
  readonly transfers = new AbortController();
  readonly traffic = new FilePeerTraffic();
  active = 0;
  failures = 0;
  suspect = false;
  lastAlive = performance.now();
  checking = false;
  private readonly pending = new Map<string, Reply>();

  constructor(
    readonly pc: RTCPeerConnection,
    readonly control: RTCDataChannel,
    binding: AbortSignal,
    readonly retire: () => void,
    recheck: () => void,
    readonly peerId: string,
  ) {
    const { signal } = this.lifetime;
    binding.addEventListener("abort", this.close, { once: true, signal });
    const disconnected = () => {
      if (
        ["failed", "closed"].includes(pc.connectionState) ||
        ["failed", "closed"].includes(pc.iceConnectionState)
      ) {
        this.close();
      } else if (
        pc.connectionState === "disconnected" ||
        pc.iceConnectionState === "disconnected"
      ) {
        recheck();
      }
    };
    pc.addEventListener("connectionstatechange", disconnected, { signal });
    pc.addEventListener("iceconnectionstatechange", disconnected, { signal });
    control.addEventListener("close", this.close, { signal });
    control.addEventListener("error", this.close, { signal });
    control.addEventListener(
      "message",
      ({ data }) => {
        try {
          if (typeof data !== "string" || data.length > 64 * 1024) return this.close();
          const reply = FilePeerResponseSchema.parse(JSON.parse(data));
          this.lastAlive = performance.now();
          this.pending.get(reply.requestId)?.resolve(reply);
        } catch {
          this.close();
        }
      },
      { signal },
    );
  }

  unresponsive(): void {
    // A lost pong should fail file reads promptly even while a separate
    // simulator channel is still delivering frames on this connection.
    this.transfers.abort();
    this.retire();
  }

  close = () => {
    if (this.lifetime.signal.aborted) return;
    const error = new DirectFileConnectionError("文件直连已断开");
    this.lifetime.abort(error);
    this.transfers.abort(error);
    for (const request of this.pending.values()) request.reject(error);
    this.pc.close();
    this.retire();
  };

  request(message: FilePeerRequest, signal: AbortSignal): Promise<FilePeerResponse> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
      if (this.pending.size >= 32 || this.control.readyState !== "open")
        throw new DirectFileConnectionError("文件直连暂不可用");
      const { requestId } = message;
      const cleanup = () => {
        signal.removeEventListener("abort", abort);
        this.pending.delete(requestId);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      this.pending.set(requestId, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (reason) => {
          cleanup();
          reject(reason);
        },
      });
      try {
        this.control.send(JSON.stringify(message));
        this.traffic.controlSent();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }
}

// A native sender can deliver its ready message to Chromium before the
// browser dispatches open. Use the original setup/file deadline for both.
export async function waitForFileChannelOpen(
  wire: RTCDataChannel,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (wire.readyState === "connecting") {
    const listeners = new AbortController();
    try {
      await new Promise<void>((resolve) => {
        for (const name of ["open", "close", "error"])
          wire.addEventListener(name, () => resolve(), { signal: listeners.signal });
        signal.addEventListener("abort", () => resolve(), { signal: listeners.signal });
      });
    } finally {
      listeners.abort();
    }
  }
  signal.throwIfAborted();
  if (wire.readyState !== "open") throw new DirectFileConnectionError("文件直连已断开");
}

function waitForControl(pc: RTCPeerConnection, signal: AbortSignal) {
  return new Promise<RTCDataChannel | undefined>((resolve) => {
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
    pc.addEventListener(
      "datachannel",
      ({ channel }) => {
        if (channel.label !== DIRECT_FILE_CHANNEL) return channel.close();
        channel.addEventListener(
          "message",
          ({ data }) => {
            resolve(data === DIRECT_FILE_PEER_READY ? channel : undefined);
          },
          { signal, once: true },
        );
      },
      { signal },
    );
  });
}

export async function connectFilePeer(
  signaling: PeerSignaling,
  peerId: string,
  remote: RemoteIceCandidates,
  signal: AbortSignal,
  binding: AbortSignal,
  retire: (peer: WarmPeer) => void,
  recheck: (peer: WarmPeer) => void,
): Promise<WarmPeer | undefined> {
  let pc: RTCPeerConnection | undefined;
  let established = false;
  try {
    const offer = await signaling.requestOffer(peerId, signal);
    signal.throwIfAborted();
    if (!offer) return;
    const connection = new RTCPeerConnection({
      iceServers: [{ urls: [...FILE_PEER_STUN_SERVERS] }],
    });
    pc = connection;
    const ready = waitForControl(connection, signal);
    const local = new RemoteIceCandidates();
    local.activate((candidate) => {
      if (connection.signalingState !== "closed" && !binding.aborted)
        signaling.sendCandidate(peerId, candidate);
    });
    connection.addEventListener("icecandidate", ({ candidate }) => {
      local.add(
        candidate?.candidate
          ? { candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? "0" }
          : null,
      );
    });
    await connection.setRemoteDescription({ type: "offer", sdp: offer });
    signal.throwIfAborted();
    remote.activate((candidate) => {
      if (connection.signalingState !== "closed") {
        void connection.addIceCandidate(candidate ?? undefined).catch(() => {});
      }
    });
    const answer = await connection.createAnswer();
    await connection.setLocalDescription(answer);
    signal.throwIfAborted();
    if (!answer.sdp || !signaling.sendAnswer(peerId, answer.sdp)) return;
    const control = await ready;
    signal.throwIfAborted();
    if (!control) return;
    await waitForFileChannelOpen(control, signal);
    signal.throwIfAborted();
    const peer = new WarmPeer(
      connection,
      control,
      binding,
      () => retire(peer),
      () => recheck(peer),
      peerId,
    );
    established = true;
    return peer;
  } catch {
    return;
  } finally {
    if (!established) pc?.close();
  }
}
