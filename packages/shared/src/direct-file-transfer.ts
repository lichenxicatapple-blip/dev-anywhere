import { z } from "zod";

export const DIRECT_FILE_CHANNEL = "dev-anywhere-file";
export const DIRECT_FILE_PEER_READY = "dev-anywhere-file-ready";
export const DIRECT_FILE_CHUNK_BYTES = 32 * 1024;
const WINDOW_BYTES = 512 * 1024;
const MAX_QUEUED_BYTES = WINDOW_BYTES + DIRECT_FILE_CHUNK_BYTES;

const controlSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    size: z.number().int().nonnegative().safe(),
    lanDownload: z.literal(true).optional(),
    lanOrigin: z.string().max(512).optional(),
    lanPermissionPending: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal("lan-download"),
    source: z
      .object({
        url: z.string().max(512),
        key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
      })
      .optional(),
  }),
  z.object({ type: z.literal("lan-use") }),
  z.object({ type: z.literal("lan-fallback") }),
  z.object({
    type: z.literal("lan-progress"),
    received: z.number().int().nonnegative().safe(),
    written: z.number().int().nonnegative().safe(),
  }),
  z.object({ type: z.literal("ack"), bytes: z.number().int().nonnegative().safe() }),
  z.object({ type: z.literal("finish") }),
  z.object({ type: z.literal("saved"), path: z.string().min(1).optional() }),
  z.object({ type: z.literal("error"), message: z.string().min(1).max(512) }),
]);

type FileControl = z.infer<typeof controlSchema>;
export type DirectFileFrame = FileControl | Uint8Array;
type WireValue = string | Uint8Array;

export class DirectFileConnectionError extends Error {}

/** A single consumer drains ordered frames. Receiving ends when the channel closes. */
export class DirectFileChannel {
  private readonly frames: DirectFileFrame[] = [];
  private bufferedBytes = 0;
  private failure: Error | undefined;
  private waiter:
    | { resolve: (frame: DirectFileFrame) => void; reject: (error: Error) => void }
    | undefined;

  constructor(private readonly sendWire: (frame: WireValue) => void) {}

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
        if (this.bufferedBytes > MAX_QUEUED_BYTES || this.frames.length >= 64) {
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
  if (frame.type === "error") throw new Error(frame.message);
  if (frame.type !== type) throw new Error("文件传输状态无效");
  return frame as Extract<FileControl, { type: T }>;
}

export async function sendDirectFile(
  channel: DirectFileChannel,
  chunks: AsyncIterable<Uint8Array>,
  size: number,
  committing?: () => void,
): Promise<Extract<FileControl, { type: "saved" }>> {
  let sent = 0;
  let acknowledged = 0;
  for await (const chunk of chunks) {
    if (!chunk.byteLength || chunk.byteLength > DIRECT_FILE_CHUNK_BYTES) {
      throw new Error("文件分块大小无效");
    }
    sent += chunk.byteLength;
    if (sent > size) throw new Error("文件大小在传输过程中发生变化");
    channel.send(chunk);
    if (sent - acknowledged >= WINDOW_BYTES) {
      const ack = expectFileControl(await channel.read(), "ack");
      if (ack.bytes !== sent) throw new Error("接收端确认的文件大小不一致");
      acknowledged = sent;
    }
  }
  if (sent !== size) throw new Error("文件大小在传输过程中发生变化");
  committing?.();
  channel.send({ type: "finish" });
  return expectFileControl(await channel.read(), "saved");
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
    if (received - acknowledged >= WINDOW_BYTES) {
      channel.send({ type: "ack", bytes: received });
      acknowledged = received;
    }
  }
}
