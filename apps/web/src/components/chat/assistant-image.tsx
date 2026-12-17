import { useCallback, useEffect, useState, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import { useImagePreviewSource } from "@/hooks/use-image-preview-source";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { cn } from "@/lib/utils";
import { useMediaPreview, type PreviewUrl } from "./media-preview";

type ImageProps = {
  path: string;
  alt?: string;
  fallback?: ReactNode;
  onFailed?: (path: string) => void;
};

function ImageCard({ path, alt, fallback, onFailed }: ImageProps) {
  const { openMediaPreview, requestMediaPreviewUrl: request } = useMediaPreview();
  const [ticket, setTicket] = useState<{ request: typeof request; source?: PreviewUrl }>();
  const [painted, setPainted] = useState("");
  const current = ticket?.request === request ? ticket : undefined;
  const source = current?.source;
  const preview = useImagePreviewSource(source?.url ?? "", source?.path ?? path, source?.file);

  useEffect(() => {
    let active = true;
    void request(path).then(
      (source) => {
        if (active) setTicket({ request, source });
      },
      () => {
        if (active) setTicket({ request });
      },
    );
    return () => {
      active = false;
    };
  }, [path, request]);

  const failed = !!((current && !source?.file && !source?.url) || preview.error);
  useEffect(() => {
    if (failed) onFailed?.(path);
  }, [failed, onFailed, path]);
  if (failed) return fallback ?? null;
  const ready = !!preview.src && painted === preview.src;
  const thumbnail = !fallback;
  if (thumbnail && !preview.src) return null;
  return (
    <button
      type="button"
      data-slot={thumbnail ? "assistant-image-thumbnail" : "inline-image-preview-link"}
      aria-label={thumbnail ? `查看缩略图 ${path}` : `预览 ${path}`}
      hidden={thumbnail && !ready}
      title={path}
      className={cn(
        "not-prose cursor-zoom-in overflow-hidden rounded-lg border border-border/60 focus-visible:outline-2 focus-visible:outline-ring",
        thumbnail ? "my-1.5 h-20 w-24 shrink-0 bg-muted/40" : "my-2 block max-w-full",
        !ready && (thumbnail ? "hidden" : "flex h-40 w-64 items-center justify-center bg-muted/40"),
      )}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openMediaPreview(path);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      }}
    >
      {!ready && !thumbnail && (
        <LoaderCircle
          aria-label="正在加载图片"
          className="size-4 animate-spin text-muted-foreground"
        />
      )}
      {preview.src && (
        <img
          src={preview.src}
          alt={alt ?? ""}
          draggable={false}
          className={cn(
            thumbnail
              ? "size-full object-contain"
              : "block h-auto max-h-96 max-w-full object-contain",
            !ready && "hidden",
          )}
          onLoad={() => setPainted(preview.src)}
          onError={preview.onError}
        />
      )}
    </button>
  );
}

export function InlineAssistantImage(props: ImageProps) {
  const { ref, near } = useNearViewport();
  return (
    <span ref={ref} data-slot="assistant-inline-image" className="not-prose block max-w-full">
      {near ? (
        <ImageCard key={props.path} {...props} />
      ) : (
        <span className="my-2 block h-40 w-64 max-w-full rounded-lg bg-muted/40" />
      )}
    </span>
  );
}

export function AssistantImageStrip({ paths }: { paths: string[] }) {
  const { ref, near } = useNearViewport();
  const { requestMediaPreviewUrl: request } = useMediaPreview();
  const [failed, setFailed] = useState<{ request: typeof request; paths: Set<string> }>();
  const onFailed = useCallback(
    (path: string) => {
      setFailed((prev) => ({
        request,
        paths: new Set(prev?.request === request ? prev.paths : []).add(path),
      }));
    },
    [request],
  );
  // Even an empty trailing element changes the prose margins of the previous
  // paragraph, so remove the strip itself when every probe failed.
  if (failed?.request === request && paths.every((path) => failed.paths.has(path))) return null;
  return (
    <span ref={ref} className="not-prose block max-w-full">
      {near && (
        <span
          data-slot="assistant-image-strip"
          className="flex max-w-full gap-2 overflow-x-auto overscroll-x-contain empty:hidden"
        >
          {paths.map((path) => (
            <ImageCard key={path} path={path} onFailed={onFailed} />
          ))}
        </span>
      )}
    </span>
  );
}
