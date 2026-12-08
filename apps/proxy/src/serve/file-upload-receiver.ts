import { mkdir, open, statfs, unlink } from "node:fs/promises";
import { nanoid } from "nanoid";
import {
  receiveDirectFile,
  type ControlMessage,
  type DirectFileChannel,
} from "@dev-anywhere/shared";
import { REMOTE_UPLOAD_DIR, stageUpload } from "./upload-storage.js";

type Upload = Extract<
  ControlMessage<"remote_file_direct_request">["transfer"],
  { direction: "upload" }
>;

export class FileUploadReceiver {
  private reservedBytes = 0;
  constructor(private readonly directory = REMOTE_UPLOAD_DIR) {}

  async open(transfer: Upload) {
    await mkdir(this.directory, { recursive: true });
    const disk = await statfs(this.directory, { bigint: true });
    if (BigInt(transfer.size) + BigInt(this.reservedBytes) > disk.bavail * disk.bsize)
      throw new Error("开发机磁盘空间不足");
    const staged = stageUpload(transfer, this.directory, nanoid(12));
    this.reservedBytes += transfer.size;
    const file = await open(staged.partial, "wx", 0o600).catch((error) => {
      this.reservedBytes -= transfer.size;
      throw error;
    });
    let received = 0;
    let closing: Promise<void> | undefined;
    const close = () =>
      (closing ??= file.close().finally(() => {
        this.reservedBytes -= transfer.size;
      }));
    const discard = async () => {
      try {
        await close();
      } finally {
        staged.discard();
      }
    };
    return {
      get bytes() {
        return received;
      },
      discard,
      async write(chunk: Uint8Array) {
        if (received + chunk.byteLength > transfer.size)
          throw new Error("接收到的文件超出声明大小");
        for (let offset = 0; offset < chunk.length; ) {
          const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
          if (!bytesWritten) throw new Error("无法写入上传文件");
          offset += bytesWritten;
          received += bytesWritten;
        }
      },
      async finish() {
        if (received !== transfer.size) throw new Error("接收到的文件大小不一致");
        await close();
        return staged.publish();
      },
    };
  }

  async receive(channel: DirectFileChannel, transfer: Upload): Promise<void> {
    const upload = await this.open(transfer);
    try {
      channel.send({ type: "ready", size: transfer.size });
      await receiveDirectFile(channel, transfer.size, upload.write);
      const path = await upload.finish();
      try {
        channel.send({ type: "saved", path });
      } catch (error) {
        await unlink(path);
        throw error;
      }
    } finally {
      await upload.discard();
    }
  }
}
