import type { DataChannel, PeerConnection } from "node-datachannel";
import {
  DirectFileChannel,
  type FilePeerTraffic,
  type RemoteIceCandidates,
} from "@dev-anywhere/shared";

let configured = false;

/** SCTP settings are process-wide. The synchronous guard runs after the
 * optional module loads, before either kind of file peer can be created. */
export async function loadFileRtc() {
  const rtc = await import("node-datachannel");
  if (!configured) {
    // Avoid spurious T3-rtx collapses at 80–120ms RTT while preserving the
    // recovery budgets for both preview and file traffic.
    rtc.setSctpSettings({ minRetransmitTimeout: 450 });
    configured = true;
  }
  return rtc;
}

export function activateIce(
  connection: PeerConnection,
  candidates: RemoteIceCandidates,
  valid: () => boolean,
) {
  candidates.activate((candidate) => {
    // Native has no end-of-candidates API and rejects empty candidates.
    if (!candidate || !valid()) return;
    try {
      connection.addRemoteCandidate(candidate.candidate, candidate.sdpMid);
    } catch {
      // An unsupported interface (e.g. mDNS) must not poison other pairs.
    }
  });
}

export function nativeFileChannel(
  data: DataChannel,
  beforeSend?: () => void,
  traffic?: FilePeerTraffic,
) {
  return new DirectFileChannel(
    (value) => {
      beforeSend?.();
      if (!data.isOpen()) throw new Error("文件直连已断开");
      const sent =
        typeof value === "string" ? data.sendMessage(value) : data.sendMessageBinary(value);
      // Native false also means successfully queued. Never duplicate an ambiguous send.
      if (!sent && !data.bufferedAmount()) throw new Error("文件直连发送失败");
    },
    {
      traffic,
      maxMessageSize: data.maxMessageSize(),
      bufferedAmount: () => data.bufferedAmount(),
      onLow: (threshold, notify) => {
        data.setBufferedAmountLowThreshold(threshold);
        data.onBufferedAmountLow(notify);
      },
    },
  );
}
