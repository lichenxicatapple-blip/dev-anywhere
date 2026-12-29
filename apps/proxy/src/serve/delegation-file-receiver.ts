import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { WebSocket } from "ws";
import {
  DELEGATION_ACK_BYTES,
  DELEGATION_CHUNK_BYTES,
  DELEGATION_WINDOW_BYTES,
  serializeControl,
  type ControlMessage,
  type DecodedFileStreamFrame,
  type DelegationFileMessage,
  type DirectFileChannel,
} from "@dev-anywhere/shared";
import type { DelegationCipher } from "../common/delegation-crypto.js";
import { serviceLogger } from "../common/logger.js";
import {
  DelegationIntegrityError,
  type DelegatedUpload,
  type FileUploadReceiver,
} from "./file-upload-receiver.js";

interface Batch {
  cipher?: DelegationCipher;
  uploads: DelegatedUpload[];
  paths: string[];
  progress(): void;
  current?: Stream;
  closePeer?: (() => void) | null;
  direct?: Promise<void>;
  tail: Promise<void>;
  offset: number;
}

interface Stream {
  batch: Batch;
  id: string;
  index: number;
  socket: WebSocket;
  upload: DelegatedUpload;
  body: Readable;
  sequence: number;
  received: number;
  acknowledged: number;
  waitedMs: number;
  records?: ReturnType<DelegationCipher["records"]>;
  phase: "opening" | "writing" | "written" | "finishing";
}

function send(socket: WebSocket, message: DelegationFileMessage) {
  if (socket.readyState === WebSocket.OPEN)
    socket.send(serializeControl(message), (error) => {
      if (error) socket.terminate();
    });
}

/** A delivery owns its files across file-socket generations. Only its control
 * transaction may expose their paths to the local session or discard them. */
export class DelegationFileReceiver {
  private readonly batches = new Map<string, Batch>();
  private readonly streams = new Map<string, Stream>();

  constructor(
    private readonly receiver: FileUploadReceiver,
    private readonly invalid: (deliveryId: string) => void,
  ) {}

  prepare(
    message: ControlMessage<"agent_delegate_prepare">,
    progress: () => void,
    security?: { cipher: DelegationCipher; hashes: string[] },
  ) {
    const { deliveryId, targetSessionId, files } = message;
    this.batches.set(deliveryId, {
      cipher: security?.cipher,
      uploads: files.map(({ size, fileName }, index) => ({
        deliveryId,
        sessionId: targetSessionId,
        kind: "delegate",
        // A repeated Relay delivery ID must never reuse an earlier file's
        // receipt. Keep this local ID stable only for retries in this batch.
        uploadId: security ? randomUUID() : String(index),
        sha256: security?.hashes[index],
        size,
        fileName,
        mimeType: "application/octet-stream",
      })),
      paths: [],
      offset: 0,
      tail: Promise.resolve(),
      progress,
    });
  }

  peerCipher(deliveryId: string) {
    return this.batches.get(deliveryId)?.cipher;
  }

  directRecords(deliveryId: string, index: number, peerId: string) {
    const batch = this.batches.get(deliveryId);
    return batch?.cipher?.records(peerId, index, batch.uploads[index].size);
  }

  bindPeer(deliveryId: string, close: () => void): boolean {
    const batch = this.batches.get(deliveryId);
    if (!batch || batch.closePeer !== undefined || batch.current || batch.paths.length)
      return false;
    batch.closePeer = close;
    return true;
  }

