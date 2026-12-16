import { useEffect, useState } from "react";
import { downloadFileDirect } from "@/lib/direct-file-transfer";
import { transferFile, type RemotePreviewFile } from "@/lib/file-transfer-routes";
import { decodeHeicPreview, isHeicImagePath } from "@/lib/heic-preview";

const IMAGE_ERROR = "浏览器无法读取或解码这张图片，请确认路径和文件内容";

function useRemoteImageUrl(url: string, file?: RemotePreviewFile) {
  const [resolved, setResolved] = useState<{
    file: RemotePreviewFile;
    src: string;
    error?: string;
  }>();
  if (resolved && resolved.file !== file) setResolved(undefined);

  useEffect(() => {
    if (!file) return;
    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl: string | undefined;
    void transferFile<Blob | string>(file.routes, {
      signal,
      direct: async (route) => {
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        const received = await downloadFileDirect(
          route,
          file.direct,
          async () =>
            new WritableStream<Uint8Array>({
              write(chunk) {
                chunks.push(Uint8Array.from(chunk));
              },
            }).getWriter(),
          { signal },
        );
        if (received) return new Blob(chunks, { type: file.mimeType });
      },
      relay: file.relayUrl,
    })
      .then((source) => {
        if (signal.aborted) return;
        if (typeof source === "string") setResolved({ file, src: source });
        else {
          objectUrl = URL.createObjectURL(source);
          setResolved({ file, src: objectUrl });
        }
      })
      .catch(() => {
        if (!signal.aborted) setResolved({ file, src: "", error: IMAGE_ERROR });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file]);

  if (!file) return { src: url, error: undefined };
  return resolved?.file === file ? resolved : { src: "", error: undefined };
}

/** Keep native decoding where supported; convert only the preview, never the file. */
export function useImagePreviewSource(url: string, path: string, file?: RemotePreviewFile) {
  const { src: source, error } = useRemoteImageUrl(url, file);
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
    loading: (!!(url || file) && !source && !error) || (fallback && !current.url && !current.error),
    error: current.error ?? error ?? "",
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
