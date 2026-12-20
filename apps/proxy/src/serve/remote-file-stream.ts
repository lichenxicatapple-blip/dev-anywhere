import { constants, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import {
  ControlErrorCode,
  FileVersionConflict,
  DIRECT_FILE_CHUNK_BYTES,
  encodeFileStreamFrame,
  parseRemoteFileRange,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { ControlErrorCode as ControlErrorCodeType } from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import { encodeImagePreview } from "./image-preview-encoder.js";
import { classifyPathError } from "./path-errors.js";
import { guessMimeType, resolveRemoteFilePath } from "./remote-file-path.js";
import type { SessionManager } from "./session-manager.js";

const FILE_STREAM_WINDOW_CHUNKS = 4;

interface RemoteFileStreamManagerDeps {
  generation?: number;
  relayConnection: {
    sendRaw(data: string, written?: (ok: boolean) => void): void;
    sendBinary(data: Uint8Array, written?: (ok: boolean) => void): void;
  };
  sessionManager: SessionManager;
}

interface ActiveFileStream {
  abort: AbortController;
  chunkSeq: number;
  acknowledgedSeq: number;
  headersSent: boolean;
  headersWritten?: boolean;
  firstBlockWritten?: boolean;
  wake?: () => void;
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

    serviceLogger.info({ sessionId, requestId, size: stat.size }, "Remote file metadata resolved");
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
    serviceLogger.warn({ sessionId, requestId, errorCode: code }, "Remote file metadata failed");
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

    // Register before opening, queueing or encoding: cancellation may precede
    // the response headers, including when the file socket is being replaced.
    const active: ActiveFileStream = {
      abort: new AbortController(),
      chunkSeq: 0,
      acknowledgedSeq: -1,
      headersSent: false,
    };
    this.activeStreams.set(streamId, active);
    serviceLogger.debug(
      { streamId, generation: this.deps.generation },
      "Remote file stream accepted",
    );
    void this.stream(msg, session.cwd, active).then(
      () => {
        if (this.activeStreams.get(streamId) !== active) return;
        this.activeStreams.delete(streamId);
        this.deps.relayConnection.sendRaw(
          serializeControl({ type: "remote_file_stream_complete", streamId, success: true }),
        );
      },
      (err: unknown) => {
        if (this.activeStreams.get(streamId) !== active) return;
        this.activeStreams.delete(streamId);
        const failure = {
          streamId,
          success: false,
          error: err instanceof Error ? err.message : String(err),
          errorCode: errorCode(err),
        };
        if (active.headersSent) {
          this.deps.relayConnection.sendRaw(
            serializeControl({ type: "remote_file_stream_complete", ...failure }),
          );
        } else this.sendResponse({ ...failure, sessionId, path });
        serviceLogger.warn(
          { sessionId, streamId, errorCode: failure.errorCode },
          "Remote file stream failed",
        );
      },
    );
  }

  private async stream(
    msg: ControlMessage<"remote_file_stream_request">,
    cwd: string,
    active: ActiveFileStream,
  ): Promise<void> {
    const { streamId, sessionId, path, representation, version } = msg;
    const { signal } = active.abort;
    const art = representation === "webp95";
    if (
      representation &&
      (!version || msg.disposition !== "inline" || (art && (msg.head || msg.range !== undefined)))
    ) {
      throw new Error("图片快照请求无效");
    }
    const resolvedPath = resolveRemoteFilePath(path, cwd);
    if ((representation || (version && /\.html?$/i.test(path))) && resolvedPath !== path)
      throw new FileVersionConflict();
    const file = await open(resolvedPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      signal.throwIfAborted();
      const stat = await file.stat();
      signal.throwIfAborted();
      if (!stat.isFile()) {
        throw Object.assign(new Error("路径不是普通文件"), {
          errorCode: ControlErrorCode.INVALID_PATH,
        });
      }
      if (version && (version.size !== stat.size || version.mtimeMs !== stat.mtimeMs))
        throw new FileVersionConflict();
      const verify = async () => {
        const current = await file.stat();
        signal.throwIfAborted();
        if (
          current.size !== stat.size ||
          current.mtimeMs !== stat.mtimeMs ||
          current.ctimeMs !== stat.ctimeMs
        )
          throw new FileVersionConflict();
      };
      const range = parseRemoteFileRange(msg.head ? undefined : msg.range, stat.size);
      if (range === "invalid") {
        this.activeStreams.delete(streamId);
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
      const mimeType = guessMimeType(resolvedPath);
      const preview = art ? await encodeImagePreview(file, stat.size, mimeType, signal) : undefined;
      signal.throwIfAborted();
      if (art) await verify();
      const size = preview?.length ?? (range ? range.end - range.start + 1 : stat.size);
      const fileName = basename(resolvedPath) || "download";
      active.headersSent = true;
      this.sendResponse(
        {
          streamId,
          sessionId,
          success: true,
          path,
          size,
          actualRepresentation: representation && (preview ? "webp95" : "original"),
          mimeType: preview ? "image/webp" : mimeType,
          fileName: preview ? fileName + ".webp" : fileName,
          statusCode: range ? 206 : 200,
          ...(range && { contentRange: `bytes ${range.start}-${range.end}/${stat.size}` }),
        },
        (ok) => {
          active.headersWritten = ok;
          serviceLogger.debug(
            { streamId, generation: this.deps.generation, ok },
            "File headers locally written",
          );
        },
      );
      if (msg.head || size === 0) return;

      // Both representations share the same per-stream cumulative ACK window.
      // Explicit positions let a declined transcode start at byte zero on the same fd.
      for (let offset = 0; offset < size; ) {
        if (active.chunkSeq - active.acknowledgedSeq - 1 >= FILE_STREAM_WINDOW_CHUNKS)
          await this.waitForCredit(active);
        signal.throwIfAborted();
        const length = Math.min(DIRECT_FILE_CHUNK_BYTES, size - offset);
        let chunk: Buffer;
        if (preview) chunk = preview.subarray(offset, offset + length);
        else {
          const bytes = Buffer.allocUnsafe(length);
          const { bytesRead } = await file.read(bytes, 0, length, (range?.start ?? 0) + offset);
          signal.throwIfAborted();
          if (!bytesRead) throw new FileVersionConflict();
          chunk = bytes.subarray(0, bytesRead);
        }
        offset += chunk.length;
        // Content-Length commits the browser response before stream_complete
        // arrives. Withhold the final bytes if an in-place write raced the read.
        if (version && offset === size) await verify();
        signal.throwIfAborted();
        const sequence = active.chunkSeq++;
        this.deps.relayConnection.sendBinary(
          encodeFileStreamFrame(streamId, sequence, chunk),
          sequence === 0
            ? (ok) => {
                active.firstBlockWritten = ok;
              }
            : undefined,
        );
      }
    } finally {
      await file.close();
    }
    while (!signal.aborted && active.acknowledgedSeq < active.chunkSeq - 1)
      await this.waitForCredit(active);
  }

  private waitForCredit(active: ActiveFileStream): Promise<void> {
    return new Promise((resolve) => {
      active.wake = resolve;
    });
  }

  cancel(
    msg: ControlMessage<"remote_file_stream_cancel">,
    source: "relay" | "socket" = "relay",
  ): void {
    const active = this.activeStreams.get(msg.streamId);
    if (!active) return;
    this.activeStreams.delete(msg.streamId);
    active.abort.abort();
    active.wake?.();
    serviceLogger.info(
      {
        streamId: msg.streamId,
        generation: this.deps.generation,
        source,
        headersQueued: active.headersSent,
        headersWritten: active.headersWritten,
        firstBlockWritten: active.firstBlockWritten,
        chunksQueued: active.chunkSeq,
        acknowledgedSeq: active.acknowledgedSeq,
      },
      "Remote file stream canceled",
    );
  }

  acknowledge(msg: ControlMessage<"remote_file_stream_ack">): boolean {
    const active = this.activeStreams.get(msg.streamId);
    if (!active || msg.chunkSeq <= active.acknowledgedSeq || msg.chunkSeq >= active.chunkSeq)
      return false;
    active.acknowledgedSeq = msg.chunkSeq;
    active.wake?.();
    active.wake = undefined;
    return true;
  }

  cancelAll(): void {
    for (const streamId of this.activeStreams.keys()) {
      this.cancel({ type: "remote_file_stream_cancel", streamId }, "socket");
    }
  }

  private sendResponse(
    payload: Omit<ControlMessage<"remote_file_stream_response">, "type">,
    written?: (ok: boolean) => void,
  ): void {
    this.deps.relayConnection.sendRaw(
      serializeControl({
        type: "remote_file_stream_response",
        ...payload,
      }),
      written,
    );
  }
}