  /** A remote peer supplies only an index. The recipient owns all upload
   * metadata, including the filename, size, session and writer identity. */
  async receiveDirect(
    deliveryId: string,
    index: number,
    channel: DirectFileChannel,
    notify: { written(offset: number): void; published(): void },
  ) {
    const batch = this.batches.get(deliveryId);
    const upload = batch?.uploads[index];
    if (
      !batch?.closePeer ||
      batch.current ||
      batch.direct ||
      index !== batch.paths.length ||
      !upload
    )
      throw new Error("未授权的委派文件通道");
    const direct = this.receiver.receive(channel, upload, {
      written: (offset) => {
        if (offset - batch.offset >= DELEGATION_ACK_BYTES || offset === upload.size) {
          this.written(batch, index, offset);
          if (batch.closePeer) notify.written(offset);
        }
      },
      published: (path) => {
        this.published(batch, index, path);
        if (batch.closePeer) notify.published();
      },
    });
    batch.direct = direct;
    try {
      await direct;
    } catch (error) {
      if (error instanceof DelegationIntegrityError) this.invalid(deliveryId);
      throw error;
    } finally {
      batch.direct = undefined;
    }
  }

  private written(batch: Batch, index: number, offset: number) {
    if (index === batch.paths.length && offset > batch.offset) {
      batch.offset = offset;
      batch.progress();
    }
  }

  private published(batch: Batch, index: number, path: string) {
    if (batch.paths.length !== index) return;
    batch.paths.push(path);
    batch.offset = 0;
    batch.progress();
  }

  private retirePeer(batch: Batch) {
    const close = batch.closePeer;
    batch.closePeer = null;
    close?.();
  }

  paths(deliveryId: string): string[] {
    const batch = this.batches.get(deliveryId);
    if (
      !batch ||
      batch.current ||
      batch.paths.length !== batch.uploads.length ||
      batch.uploads.some((file, i) => this.receiver.status(file).path !== batch.paths[i])
    )
      throw new Error("委派附件尚未全部保存");
    return batch.paths;
  }

  async release(deliveryId: string, discard: boolean) {
    const batch = this.batches.get(deliveryId);
    if (!batch) return;
    this.batches.delete(deliveryId);
    this.retirePeer(batch);
    if (batch.current) this.detach(batch.current);
    if (!discard) return;
    await batch.direct?.catch(() => {});
    await batch.tail;
    // Transfer is sequential. Only the published prefix and at most one
    // incomplete writer can belong to this delivery.
    for (let index = 0; index <= batch.paths.length && index < batch.uploads.length; index++) {
      const upload = batch.uploads[index];
      try {
        if (index < batch.paths.length) await this.receiver.discardDelegation(upload);
        else await this.receiver.discard(upload);
      } catch (err) {
        serviceLogger.warn({ deliveryId, index, err }, "Could not remove undelivered attachment");
      }
    }
  }

  disconnect() {
    for (const stream of this.streams.values()) this.detach(stream);
  }

  private detach(stream: Stream) {
    if (stream.batch.current !== stream) return;
    stream.batch.current = undefined;
    this.streams.delete(stream.id);
    stream.body.destroy();
  }

  private reject(stream: Stream) {
    if (stream.batch.current !== stream) return;
    this.detach(stream);
    send(stream.socket, {
      type: "agent_delegate_file_reset",
      streamId: stream.id,
      retryable: false,
    });
    if (stream.batch.cipher) this.invalid(stream.upload.deliveryId);
  }

  paced({ streamId, deliveryId, index, waitedMs }: ControlMessage<"agent_delegate_pacing">) {
    const stream = this.streams.get(streamId);
    if (
      !stream ||
      stream.upload.deliveryId !== deliveryId ||
      stream.index !== index ||
      stream.phase !== "writing" ||
      stream.waitedMs >= waitedMs
    )
      return;
    stream.waitedMs = waitedMs;
    stream.batch.progress();
    this.receiver.delegationThrottled(stream.upload);
  }

