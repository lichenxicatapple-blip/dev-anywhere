import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  DELEGATION_CHUNK_BYTES,
  DELEGATION_IDLE_MS,
  DELEGATION_STREAM_PREFIX,
  DELEGATION_WINDOW_BYTES,
  encodeFileStreamFrame,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { DelegationCipher } from "../common/delegation-crypto.js";
import type { DelegationContext } from "../common/service-control.js";
import type { DelegationSource } from "./delegation-sources.js";

type Response = ControlMessage<
  | "agent_delegate_file_ack"
  | "agent_delegate_file_saved"
  | "agent_delegate_file_reset"
  | "agent_delegate_pacing"
>;

export interface AttachmentTransfer {
  deliveryId: string;
  index: number;
  file: DelegationSource;
  signal: AbortSignal;
  cipher?: DelegationCipher;
  throttled?(elapsedMs: number): void;
  written(offset: number): void;
}

// Hash each pinned file once for all recipients without keeping it in memory.
export async function attachmentHashes(
  files: DelegationSource[],
  targetSessionId: string,
  context?: DelegationContext,
) {
  const hashes: string[] = [];
  let last = performance.now();
  for (const [index, file] of files.entries()) {
    const digest = createHash("sha256");
    for (let offset = 0; offset < file.manifest.size; ) {
      context?.signal.throwIfAborted();
      const chunk = await file.read(offset, Math.min(1024 * 1024, file.manifest.size - offset));
      digest.update(chunk);
      offset += chunk.byteLength;
      if (performance.now() - last >= DELEGATION_IDLE_MS / 3) {
        last = performance.now();
        context?.progress({ phase: "hashing", targetSessionId, index, offset });
      }
    }
    file.verify();
    hashes.push(digest.digest("hex"));
  }
  return hashes;
}

// A short positional read must not create a short record in mid-file.
export async function readRecord(file: DelegationSource, offset: number) {
  const length = Math.min(DELEGATION_CHUNK_BYTES, file.manifest.size - offset);
  const first = await file.read(offset, length);
  if (first.length === length) return first;
  const result = Buffer.allocUnsafe(length);
  result.set(first);
  for (let cursor = first.length; cursor < length; ) {
    const next = await file.read(offset + cursor, length - cursor);
    result.set(next, cursor);
    cursor += next.length;
  }
  return result;
}

class Interrupted extends Error {}

export class DelegationFileSender {
  private socket?: WebSocket;
  private readonly streams = new Map<string, (message?: Response) => void>();

  connected(socket: WebSocket) {
    this.socket = socket;
  }

  disconnect() {
    this.socket = undefined;
    for (const interrupt of this.streams.values()) interrupt();
  }

  handle(message: Response) {
    this.streams.get(message.streamId)?.(message);
  }

  /** The Relay slow path always starts by recovering the destination offset.
   * It is safe to enter after a partial write by a different transport. */
  async send(transfer: AttachmentTransfer) {
    const { signal } = transfer;
    for (const backoff of [0, 300, 1_200, 3_000]) {
      if (backoff) await delay(backoff, undefined, { signal });
      // The control socket registers before /proxy-files is authorized.
      for (let i = 0; !this.socket && i < 50; i++) await delay(100, undefined, { signal });
      signal.throwIfAborted();
      if (!this.socket) continue;
      try {
        await this.stream(this.socket, transfer);
        return;
      } catch (error) {
        if (!(error instanceof Interrupted)) throw error;
      }
    }
    throw new Error("委派文件中转连接未恢复");
  }

  private async stream(
    socket: WebSocket,
    { deliveryId, index, file, signal, written, cipher, throttled }: AttachmentTransfer,
  ) {
    const streamId = DELEGATION_STREAM_PREFIX + randomUUID();
    const { size } = file.manifest;
    const records = cipher?.records(streamId, index, size);
    let waitedMs = 0;
    let acknowledged: number | undefined;
    let sent = 0;
    let sequence = 0;
    let finishing = false;
    let saved = false;
    let failure: Error | undefined;
    let wake: (() => void) | undefined;
    const interrupt = () => wake?.();

    const send = (data: string | Uint8Array) => {
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) throw new Interrupted();
      socket.send(data, { binary: typeof data !== "string", compress: false }, (error) => {
        if (error) socket.terminate();
      });
    };
    this.streams.set(streamId, (response) => {
      if (response?.type === "agent_delegate_pacing") {
        if (
          response.deliveryId === deliveryId &&
          response.index === index &&
          !finishing &&
          acknowledged !== undefined &&
          acknowledged < sent &&
          response.waitedMs > waitedMs
        ) {
          throttled?.(response.waitedMs - waitedMs);
          waitedMs = response.waitedMs;
        }
        return;
      }
      if (!response || response.type === "agent_delegate_file_reset") {
        failure =
          !response || response.retryable ? new Interrupted() : new Error("接收端拒绝委派文件");
      } else if (response.type === "agent_delegate_file_saved") {
        if (!finishing) return;
        saved = true;
      } else {
        const { offset } = response;
        if (
          offset > size ||
          (records && offset !== size && offset % DELEGATION_CHUNK_BYTES) ||
          (acknowledged !== undefined && offset > sent)
        ) {
          failure = new Error("无效的委派文件偏移");
        } else if (acknowledged === undefined || offset > acknowledged) {
          if (acknowledged === undefined) sent = offset;
          acknowledged = offset;
          if (offset > 0) written(offset);
        }
      }
      interrupt();
    });
    signal.addEventListener("abort", interrupt, { once: true });
    try {
      file.verify();
      send(serializeControl({ type: "agent_delegate_file_open", streamId, deliveryId, index }));
      while (!saved) {
        signal.throwIfAborted();
        if (failure) throw failure;
        if (acknowledged !== undefined && !finishing) {
          if (acknowledged === size) {
            file.verify();
            finishing = true;
            send(serializeControl({ type: "agent_delegate_file_finish", streamId }));
            continue;
          }
          const available = Math.min(size, acknowledged + DELEGATION_WINDOW_BYTES) - sent;
          if (available > 0) {
            if (!sequence) file.verify();
            const bytes = records
              ? await readRecord(file, sent)
              : await file.read(sent, Math.min(available, DELEGATION_CHUNK_BYTES));
            signal.throwIfAborted();
            if (failure) throw failure;
            const data = records ? records.encrypt(sent, bytes) : bytes;
            sent += bytes.byteLength;
            send(encodeFileStreamFrame(streamId, sequence++, data));
            continue;
          }
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    } finally {
      signal.removeEventListener("abort", interrupt);
      this.streams.delete(streamId);
      if (!saved && !failure && this.socket === socket && socket.readyState === WebSocket.OPEN)
        send(serializeControl({ type: "agent_delegate_file_reset", streamId, retryable: false }));
    }
  }
}
