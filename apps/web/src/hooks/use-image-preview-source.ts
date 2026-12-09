import { useEffect, useState } from "react";
import { downloadFileDirect } from "@/lib/direct-file-transfer";
import { cloudflarePreviewUrl, fetchCloudflareFile } from "@/lib/cloudflare-file-transfer";
import { transferFile, type RemotePreviewFile } from "@/lib/file-transfer-routes";
import { decodeHeicPreview, isHeicImagePath } from "@/lib/heic-preview";

const IMAGE_ERROR = "浏览器无法读取或解码这张图片，请确认路径和文件内容";

function useRemoteImageUrl(url: string, file?: RemotePreviewFile): string {
  const [resolved, setResolved] = useState<{ url: string; file: RemotePreviewFile; src: string }>();
  if (resolved && (resolved.url !== url || resolved.file !== file)) setResolved(undefined);

  useEffect(() => {
    if (!url || !file) return;
    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl: string | undefined;
    void transferFile<Blob | null>(file.routes, file.size, {
      signal,
      direct: async (route) => {
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        try {
          const received = await downloadFileDirect(
            route,
            url,
            async () =>
              new WritableStream<Uint8Array>({
                write(chunk) {
                  chunks.push(Uint8Array.from(chunk));
                },
              }).getWriter(),
            { signal },
          );
          if (received) return new Blob(chunks, { type: file.mimeType });
        } catch {
          signal.throwIfAborted();
        }
      },
      cloudflare: async (origin) => {
        const preview = await cloudflarePreviewUrl(url, signal, origin);
        if (!preview) return;
        try {
          const response = await fetchCloudflareFile(preview, signal);
          if (response.ok) return await response.blob();
          await response.body?.cancel();
        } catch {
          signal.throwIfAborted();
        }
      },
      relay: () => null,
    })
      .then((blob) => {
        if (signal.aborted) return;
        if (blob) objectUrl = URL.createObjectURL(blob);
        setResolved({ url, file, src: objectUrl ?? url });
      })
      .catch(() => {
        if (!signal.aborted) setResolved({ url, file, src: url });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, file]);

  if (!url || !file) return url;
  return resolved?.url === url && resolved.file === file ? resolved.src : "";
}

/** Keep native decoding where supported; convert only the preview, never the file. */
export function useImagePreviewSource(url: string, path: string, file?: RemotePreviewFile) {
  const source = useRemoteImageUrl(url, file);
  const [state, setState] = useState<{
    source: string;
    fallback?: boolean;
    url?: string;
    error?: string;
  }>({ source });
  // Reset before children commit so a reopened preview never renders a revoked URL.
  if (state.source !== source) setState({ source });
  const current = state.source === source ? state : { source };
  const fallback = !!source && !!current.fallback;

  useEffect(() => {
    if (!fallback) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void decodeHeicPreview(source, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ source, fallback: true, url: objectUrl });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          source,
          fallback: true,
          error: error instanceof Error ? error.message : IMAGE_ERROR,
        });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [source, fallback]);

  return {
    src: fallback ? (current.url ?? "") : source,
    loading: (!!url && !source) || (fallback && !current.url && !current.error),
    error: current.error ?? "",
    onError: () => {
      if (!source) return;
      setState((latest) => {
        if (latest.source !== source) return latest;
        if (isHeicImagePath(path) && !latest.fallback) return { source, fallback: true };
        return { ...latest, error: IMAGE_ERROR };
      });
    },
  };
}
