import {
  DEVICE_PREVIEW_DIRECT_CHUNK_BYTES,
  DEVICE_PREVIEW_FRAME_MAX_BYTES,
  DEVICE_PREVIEW_DIRECT_PING,
  DEVICE_PREVIEW_DIRECT_PONG,
} from "@dev-anywhere/shared";
import type { DirectFileRoute } from "@/lib/direct-file-transfer";

export type DevicePreviewTransport = "relay" | "direct";
export interface DirectDevicePreview {
  leaseId: string;
  route: Pick<DirectFileRoute, "watchDevicePreview">;
  onTransport?: (transport: DevicePreviewTransport) => void;
}

/** HTTP remains open for the lifetime of the lease. A failed direct attempt simply closes its
 * channel so the same Proxy viewer can resume sending fresh records over that HTTP response. */
export function watchDirectDevicePreview(
  direct: DirectDevicePreview,
  signal: AbortSignal,
  createReader: (
    acknowledgePaint: (sequence: number) => void,
  ) => (bytes: Uint8Array) => Promise<boolean>,
  observe: () => { sequence: number; transport: DevicePreviewTransport },
  restartStream: () => void,
): void {
  let previous: RTCDataChannel | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener("abort", () => clearTimeout(fallback), { once: true });
  direct.route.watchDevicePreview(direct.leaseId, signal, (channel, markUnreachable) => {
    previous?.close();
    previous = channel;
    const read = createReader((sequence) => {
      if (
        lifetime.signal.aborted ||
        signal.aborted ||
        previous !== channel ||
        channel.readyState !== "open"
      )
        return;
      try {
        channel.send(`ack:${sequence}`);
      } catch {
        stop();
      }
    });
    let pending = Promise.resolve();
    let queuedBytes = 0;
    const lifetime = new AbortController();
    let setupExpired = false;
    const setup = setTimeout(() => {
      setupExpired = true;
      stop();
    }, 3_000);
    let lastPong = performance.now();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let receivedMedia = false;
    const stop = () => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      clearTimeout(setup);
      clearInterval(heartbeat);
      signal.removeEventListener("abort", stop);
      channel.close();
      if (signal.aborted || previous !== channel || (!receivedMedia && !setupExpired)) return;
      // If a partition also swallows SCTP close, the Proxy can still be sending to the dead path.
      // Reacquire a fresh HTTP-backed lease unless we see a new frame during the handoff.
      const last = observe();
      if (heartbeat && last.transport === "relay") return;
      clearTimeout(fallback);
      fallback = setTimeout(() => {
        if (!signal.aborted && observe().sequence === last.sequence) {
          markUnreachable();
          restartStream();
        }
      }, 3_000);
    };
    const started = () => {
      if (heartbeat) return;
      clearTimeout(setup);
      lastPong = performance.now();
      // A static simulator can go silent indefinitely. Probe the channel independently of frames.
      heartbeat = setInterval(() => {
        if (channel.readyState !== "open" || performance.now() - lastPong >= 6_000) {
          stop();
          return;
        }
        try {
          channel.send(DEVICE_PREVIEW_DIRECT_PING);
        } catch {
          stop();
        }
      }, 2_000);
    };
    channel.addEventListener(
      "message",
      ({ data }) => {
        if (signal.aborted || previous !== channel) return;
        if (data === DEVICE_PREVIEW_DIRECT_PONG) {
          lastPong = performance.now();
          return;
        }
        if (!(data instanceof ArrayBuffer) || data.byteLength > DEVICE_PREVIEW_DIRECT_CHUNK_BYTES) {
          stop();
          return;
        }
        receivedMedia = true;
        queuedBytes += data.byteLength;
        if (queuedBytes > DEVICE_PREVIEW_FRAME_MAX_BYTES + DEVICE_PREVIEW_DIRECT_CHUNK_BYTES) {
          stop();
          return;
        }
        pending = pending
          .then(async () => {
            queuedBytes -= data.byteLength;
            if (lifetime.signal.aborted || previous !== channel) return;
            if ((await read(new Uint8Array(data))) && !lifetime.signal.aborted) started();
          })
          .catch(stop);
      },
      { signal: lifetime.signal },
    );
    channel.addEventListener("close", stop, { signal: lifetime.signal });
    channel.addEventListener("error", stop, { signal: lifetime.signal });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}
