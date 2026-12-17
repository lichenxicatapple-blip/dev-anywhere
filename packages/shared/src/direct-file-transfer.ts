import { z } from "zod";
import { ControlErrorCode } from "./constants/control-errors.js";

export const DIRECT_FILE_CHANNEL = "dev-anywhere-file";
export const DIRECT_FILE_PEER_READY = "dev-anywhere-file-ready";
export const DIRECT_FILE_CHUNK_BYTES = 64 * 1024;
const WINDOW_BYTES = 3 * 1024 * 1024;
const ACK_BYTES = 256 * 1024;
const HIGH_WATER_BYTES = 256 * 1024;
const LOW_WATER_BYTES = 64 * 1024;
const MAX_QUEUED_BYTES = WINDOW_BYTES + DIRECT_FILE_CHUNK_BYTES;

const controlSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    size: z.number().int().nonnegative().safe(),
  }),
  z.object({ type: z.literal("ack"), bytes: z.number().int().nonnegative().safe() }),
  z.object({ type: z.literal("finish") }),
  z.object({ type: z.literal("saved"), path: z.string().min(1).optional() }),
  z.object({
    type: z.literal("error"),
    message: z.string().min(1).max(512),
    errorCode: z.literal(ControlErrorCode.OPERATION_CONFLICT).optional(),
  }),
]);

type FileControl = z.infer<typeof controlSchema>;
type DirectFileFrame = FileControl | Uint8Array;
type WireValue = string | Uint8Array;

export class DirectFileConnectionError extends Error {}

export class FileVersionConflict extends Error {
  readonly errorCode = ControlErrorCode.OPERATION_CONFLICT;
  constructor() {
    super("文件版本已改变");
  }
}

// A busy SCTP stream can starve a smaller stream even when bufferedAmount is
// low. Coalesce control sends and let each file yield at its next ACK boundary.
// A live display gets periodic turns without a timer or a permanent stop-and-wait.
export class FilePeerTraffic {
  previews = 0;
  private revision = 0;

  controlSent(): void {
    this.revision++;
  }

  sender(): () => boolean {
    let observed = this.revision;
    let lastTurn = performance.now();
    return () => {
      if (observed === this.revision && (!this.previews || performance.now() - lastTurn < 250))
        return false;
      observed = this.revision;
      lastTurn = performance.now();
      return true;
    };
  }
}

type SendBuffer = {
  traffic?: FilePeerTraffic;
  maxMessageSize: number;
  bufferedAmount(): number;
  onLow(threshold: number, notify: () => void): void;
};

/** A single consumer drains ordered frames. Receiving ends when the channel closes. */
export class DirectFileChannel {
  private readonly frames: DirectFileFrame[] = [];
  private bufferedBytes = 0;
  private failure: Error | undefined;
  private waiter:
    | { resolve: (frame: DirectFileFrame) => void; reject: (error: Error) => void }
    | undefined;

  readonly chunkBytes: number;
  readonly shouldYield?: () => boolean;
  private drain?: () => void;

  constructor(
    private readonly sendWire: (frame: WireValue) => void,
    private readonly buffer?: SendBuffer,
  ) {
    this.shouldYield = buffer?.traffic?.sender();
    this.chunkBytes = Math.min(DIRECT_FILE_CHUNK_BYTES, buffer?.maxMessageSize || Infinity);
    buffer?.onLow(LOW_WATER_BYTES, () => this.drain?.());
  }

  async writable(): Promise<void> {
    if (this.failure) throw this.failure;
    if (!this.buffer || this.buffer.bufferedAmount() < HIGH_WATER_BYTES) return;
    await new Promise<void>((resolve) => {
      this.drain = resolve;
      // The native SCTP thread may drain between the check and listener.
      if (this.buffer!.bufferedAmount() <= LOW_WATER_BYTES) resolve();
    });
    this.drain = undefined;
    if (this.failure) throw this.failure;
  }

  send(frame: DirectFileFrame): void {
    if (this.failure) throw this.failure;
    this.sendWire(frame instanceof Uint8Array ? frame : JSON.stringify(frame));
  }

  receive(value: WireValue): void {
    if (this.failure) return;
    let frame: DirectFileFrame;
    try {
      if (typeof value === "string") {
        if (value.length > 4096) throw new Error("文件传输控制帧无效");
        frame = controlSchema.parse(JSON.parse(value));
      } else {
        if (!value.byteLength || value.byteLength > DIRECT_FILE_CHUNK_BYTES) {
          throw new Error("文件分块大小无效");
        }
        frame = value;
      }
      if (this.waiter) {
        const { resolve } = this.waiter;
        this.waiter = undefined;
        resolve(frame);
      } else {
        this.bufferedBytes += frame instanceof Uint8Array ? frame.byteLength : 0;
        if (this.bufferedBytes > MAX_QUEUED_BYTES || this.frames.length >= 256) {
          throw new Error("发送端超过文件传输窗口");
        }
        this.frames.push(frame);
      }
    } catch (error) {
      this.close(error instanceof Error ? error : new Error("文件传输帧无效"));
    }
  }

