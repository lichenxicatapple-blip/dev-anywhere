import { PassThrough } from "node:stream";
import {
  ControlErrorCode,
  decodeFileStreamFrame,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import { FileUploadReceiver, UploadConflict } from "./file-upload-receiver.js";
import type { RelayConnection } from "./relay-connection.js";
import type { SessionManager } from "./session-manager.js";

const UPLOAD_ACK_INTERVAL_BYTES = 256 * 1024;
type UploadRequest = ControlMessage<"remote_file_upload_stream_request">;

interface RemoteFileUploadManagerDeps {
  relayConnection: Pick<RelayConnection, "sendRaw">;
  sessionManager: Pick<SessionManager, "getSession">;
  receiver: FileUploadReceiver;
}

interface PendingChunk {
  body: PassThrough;
  remaining: number;
  sequence: number;
}

// A socket owns the in-flight HTTP bodies only. The receiver outlives reconnections.
export class RemoteFileUploadManager {
  private readonly chunks = new Map<string, PendingChunk>();

  constructor(private readonly deps: RemoteFileUploadManagerDeps) {}

  async start(msg: UploadRequest): Promise<void> {
    const { requestId, action, sessionId } = msg;
    const reply = (
      result: Omit<ControlMessage<"remote_file_upload_stream_response">, "type" | "requestId">,
    ) =>
      this.deps.relayConnection.sendRaw(
        serializeControl({
          type: "remote_file_upload_stream_response",
          requestId,
          ...result,
        }),
      );

    if (action.type !== "discard" && !this.deps.sessionManager.getSession(sessionId)) {
      reply({
        success: false,
        offset: 0,
        error: "会话不存在",
        errorCode: ControlErrorCode.SESSION_NOT_FOUND,
      });
      return;
    }

    const { receiver } = this.deps;
    try {
      switch (action.type) {
        case "status":
          reply({
            success: true,
            ...(action.takeover ? await receiver.recover(msg) : receiver.status(msg)),
          });
          break;
        case "discard":
          await receiver.discard(msg);
          reply({ success: true, offset: 0 });
          break;
        case "finish":
          reply({ success: true, ...(await receiver.finish(msg)) });
          break;
        case "append":
          await this.append(msg, action.offset, action.length);
          break;
      }
    } catch (error) {
      reply({
        success: false,
        offset: 0,
        error: error instanceof Error ? error.message : String(error),
        errorCode:
          error instanceof UploadConflict
            ? ControlErrorCode.OPERATION_CONFLICT
            : ControlErrorCode.UNKNOWN,
      });
    }
  }

  private async append(msg: UploadRequest, offset: number, length: number): Promise<void> {
    const { requestId } = msg;
    if (this.chunks.has(requestId)) throw new UploadConflict("重复的上传请求");
    if (length > msg.size - offset) throw new Error("上传分块超出文件范围");
    const chunk = { body: new PassThrough(), remaining: length, sequence: 0 };
    this.chunks.set(requestId, chunk);
    const { receiver, relayConnection } = this.deps;
    try {
      const receipt = await receiver.append(msg, offset, {
        interrupt: () => chunk.body.destroy(),
        async consume(write) {
          let acknowledged = offset;
          for await (const bytes of chunk.body) {
            const written = await write(bytes);
            if (written - acknowledged >= UPLOAD_ACK_INTERVAL_BYTES) {
              relayConnection.sendRaw(
                serializeControl({
                  type: "remote_file_upload_stream_ack",
                  requestId,
                  offset: written,
                }),
              );
              acknowledged = written;
            }
          }
        },
      });
      if (this.chunks.get(requestId) !== chunk) return;
      if (receipt.offset !== offset + length) throw new Error("上传分块长度不一致");
      relayConnection.sendRaw(
        serializeControl({
          type: "remote_file_upload_stream_response",
          requestId,
          success: true,
          ...receipt,
        }),
      );
    } finally {
      chunk.body.destroy();
      this.chunks.delete(requestId);
    }
  }

  handleBinary(data: Buffer): void {
    const frame = decodeFileStreamFrame(data);
    if (!frame) return;
    const chunk = this.chunks.get(frame.streamId);
    if (!chunk || chunk.body.writableEnded || chunk.body.destroyed) return;
    if (
      frame.chunkSeq !== chunk.sequence ||
      !frame.data.length ||
      frame.data.length > chunk.remaining
    ) {
      chunk.body.destroy();
      return;
    }
    chunk.sequence++;
    chunk.remaining -= frame.data.length;
    chunk.body.write(frame.data);
  }

  complete({ requestId }: ControlMessage<"remote_file_upload_stream_complete">): void {
    this.chunks.get(requestId)?.body.end();
  }

  cancel(requestId: string): void {
    const chunk = this.chunks.get(requestId);
    if (!chunk) return;
    this.chunks.delete(requestId);
    // Let previously forwarded frames reach disk. Only an explicit discard removes the part.
    chunk.body.end();
  }

  cancelAll(): void {
    for (const id of this.chunks.keys()) this.cancel(id);
  }
}
