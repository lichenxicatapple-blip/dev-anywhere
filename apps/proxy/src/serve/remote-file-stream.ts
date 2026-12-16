import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  openSync,
  statSync,
  type ReadStream,
} from "node:fs";
import { basename } from "node:path";
import {
  ControlErrorCode,
  DIRECT_FILE_CHUNK_BYTES,
  encodeFileStreamFrame,
  parseRemoteFileRange,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { ControlErrorCode as ControlErrorCodeType } from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import { classifyPathError } from "./path-errors.js";
import { guessMimeType, resolveRemoteFilePath } from "./remote-file-path.js";
import type { RelayConnection } from "./relay-connection.js";
import type { SessionManager } from "./session-manager.js";

const FILE_STREAM_WINDOW_CHUNKS = 4;

interface RemoteFileStreamManagerDeps {
  relayConnection: Pick<RelayConnection, "sendRaw" | "sendBinary">;
  sessionManager: SessionManager;
}

interface ActiveFileStream {
  stream: ReadStream;
  chunkSeq: number;
  completed: boolean;
  canceled: boolean;
  acknowledgedSeq: number;
  ended: boolean;
}

function errorCode(err: unknown): ControlErrorCodeType {
  if (
    err instanceof Error &&
    "errorCode" in err &&
    typeof (err as { errorCode?: unknown }).errorCode === "string"
  ) {
    return (err as { errorCode: ControlErrorCodeType }).errorCode;
  }
  return classifyPathError(err);
}

export function readRemoteFileMetadata(
  sessions: Pick<SessionManager, "getSession">,
  { requestId, sessionId, path }: ControlMessage<"remote_file_metadata_request">,
): ControlMessage<"remote_file_metadata_response"> {
  const response = { type: "remote_file_metadata_response", requestId, sessionId, path } as const;
  const session = sessions.getSession(sessionId);
  if (!session) {
    serviceLogger.warn(
      { sessionId, requestId },
      "Remote file metadata rejected: session not found",
    );
    return {
      ...response,
      success: false,
      error: "会话不存在",
      errorCode: ControlErrorCode.SESSION_NOT_FOUND,
    };
  }

  try {
    const resolvedPath = resolveRemoteFilePath(path, session.cwd);
    const stat = statSync(resolvedPath);
    if (!stat.isFile()) {
      return {
        ...response,
        success: false,
        error: "路径不是普通文件",
        errorCode: ControlErrorCode.INVALID_PATH,
      };
    }

    serviceLogger.info(
      { sessionId, requestId, path, size: stat.size },
      "Remote file metadata resolved",
    );
    return {
      ...response,
      success: true,
      path: resolvedPath,
      mimeType: guessMimeType(resolvedPath),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      fileName: basename(resolvedPath) || "download",
    };
  } catch (err) {
    const code = errorCode(err);
    serviceLogger.warn(
      { sessionId, requestId, path, errorCode: code, error: String(err) },
      "Remote file metadata failed",
    );
    return {
      ...response,
      success: false,
      error: err instanceof Error ? err.message : String(err),
      errorCode: code,
    };
  }
}

export class RemoteFileStreamManager {
  private readonly activeStreams = new Map<string, ActiveFileStream>();

  constructor(private readonly deps: RemoteFileStreamManagerDeps) {}

  start(msg: ControlMessage<"remote_file_stream_request">): void {
    const { streamId, sessionId, path } = msg;
    if (this.activeStreams.has(streamId)) {
      this.sendResponse({
        streamId,
        sessionId,
        success: false,
        error: "文件流已存在",
        errorCode: ControlErrorCode.UNKNOWN,
      });
      return;
    }

    const session = this.deps.sessionManager.getSession(sessionId);
    if (!session) {
      this.sendResponse({
        streamId,
        sessionId,
        success: false,
        path,
        error: "会话不存在",
        errorCode: ControlErrorCode.SESSION_NOT_FOUND,
      });
      serviceLogger.warn({ sessionId, streamId }, "Remote file stream rejected: session not found");
      return;
    }

    let fd: number | undefined;
    try {
      const resolvedPath = resolveRemoteFilePath(path, session.cwd);
      // Pin the descriptor on resumed reads so a rename between stat and open
      // cannot splice an unrelated file onto the prefix already delivered.
      if (msg.version) fd = openSync(resolvedPath, constants.O_RDONLY | constants.O_NONBLOCK);
      const stat = fd === undefined ? statSync(resolvedPath) : fstatSync(fd);
      if (!stat.isFile()) {
        this.sendResponse({
          streamId,
          sessionId,
          success: false,
          path,
          error: "路径不是普通文件",
          errorCode: ControlErrorCode.INVALID_PATH,
        });
        return;
      }

      if (msg.version && (msg.version.size !== stat.size || msg.version.mtimeMs !== stat.mtimeMs)) {
        this.sendResponse({
          streamId,
          sessionId,
          success: false,
          error: "文件版本已改变",
          errorCode: ControlErrorCode.OPERATION_CONFLICT,
        });
        return;
      }
      // A HEAD describes the full representation.
      const range = parseRemoteFileRange(msg.head ? undefined : msg.range, stat.size);
      if (range === "invalid") {
        this.sendResponse({
          streamId,
          sessionId,
          success: false,
          statusCode: 416,
          contentRange: `bytes */${stat.size}`,
          size: 0,
          error: "请求的文件范围无效",
        });
        return;
      }
      const response: Omit<ControlMessage<"remote_file_stream_response">, "type"> = {
        streamId,
        sessionId,
        success: true,
        path,
        mimeType: guessMimeType(resolvedPath),
        size: range ? range.end - range.start + 1 : stat.size,
        fileName: basename(resolvedPath) || "download",
        statusCode: range ? 206 : 200,
        ...(range ? { contentRange: `bytes ${range.start}-${range.end}/${stat.size}` } : {}),
      };
      if (msg.head || stat.size === 0) {
        this.sendResponse(response);
        this.complete(streamId, true);
        return;
      }
      const stream = createReadStream(resolvedPath, {
        fd,
        highWaterMark: DIRECT_FILE_CHUNK_BYTES,
        ...(range ?? {}),
      });
      fd = undefined; // ReadStream owns and closes the descriptor.
      const active: ActiveFileStream = {
        stream,
        chunkSeq: 0,
        completed: false,
        canceled: false,
        acknowledgedSeq: -1,
        ended: false,
      };
      this.activeStreams.set(streamId, active);

      this.sendResponse(response);

      stream.on("data", (chunk) => {
        if (active.canceled) return;
        const data = chunk instanceof Buffer ? chunk : Buffer.from(chunk);
        const seq = active.chunkSeq;
        active.chunkSeq += 1;
        if (active.chunkSeq - active.acknowledgedSeq - 1 >= FILE_STREAM_WINDOW_CHUNKS) {
          stream.pause();
        }
        this.deps.relayConnection.sendBinary(encodeFileStreamFrame(streamId, seq, data));
      });

      stream.on("end", () => {
        active.ended = true;
        if (active.acknowledgedSeq === active.chunkSeq - 1) {
          this.complete(streamId, true);
        }
      });

      stream.on("error", (err) => {
        if (active.canceled) return;
        this.complete(streamId, false, err instanceof Error ? err.message : String(err));
      });

      stream.on("close", () => {
        if (!active.completed && !active.canceled && !active.ended) {
          this.complete(streamId, false, "文件流提前关闭");
        }
      });

      serviceLogger.info(
        { sessionId, streamId, path, size: stat.size },
        "Remote file stream started",
      );
    } catch (err) {
      this.sendResponse({
        streamId,
        sessionId,
        success: false,
        path,
        error: err instanceof Error ? err.message : String(err),
        errorCode: errorCode(err),
      });
      serviceLogger.warn(
        { sessionId, streamId, path, errorCode: errorCode(err), error: String(err) },
        "Remote file stream failed before start",
      );
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  cancel(msg: ControlMessage<"remote_file_stream_cancel">): void {
    const active = this.activeStreams.get(msg.streamId);
    if (!active) return;
    active.canceled = true;
    active.completed = true;
    this.activeStreams.delete(msg.streamId);
    active.stream.destroy();
    serviceLogger.info({ streamId: msg.streamId }, "Remote file stream canceled");
  }

  acknowledge(msg: ControlMessage<"remote_file_stream_ack">): void {
    const active = this.activeStreams.get(msg.streamId);
    if (!active || msg.chunkSeq <= active.acknowledgedSeq || msg.chunkSeq >= active.chunkSeq) {
      return;
    }
    active.acknowledgedSeq = msg.chunkSeq;
    if (active.ended && active.acknowledgedSeq === active.chunkSeq - 1) {
      this.complete(msg.streamId, true);
    } else {
      active.stream.resume();
    }
  }

  cancelAll(): void {
    for (const streamId of this.activeStreams.keys()) {
      this.cancel({ type: "remote_file_stream_cancel", streamId });
    }
  }

  private complete(streamId: string, success: boolean, error?: string): void {
    const active = this.activeStreams.get(streamId);
    if (active) {
      active.completed = true;
      this.activeStreams.delete(streamId);
    }
    this.deps.relayConnection.sendRaw(
      serializeControl({
        type: "remote_file_stream_complete",
        streamId,
        success,
        ...(error ? { error, errorCode: ControlErrorCode.UNKNOWN } : {}),
      }),
    );
    serviceLogger.info({ streamId, success, error }, "Remote file stream completed");
  }

  private sendResponse(payload: Omit<ControlMessage<"remote_file_stream_response">, "type">): void {
    this.deps.relayConnection.sendRaw(
      serializeControl({
        type: "remote_file_stream_response",
        ...payload,
      }),
    );
  }
}
