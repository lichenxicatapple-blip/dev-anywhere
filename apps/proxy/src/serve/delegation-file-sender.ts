import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  DELEGATION_CHUNK_BYTES,
  DELEGATION_STREAM_PREFIX,
  DELEGATION_WINDOW_BYTES,
  encodeFileStreamFrame,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { DelegationSource } from "./delegation-sources.js";

type Response = ControlMessage<
  "agent_delegate_file_ack" | "agent_delegate_file_saved" | "agent_delegate_file_reset"
>;

export interface AttachmentTransfer {
  deliveryId: string;
  index: number;
  file: DelegationSource;
  signal: AbortSignal;
  written(offset: number): void;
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
    { deliveryId, index, file, signal, written }: AttachmentTransfer,
  ) {
    const streamId = DELEGATION_STREAM_PREFIX + randomUUID();
    const { size } = file.manifest;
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
      if (!response || response.type === "agent_delegate_file_reset") {
        failure =
          !response || response.retryable ? new Interrupted() : new Error("接收端拒绝委派文件");
      } else if (response.type === "agent_delegate_file_saved") {
        if (!finishing) return;
        saved = true;
      } else {
        const { offset } = response;
        if (offset > size || (acknowledged !== undefined && offset > sent)) {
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
            const bytes = await file.read(sent, Math.min(available, DELEGATION_CHUNK_BYTES));
            signal.throwIfAborted();
            if (failure) throw failure;
            sent += bytes.byteLength;
            send(encodeFileStreamFrame(streamId, sequence++, bytes));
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