  open(
    socket: WebSocket,
    { deliveryId, index, streamId }: ControlMessage<"agent_delegate_file_open">,
  ) {
    const batch = this.batches.get(deliveryId);
    const upload = batch?.uploads[index];
    if (
      !batch ||
      !upload ||
      (index !== batch.paths.length && index !== batch.paths.length - 1) ||
      batch.current ||
      this.streams.has(streamId)
    ) {
      send(socket, { type: "agent_delegate_file_reset", streamId, retryable: false });
      return;
    }
    this.retirePeer(batch);
    const stream: Stream = {
      id: streamId,
      batch,
      index,
      upload,
      socket,
      sequence: 0,
      received: 0,
      acknowledged: 0,
      waitedMs: 0,
      records: batch.cipher?.records(streamId, index, upload.size),
      phase: "opening",
      body: new Readable({ objectMode: true, read() {} }),
    };
    batch.current = stream;
    this.streams.set(streamId, stream);
    // A disconnected writer may still be completing its last disk write.
    batch.tail = batch.tail.then(() => this.append(stream)).catch(() => this.reject(stream));
  }

  private acknowledge(stream: Stream, offset: number) {
    const { batch } = stream;
    if (batch.current !== stream) return;
    stream.acknowledged = offset;
    this.written(batch, stream.index, offset);
    send(stream.socket, { type: "agent_delegate_file_ack", streamId: stream.id, offset });
  }

  private async append(stream: Stream) {
    const { batch, upload, body } = stream;
    if (batch.current !== stream) return;
    // Recover interrupts a stalled direct writer. Never wait on that writer
    // first. A concurrent direct finish may already have published the file.
    const { offset } = await this.receiver.recover(upload);
    if (batch.current !== stream) return;
    if (stream.records && offset !== upload.size && offset % DELEGATION_CHUNK_BYTES)
      throw new Error("委派文件断点未对齐");
    stream.received = offset;
    if (offset < upload.size) {
      const receipt = await this.receiver.append(upload, offset, {
        interrupt: () => body.destroy(),
        consume: async (write) => {
          if (batch.current !== stream) return;
          stream.phase = "writing";
          this.acknowledge(stream, offset);
          for await (const chunk of body) {
            if (batch.current !== stream) return;
            const written = await write(chunk);
            if (written < upload.size && written - stream.acknowledged >= DELEGATION_ACK_BYTES)
              this.acknowledge(stream, written);
          }
        },
      });
      if (receipt.offset !== upload.size) throw new Error("委派文件未写完");
    }
    // The final ACK is sent after append releases its writer, including for
    // an empty file or a lost previous finish receipt.
    stream.phase = "written";
    this.acknowledge(stream, upload.size);
  }

  binary(frame: DecodedFileStreamFrame) {
    const stream = this.streams.get(frame.streamId);
    if (!stream) return;
    if (stream.phase !== "writing" || frame.chunkSeq !== stream.sequence)
      return this.reject(stream);
    let data = frame.data;
    try {
      if (stream.records) data = stream.records.decrypt(stream.received, data);
    } catch {
      return this.reject(stream);
    }
    const length = data.byteLength;
    if (
      !length ||
      length > DELEGATION_CHUNK_BYTES ||
      stream.received + length >
        Math.min(stream.upload.size, stream.acknowledged + DELEGATION_WINDOW_BYTES)
    )
      return this.reject(stream);
    stream.sequence++;
    stream.received += length;
    stream.body.push(data);
    if (stream.received === stream.upload.size) stream.body.push(null);
  }

  finish(streamId: string) {
    const stream = this.streams.get(streamId);
    if (!stream || stream.phase !== "written") return;
    const { batch, index, upload, socket } = stream;
    stream.phase = "finishing";
    batch.tail = batch.tail
      .then(async () => {
        if (batch.current !== stream) return;
        const { path } = await this.receiver.finish(upload);
        if (!path) throw new Error("委派附件发布失败");
        this.published(batch, index, path);
        if (batch.current !== stream) return;
        this.detach(stream);
        send(socket, { type: "agent_delegate_file_saved", streamId });
      })
      .catch(() => this.reject(stream));
  }

  reset(streamId: string) {
    const stream = this.streams.get(streamId);
    if (stream) this.detach(stream);
  }
}
