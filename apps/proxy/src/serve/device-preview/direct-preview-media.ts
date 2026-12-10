import type { Socket } from "node:net";
import type { DataChannel } from "node-datachannel";
import {
  DEVICE_PREVIEW_DIRECT_CHUNK_BYTES,
  DEVICE_PREVIEW_DIRECT_PING,
  DEVICE_PREVIEW_DIRECT_PONG,
} from "@dev-anywhere/shared";

import { writePreviewWorkerMessage } from "../../ipc/preview-worker-protocol.js";

const HIGH_WATER_BYTES = 64 * 1024;
const STALL_TIMEOUT_MS = 750;

/** The worker emits the same framed byte stream as Relay HTTP. A congested peer
 * backpressures its local IPC reader and a sustained stall restores the Relay path. */
export function forwardDirectPreview(
  data: DataChannel,
  connect: () => Socket | undefined,
  lifetime: AbortSignal,
  onClose: () => void,
): void {
  let source: Socket | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    lifetime.removeEventListener("abort", close);
    source?.destroy();
    data.close();
    onClose();
  };
  const armDeadline = () => {
    clearTimeout(deadline);
    deadline = setTimeout(close, STALL_TIMEOUT_MS);
    deadline.unref();
  };
  const open = () => {
    if (closed || source) return;
    try {
      source = connect();
      if (!source) return close();
      source.once("error", close);
      source.once("close", close);
      source.on("data", (bytes: Buffer) => {
        if (closed) return;
        try {
          for (let at = 0; at < bytes.length; at += DEVICE_PREVIEW_DIRECT_CHUNK_BYTES) {
            const sent = data.sendMessageBinary(
              bytes.subarray(at, at + DEVICE_PREVIEW_DIRECT_CHUNK_BYTES),
            );
            // libdatachannel returns false on both a queued send and a disconnected SCTP
            // transport. Never retransmit an ambiguous chunk into this ordered byte stream.
            if (!sent && (!data.isOpen() || data.bufferedAmount() === 0)) return close();
          }
          if (data.bufferedAmount() > HIGH_WATER_BYTES) {
            source?.pause();
            armDeadline();
          }
        } catch {
          close();
        }
      });
    } catch {
      close();
    }
  };
  lifetime.addEventListener("abort", close, { once: true });
  data.onClosed(close);
  data.onError(close);
  data.onMessage((message) => {
    if (closed) return;
    try {
      if (
        typeof message === "string" &&
        message.length <= 14 &&
        /^ack:(?:0|[1-9]\d{0,9})$/u.test(message)
      ) {
        const sequence = Number(message.slice(4));
        if (!source || source.writableNeedDrain || sequence > 0xffffffff) return close();
        writePreviewWorkerMessage(source, { type: "serve_preview_media_ack", sequence });
        return;
      }
      if (message !== DEVICE_PREVIEW_DIRECT_PING || data.bufferedAmount() > 2 * HIGH_WATER_BYTES) {
        close();
        return;
      }
      data.sendMessage(DEVICE_PREVIEW_DIRECT_PONG);
    } catch {
      close();
    }
  });
  data.setBufferedAmountLowThreshold(HIGH_WATER_BYTES / 2);
  data.onBufferedAmountLow(() => {
    if (closed) return;
    clearTimeout(deadline);
    source?.resume();
  });
  if (lifetime.aborted) close();
  else if (data.isOpen()) open();
  else {
    // The browser can abandon negotiation without opening its data channel.
    deadline = setTimeout(close, 3_000);
    deadline.unref();
    data.onOpen(() => {
      clearTimeout(deadline);
      open();
    });
  }
}