  close(error = new DirectFileConnectionError("文件直连已断开")): void {
    if (this.failure) return;
    this.failure = error;
    this.frames.length = 0;
    this.drain?.();
    this.waiter?.reject(error);
    this.waiter = undefined;
  }

  async read(): Promise<DirectFileFrame> {
    if (this.failure) throw this.failure;
    const queued = this.frames.shift();
    if (queued) {
      this.bufferedBytes -= queued instanceof Uint8Array ? queued.byteLength : 0;
      return queued;
    }
    if (this.waiter) throw new Error("文件传输只能有一个读取者");
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }
}

export function expectFileControl<T extends FileControl["type"]>(
  frame: DirectFileFrame,
  type: T,
): Extract<FileControl, { type: T }> {
  if (frame instanceof Uint8Array) throw new Error("文件传输状态无效");
  if (frame.type === "error") {
    if (frame.errorCode === ControlErrorCode.OPERATION_CONFLICT) throw new FileVersionConflict();
    throw new Error(frame.message);
  }
  if (frame.type !== type) throw new Error("文件传输状态无效");
  return frame as Extract<FileControl, { type: T }>;
}

export async function sendDirectFile(
  channel: DirectFileChannel,
  chunks: AsyncIterable<Uint8Array>,
  size: number,
  onAcknowledged?: (bytes: number) => void,
): Promise<Extract<FileControl, { type: "saved" }>> {
  // Acknowledge asynchronously. At 100 ms RTT a 3 MiB window covers a full
  // 100 Mbps pipe while the much smaller SCTP queue leaves room for control.
  const ceiling = Math.min(WINDOW_BYTES, channel.chunkBytes * 128);
  const minimum = ACK_BYTES + channel.chunkBytes;
  if (ceiling < minimum) throw new Error("文件直连消息上限过低");
  let window = Math.min(ceiling, 2 * ACK_BYTES);
  let sampledAt = 0;
  let sampledBytes = 0;
  let boundary = 0;
  let sent = 0;
  let acknowledged = 0;
  let finished = false;
  let resume: (() => void) | undefined;
  const receipts = async () => {
    for (;;) {
      const frame = await channel.read();
      if (!(frame instanceof Uint8Array) && frame.type === "ack") {
        if (frame.bytes <= acknowledged || frame.bytes > sent)
          throw new Error("接收端确认的文件大小不一致");
        acknowledged = frame.bytes;
        // Size the window from completed writes. Keep one ACK interval plus
        // about 300ms of data in flight, so slow links don't queue many seconds.
        const now = performance.now();
        const elapsed = now - sampledAt;
        if (!sampledBytes || elapsed >= 100) {
          if (sampledBytes) {
            const rate = (acknowledged - sampledBytes) / elapsed;
            window = Math.max(minimum, Math.min(ceiling, ACK_BYTES + rate * 300));
          }
          sampledAt = now;
          sampledBytes = acknowledged;
        }
        if (acknowledged < size) onAcknowledged?.(acknowledged);
        resume?.();
      } else {
        const saved = expectFileControl(frame, "saved");
        if (!finished) throw new Error("文件尚未发送完成");
        return saved;
      }
    }
  };
  const produce = async () => {
    for await (const chunk of chunks) {
      if (!chunk.byteLength || chunk.byteLength > channel.chunkBytes)
        throw new Error("文件分块大小无效");
      if (sent + chunk.byteLength > size) throw new Error("文件大小在传输过程中发生变化");
      await channel.writable();
      // Wait only at a boundary that actually triggers a receipt. This also
      // works when the negotiated chunk size does not divide ACK_BYTES.
      const yielding = sent === boundary && channel.shouldYield?.();
      while ((yielding && acknowledged < sent) || sent + chunk.byteLength - acknowledged > window) {
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
        resume = undefined;
        await channel.writable();
      }
      sent += chunk.byteLength;
      if (sent - boundary >= ACK_BYTES) boundary = sent;
      channel.send(chunk);
    }
    if (sent !== size) throw new Error("文件大小在传输过程中发生变化");
    finished = true;
    channel.send({ type: "finish" });
  };
  try {
    const [saved] = await Promise.all([receipts(), produce()]);
    return saved;
  } catch (error) {
    channel.close(error instanceof Error ? error : undefined);
    resume?.();
    throw error;
  }
}

export async function receiveDirectFile(
  channel: DirectFileChannel,
  size: number,
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  let received = 0;
  let acknowledged = 0;
  for (;;) {
    const frame = await channel.read();
    if (!(frame instanceof Uint8Array)) {
      expectFileControl(frame, "finish");
      if (received !== size) throw new Error("接收到的文件大小不一致");
      return;
    }
    received += frame.byteLength;
    if (received > size) throw new Error("接收到的文件超出声明大小");
    await write(frame);
    if (received - acknowledged >= ACK_BYTES || received === size) {
      channel.send({ type: "ack", bytes: received });
      acknowledged = received;
    }
  }
}
