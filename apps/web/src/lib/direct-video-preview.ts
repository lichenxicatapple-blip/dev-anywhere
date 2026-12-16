import { createClientUuid } from "./client-operation-id";
import { parseRemoteFileRange } from "@dev-anywhere/shared";
import { readRelayRange } from "./relay-file-download";
import { downloadFileDirect } from "./direct-file-transfer";
import { transferFile, type RemotePreviewFile } from "./file-transfer-routes";

type VideoRangeRequest = { id: string; method: "GET" | "HEAD"; range?: string };

async function supportsVideoPreview(worker: ServiceWorker, signal: AbortSignal) {
  const { port1, port2 } = new MessageChannel();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(500)]);
  try {
    return await new Promise<boolean>((resolve) => {
      deadline.throwIfAborted();
      deadline.addEventListener("abort", () => resolve(false), { once: true });
      port1.onmessage = ({ data }) => resolve(data === "ready");
      const stream = new ReadableStream();
      worker.postMessage({ type: "direct-video-support", stream }, [port2, stream]);
    });
  } catch {
    return false;
  } finally {
    port1.close();
    port2.close();
  }
}

/** Give the media element a same-origin HTTP source with normal HEAD and Range semantics. */
export async function openDirectVideoPreview(
  file: RemotePreviewFile,
  lifetime: AbortSignal,
): Promise<string | undefined> {
  const worker = navigator.serviceWorker?.controller;
  const size = file.direct.version.size;
  const mimeType = file.mimeType;
  if (!worker || !(mimeType?.startsWith("video/") || mimeType?.startsWith("audio/"))) return;
  if (!(await supportsVideoPreview(worker, lifetime))) return;
  lifetime.throwIfAborted();
  const id = createClientUuid();
  navigator.serviceWorker.addEventListener(
    "message",
    (event) => {
      const request = event.data as VideoRangeRequest & { type: string };
      const port = event.ports[0];
      if (
        event.source !== worker ||
        request?.type !== "direct-video-range" ||
        request.id !== id ||
        !port
      )
        return;
      const range = parseRemoteFileRange(
        request.method === "HEAD" ? undefined : request.range,
        size,
      );
      if (range === "invalid") {
        port.postMessage({ status: 416, headers: { "Content-Range": `bytes */${size}` } });
        port.close();
        return;
      }
      const start = range?.start ?? 0;
      const end = range?.end ?? size - 1;
      const headers = {
        "Content-Type": mimeType,
        "Content-Length": String(end - start + 1),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
      };
      const status = range ? 206 : 200;
      if (request.method === "HEAD" || size === 0) {
        port.postMessage({ status, headers });
        port.close();
        return;
      }
      const stream = new TransformStream<Uint8Array, Uint8Array>();
      port.postMessage({ status, headers, body: stream.readable }, [stream.readable]);
      port.close();
      const writer = stream.writable.getWriter();
      const controller = new AbortController();
      const signal = AbortSignal.any([lifetime, controller.signal]);
      void writer.closed.catch(() => controller.abort());
      const cancel = () => {
        void writer.abort(signal.reason).catch(() => {});
      };
      signal.addEventListener("abort", cancel, { once: true });
      let offset = start;
      const write = async (chunk: Uint8Array) => {
        if (offset + chunk.byteLength > end + 1) throw new Error("媒体片段超过预期长度");
        await writer.write(chunk);
        offset += chunk.byteLength;
      };
      // Resume at the next byte the player needs, including after a partial direct read.
      void transferFile(file.routes, {
        signal,
        direct: async (route) => {
          const received = await downloadFileDirect(
            route,
            file.direct,
            async (receivedSize) => {
              if (receivedSize !== end - start + 1) throw new Error("媒体片段大小不一致");
              return new WritableStream<Uint8Array>({ write }).getWriter();
            },
            { signal, range: { start, end, size } },
          );
          if (received) return true;
        },
        relay: async () => {
          await readRelayRange(file.relayUrl, { start: offset, end, size }, write, signal);
          return true;
        },
      })
        .then(
          () => writer.close(),
          (error: unknown) => writer.abort(error),
        )
        .catch(() => {})
        .finally(() => signal.removeEventListener("abort", cancel));
    },
    { signal: lifetime },
  );
  return `/api/direct-video/${id}`;
}
