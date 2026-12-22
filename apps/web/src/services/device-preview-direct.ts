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
  /** Pre-authorised by the URL request. Cold/replacement peers bind over WS. */
  peerId?: string;
  onRoute?: (peerId: string, active: boolean) => boolean;
  onInputChannel?: (channel: RTCDataChannel) => void;
  background?: () => boolean;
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
    requestKeyframe: (sequence: number) => boolean,
  ) => (bytes: Uint8Array) => Promise<boolean>,
): void {
  watchDirectMedia(
    direct.route.watchDevicePreview.bind(direct.route),
    direct,
    signal,
    createReader,
  );
}

export function watchDirectMedia(
  watch: DirectFileRoute["watchDesktop"],
  direct: Omit<DirectDevicePreview, "route">,
  signal: AbortSignal,
  createReader: Parameters<typeof watchDirectDevicePreview>[2],
) {
  let previous: RTCDataChannel | undefined;
  watch(direct.leaseId, signal, (channel, markUnreachable, noteActivity, peerId, openInput) => {
    const replaced = previous;
    previous = channel;
    replaced?.close();
    const lifetime = new AbortController();
    let pending = Promise.resolve();
    let queuedBytes = 0;
    let receivedBytes = 0;
    let reportedBytes = 0;
    let lastActivity = performance.now();
    let lastReport = lastActivity;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let syncedMedia = false;
    let input: RTCDataChannel | undefined;
    let setup: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      clearTimeout(setup);
      clearInterval(heartbeat);
      signal.removeEventListener("abort", stop);
      input?.close();
      channel.close();
      // A one-way UDP partition can also swallow SCTP close. The authenticated
      // main WS can detach this peer without cancelling the HTTP reader.
      if (!signal.aborted && previous === channel) direct.onRoute?.(peerId, false);
    };
    const unreachable = () => {
      if (!direct.background?.()) markUnreachable();
      stop();
    };
    const send = (message: string): boolean => {
      if (
        lifetime.signal.aborted ||
        signal.aborted ||
        previous !== channel ||
        channel.readyState !== "open"
      )
        return false;
      try {
        channel.send(message);
        return true;
      } catch {
        stop();
        return false;
      }
    };
    const read = createReader(
      (sequence) => send(`ack:${sequence}`),
      (sequence) => send(`resync:${sequence}`),
    );
    const opened = () => {
      if (heartbeat || lifetime.signal.aborted) return;
      clearTimeout(setup);
      lastActivity = performance.now();
      // A capture can legitimately spend minutes installing its tool.
      // Probe an idle transport independently from the Relay capture timer.
      let tick = performance.now();
      heartbeat = setInterval(() => {
        const now = performance.now();
        const delayed = now - tick > 4000;
        tick = now;
        if (direct.background?.() || (direct.background && delayed)) {
          // A frozen renderer cannot process a pong. Give it a fresh probe
          // before judging a peer or marking the shared route unreachable.
          lastActivity = now;
          if (channel.readyState === "open") send(DEVICE_PREVIEW_DIRECT_PING);
          return;
        }
        const silent = now - lastActivity;
        if (channel.readyState !== "open" || silent >= 6_000) unreachable();
        else if (silent >= 2_000) send(DEVICE_PREVIEW_DIRECT_PING);
      }, 2_000);
    };
    if (peerId !== direct.peerId && direct.onRoute && !direct.onRoute(peerId, true)) return stop();
    if (channel.readyState === "open") opened();
    else {
      setup = setTimeout(unreachable, 1200);
      channel.addEventListener("open", opened, { once: true, signal: lifetime.signal });
    }
    channel.addEventListener(
      "message",
      ({ data }) => {
        if (signal.aborted || previous !== channel) return;
        if (data === DEVICE_PREVIEW_DIRECT_PONG) {
          lastActivity = performance.now();
          noteActivity();
          return;
        }
        if (
          !(data instanceof ArrayBuffer) ||
          !data.byteLength ||
          data.byteLength > DEVICE_PREVIEW_DIRECT_CHUNK_BYTES
        ) {
          stop();
          return;
        }
        queuedBytes += data.byteLength;
        if (queuedBytes > DEVICE_PREVIEW_FRAME_MAX_BYTES + DEVICE_PREVIEW_DIRECT_CHUNK_BYTES) {
          stop();
          return;
        }
        pending = pending
          .then(async () => {
            queuedBytes -= data.byteLength;
            if (lifetime.signal.aborted || previous !== channel) return;
            const synced = await read(new Uint8Array(data));
            if (lifetime.signal.aborted || previous !== channel) return;
            lastActivity = performance.now();
            noteActivity();
            receivedBytes += data.byteLength;
            if (receivedBytes - reportedBytes >= 32 * 1024 || lastActivity - lastReport >= 250) {
              if (!send(`rx:${receivedBytes}`)) return;
              reportedBytes = receivedBytes;
              lastReport = lastActivity;
            }
            if (!syncedMedia) {
              if (synced) {
                syncedMedia = true;
                clearTimeout(setup);
                if (direct.onInputChannel) {
                  // Input is optional. Its setup must not tear down a healthy picture.
                  try {
                    input = openInput();
                    if (input) direct.onInputChannel(input);
                  } catch {
                    input?.close();
                  }
                }
              } else if (receivedBytes <= 2 * DEVICE_PREVIEW_FRAME_MAX_BYTES) {
                clearTimeout(setup);
                setup = setTimeout(unreachable, 3000);
              }
            }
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
