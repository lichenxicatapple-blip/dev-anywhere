import type { DataChannel } from "node-datachannel";
import {
  DEVICE_PREVIEW_DIRECT_CHUNK_BYTES,
  DEVICE_PREVIEW_DIRECT_PING,
  DEVICE_PREVIEW_DIRECT_PONG,
} from "@dev-anywhere/shared";

export interface DirectMediaSink {
  write(bytes: Buffer): void;
  close(): void;
}
type DirectMediaFeedback = { kind: "ack" | "resync" | "rx"; value: number };
interface DirectMediaSource {
  pause(): void;
  resume(): void;
  destroy(): void;
  report(feedback: DirectMediaFeedback): void;
}

const HIGH_WATER_BYTES = 128 * 1024;
const LOW_WATER_BYTES = 32 * 1024;
const RECEIVE_WINDOW_BYTES = 256 * 1024;
const STALL_TIMEOUT_MS = 3_000;
const PROGRESS_INTERVAL_MS = 200;

/** All media channels use the Relay HTTP framing. Hold at most
 * one source write and finish its unsent tail before admitting any more bytes. */
export function forwardDirectMedia(
  data: DataChannel,
  connect: (sink: DirectMediaSink) => DirectMediaSource | undefined,
  lifetime: AbortSignal,
  onClose: () => void,
): void {
  let source: DirectMediaSource | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let closed = false;
  let chunkSize = DEVICE_PREVIEW_DIRECT_CHUNK_BYTES;
  let pending: Buffer | undefined;
  let offset = 0;
  let sent = 0;
  let received = 0;
  let lastReport = -Infinity;
  let paused = false;
  let lastBuffered = 0;
  let lastProgress = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    pending = undefined;
    lifetime.removeEventListener("abort", close);
    source?.destroy();
    data.close();
    onClose();
  };

  // Native bufferedAmount can be zero even with data still in SCTP. Cap the
  // unconfirmed flight from the first byte, including a large initial IDR.
  const remainingCredit = () => RECEIVE_WINDOW_BYTES - (sent - received);
  const checkProgress = () => {
    if (!paused || closed) return;
    try {
      const buffered = data.bufferedAmount();
      if (buffered < lastBuffered) lastProgress = performance.now();
      lastBuffered = buffered;
      if (buffered <= LOW_WATER_BYTES && remainingCredit() > 0) {
        clearTimeout(deadline);
        paused = false;
        pump();
        if (!paused && !closed) source?.resume();
      } else if (performance.now() - lastProgress >= STALL_TIMEOUT_MS) close();
    } catch {
      close();
    }
  };
  const pause = (buffered: number) => {
    paused = true;
    source?.pause();
    lastBuffered = buffered;
    lastProgress = performance.now();
    deadline = setInterval(checkProgress, PROGRESS_INTERVAL_MS);
    deadline.unref();
  };
  function pump(): void {
    try {
      while (pending && !closed) {
        const buffered = data.bufferedAmount();
        if (buffered >= HIGH_WATER_BYTES || remainingCredit() <= 0) return pause(buffered);
        const end = Math.min(pending.length, offset + Math.min(chunkSize, remainingCredit()));
        const accepted = data.sendMessageBinary(pending.subarray(offset, end));
        // false can mean queued. Never replay an ambiguous chunk into an ordered record.
        if (!accepted && (!data.isOpen() || data.bufferedAmount() === 0)) return close();
        sent += end - offset;
        offset = end;
        if (offset === pending.length) {
          pending = undefined;
          const queued = data.bufferedAmount();
          if (queued >= HIGH_WATER_BYTES || remainingCredit() <= 0) return pause(queued);
        }
      }
    } catch {
      close();
    }
  }

  const open = () => {
    if (closed || source) return;
    try {
      const negotiated = data.maxMessageSize();
      if (negotiated > 0) chunkSize = Math.min(negotiated, DEVICE_PREVIEW_DIRECT_CHUNK_BYTES);
      source = connect({
        close,
        write: (bytes) => {
          if (closed || !bytes.length) return;
          if (pending || paused) return close();
          pending = bytes;
          offset = 0;
          pump();
        },
      });
      if (!source) return close();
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
      if (!source || typeof message !== "string" || message.length > 20) return close();
      if (message === DEVICE_PREVIEW_DIRECT_PING) {
        data.sendMessage(DEVICE_PREVIEW_DIRECT_PONG);
        return;
      }
      const match = /^(ack|resync|rx):(0|[1-9]\d{0,15})$/u.exec(message);
      if (!match) return close();
      const value = Number(match[2]);
      if (match[1] === "rx") {
        if (!Number.isSafeInteger(value) || value > sent) return close();
        if (value <= received) return;
        received = value;
        lastProgress = performance.now();
        if (lastProgress - lastReport >= PROGRESS_INTERVAL_MS) {
          lastReport = lastProgress;
          source.report({ kind: "rx", value });
        }
        checkProgress();
      } else {
        if (value > 0xffffffff) return close();
        source.report({ kind: match[1] === "ack" ? "ack" : "resync", value });
      }
    } catch {
      close();
    }
  });
  data.setBufferedAmountLowThreshold(LOW_WATER_BYTES);
  data.onBufferedAmountLow(checkProgress);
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
