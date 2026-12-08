import {
  DIRECT_FILE_CHANNEL,
  DIRECT_FILE_CHUNK_BYTES,
  DirectFileChannel,
  DirectFileConnectionError,
  expectFileControl,
  receiveDirectFile,
  sendDirectFile,
} from "@dev-anywhere/shared";

export type FileTransferOptions = {
  signal?: AbortSignal;
  onTransport?: (transport: "direct" | "cloudflare" | "relay") => void;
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

type PeerFileConnection = { channel: DirectFileChannel; close(): void };

async function openFileConnection(
  url: string,
  signal: AbortSignal | undefined,
): Promise<PeerFileConnection | undefined> {
  signal?.throwIfAborted();
  if (typeof RTCPeerConnection === "undefined") return;
  let connection: RTCPeerConnection;
  try {
    connection = new RTCPeerConnection({ iceServers: [] });
  } catch {
    return;
  }
  const setup = new AbortController();
  let dataChannel: RTCDataChannel | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(() => close(), TRANSFER_IDLE_TIMEOUT_MS);
  };
  const close = (cause?: Error) => {
    clearTimeout(idle);
    setup.abort(cause);
    channel.close(cause);
    signal?.removeEventListener("abort", cancel);
    dataChannel?.close();
    connection.close();
  };
  const cancel = () => close(new DOMException("文件传输已取消", "AbortError"));
  const channel = new DirectFileChannel((value) => {
    if (dataChannel?.readyState !== "open") throw new DirectFileConnectionError("文件直连已断开");
    resetIdle();
    if (typeof value === "string") dataChannel.send(value);
    else dataChannel.send(Uint8Array.from(value));
  });
  signal?.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(() => close(new Error("文件直连超时")), CONNECT_TIMEOUT_MS);
  try {
    dataChannel = connection.createDataChannel(DIRECT_FILE_CHANNEL, { ordered: true });
    dataChannel.binaryType = "arraybuffer";
    dataChannel.addEventListener("message", ({ data }) => {
      resetIdle();
      channel.receive(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer));
    });
    dataChannel.addEventListener("close", () => close(), { once: true });
    dataChannel.addEventListener("error", () => close(), { once: true });
    await connection.setLocalDescription(await connection.createOffer());
    while (connection.iceGatheringState !== "complete") {
      if (
        !(await eventOrTimeout(connection, "icegatheringstatechange", setup.signal, ICE_GATHER_MS))
      ) {
        break;
      }
    }
    const offer = connection.localDescription?.sdp;
    if (!offer?.includes("a=candidate:")) {
      close();
      return;
    }
    const response = await fetch(url, {
      method: "POST",
      signal: setup.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ offer }),
    });
    if (!response.ok) {
      close();
      return;
    }
    const { answer } = (await response.json()) as { answer?: unknown };
    if (typeof answer !== "string") {
      close();
      return;
    }
    await connection.setRemoteDescription({ type: "answer", sdp: answer });
    if (
      dataChannel.readyState !== "open" &&
      !(await eventOrTimeout(dataChannel, "open", setup.signal, CONNECT_TIMEOUT_MS))
    ) {
      close();
      return;
    }
    resetIdle();
    return { channel, close };
  } catch {
    close();
    signal?.throwIfAborted();
    return;
  } finally {
    clearTimeout(deadline);
  }
}

export async function uploadFileDirect(
  url: string,
  file: File,
  options: FileTransferOptions | undefined,
): Promise<string | undefined> {
  const peer = await openFileConnection(url, options?.signal);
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
  url: string,
  openDestination: (size: number) => Promise<WritableStreamDefaultWriter<Uint8Array>>,
  options: FileTransferOptions,
): Promise<boolean> {
  const peer = await openFileConnection(url, options.signal);
  if (!peer) return false;
  let destination: WritableStreamDefaultWriter<Uint8Array> | undefined;
  try {
    const { size } = expectFileControl(await peer.channel.read(), "ready");
    destination = await openDestination(size);
    const writer = destination;
    options.onTransport?.("direct");
    peer.channel.send({ type: "ready", size });
    let written = 0;
    await receiveDirectFile(peer.channel, size, async (chunk) => {
      options.signal?.throwIfAborted();
      await writer.write(chunk);
      written += chunk.byteLength;
      options.onProgress?.(written, size);
    });
    await writer.close();
    peer.channel.send({ type: "saved" });
    return true;
  } catch (error) {
    await destination?.abort(error).catch(() => {});
    throw error;
  } finally {
    peer.close();
  }
}
