import { FileVersionConflict, isUsefulImagePreview, type FileVersion } from "@dev-anywhere/shared";
import {
  downloadFileDirect,
  type DirectDownload,
  type DirectFileRoute,
} from "./direct-file-transfer";
import { isTransferAbort } from "./file-transfer-routes";

export interface ImageSource extends FileVersion {
  proxyId: string;
  path: string;
  mimeType: string;
  direct?: { route: DirectFileRoute; source: DirectDownload };
  relay(signal: AbortSignal): Promise<{ url: string; previewUrl?: string }>;
}

export type ImageFrame = { blob: Blob; original: boolean };

// The prefix exists only for this live, version-pinned read. A preview is
// never appended to it, including when a direct read switches to HTTP.
export class ImageSnapshotReader {
  private chunks: Uint8Array<ArrayBuffer>[] = [];
  private received = 0;

  constructor(private readonly source: ImageSource) {}

  private append(chunk: Uint8Array) {
    if (this.received + chunk.byteLength > this.source.size) throw new FileVersionConflict();
    this.chunks.push(Uint8Array.from(chunk));
    this.received += chunk.byteLength;
  }

  private finish(): ImageFrame {
    if (this.received !== this.source.size) throw new FileVersionConflict();
    const blob = new Blob(this.chunks, { type: this.source.mimeType });
    this.discard();
    return { blob, original: true };
  }

  discard() {
    this.chunks = [];
    this.received = 0;
  }

  async first(signal: AbortSignal, beforeRelay: () => void): Promise<ImageFrame> {
    const { direct } = this.source;
    if (direct?.route.ready) {
      try {
        const received = await downloadFileDirect(
          direct.route,
          direct.source,
          async () =>
            new WritableStream<Uint8Array>({
              write: (chunk) => {
                signal.throwIfAborted();
                this.append(chunk);
              },
            }).getWriter(),
          { signal },
        );
        signal.throwIfAborted();
        if (received) return this.finish();
      } catch (error) {
        signal.throwIfAborted();
        if (isTransferAbort(error) || error instanceof FileVersionConflict) throw error;
        // Bytes without a final receipt are not a completed original.
        if (this.received === this.source.size) this.discard();
      }
    }
    signal.throwIfAborted();
    beforeRelay();
    return this.read(signal, true);
  }

  async read(signal: AbortSignal, first = false): Promise<ImageFrame> {
    signal.throwIfAborted();
    const { url, previewUrl } = await this.source.relay(signal);
    signal.throwIfAborted();
    const { size } = this.source;
    if (this.received === size) this.discard();
    const offset = this.received;
    const art = first && !offset && previewUrl;
    const response = await fetch(art || url, {
      signal,
      cache: "no-store",
      priority: first ? "high" : "low",
      ...(offset && { headers: { Range: `bytes=${offset}-` } }),
    });
    const representation = response.headers.get("X-File-Representation");
    const webp = representation === "webp95";
    const length = response.headers.get("Content-Length");
    const validRange = offset
      ? response.status === 206 &&
        response.headers.get("Content-Range") === `bytes ${offset}-${size - 1}/${size}`
      : response.status === 200;
    if (
      !validRange ||
      !response.body ||
      (webp
        ? !art ||
          response.headers.get("Content-Type") !== "image/webp" ||
          !isUsefulImagePreview(size, Number(length))
        : ((art || representation !== null) && representation !== "original") ||
          (length !== null && Number(length) !== size - offset))
    ) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 409) throw new FileVersionConflict();
      throw new Error("图片响应与请求不匹配");
    }
    if (webp) {
      const blob = await response.blob().catch(() => {
        signal.throwIfAborted();
        throw new FileVersionConflict();
      });
      signal.throwIfAborted();
      if (!blob.size || blob.size !== Number(length)) throw new FileVersionConflict();
      return { blob, original: false };
    }
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) return this.finish();
        this.append(value);
      }
    } catch {
      signal.throwIfAborted();
      // Once HTTP headers have gone out, a final fstat conflict is signalled
      // by truncating the response. Re-resolve at most once in the window.
      throw new FileVersionConflict();
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
