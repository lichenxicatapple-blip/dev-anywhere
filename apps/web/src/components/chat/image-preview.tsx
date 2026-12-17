import { useEffect, useRef, useState } from "react";
import {
  ClipboardCopy,
  Copy,
  Download,
  Image as ImageIcon,
  LoaderCircle,
  Minus,
  Plus,
} from "lucide-react";
import {
  TransformComponent,
  TransformWrapper,
  useControls,
  useTransformComponent,
  type ReactZoomPanPinchRef,
} from "react-zoom-pan-pinch";
import { Button } from "@/components/ui/button";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { useImagePreviewSource } from "@/hooks/use-image-preview-source";
import { useImageSnapshot } from "@/hooks/use-image-snapshot";
import { downloadFromUrl } from "@/lib/direct-download-destination";
import { copyOriginalImageToClipboard, copyLoadedImageToClipboard } from "@/lib/copy-image";
import { getDownloadFileName, triggerFileDownload } from "@/lib/file-download-trigger";
import { cn } from "@/lib/utils";
import { toast } from "@/components/toast";

import type { MediaPreviewState } from "./media-preview-windows";
import { applyImagePreviewTransform } from "./image-preview-transform";

const MAX_IMAGE_SCALE = 8;
const WHEEL_NOTCH_PIXELS = 120;
const WHEEL_LINE_PIXELS = 40;
const WHEEL_LOG_ZOOM_PER_NOTCH = Math.log(1.12);

type ImagePreviewSize = {
  width: number;
  height: number;
};

type ImagePreviewNaturalSize = ImagePreviewSize & {
  src: string;
};

export function ImagePreviewContent({
  onConflict,
  sessionId,
  state,
}: {
  onConflict?: () => void;
  sessionId: string;
  state: MediaPreviewState;
}) {
  const [loadedSrc, setLoadedSrc] = useState("");
  const [stageSize, setStageSize] = useState<ImagePreviewSize | null>(null);
  const [naturalSize, setNaturalSize] = useState<ImagePreviewNaturalSize | null>(null);
  const [copyingImage, setCopyingImage] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const transformRef = useRef<ReactZoomPanPinchRef | null>(null);
  const source = state.status === "ready" ? state : undefined;
  const snapshot = useImageSnapshot(source?.snapshot, onConflict);
  const preview = useImagePreviewSource(
    source?.snapshot ? (snapshot.first ?? "") : (source?.url ?? ""),
    state.path,
    source?.snapshot ? undefined : source?.file,
  );
  const src = preview.src;
  const imageLoaded = src !== "" && loadedSrc === src;
  const currentNaturalSize = naturalSize?.src === src ? naturalSize : null;
  const fitScale = getImagePreviewFitScale(stageSize, currentNaturalSize);
  const decodeErrorMessage = snapshot.error || preview.error;
  const showDecodeError = state.status === "ready" && decodeErrorMessage !== "";
  const showLoading =
    state.status === "loading" || (state.status === "ready" && !imageLoaded && !showDecodeError);
  const loadingLabel = state.status === "ready" ? "正在加载图片..." : "正在从开发机读取图片...";
  const metaText =
    snapshot.quick && imageLoaded && !showDecodeError
      ? "高清预览"
      : getImagePreviewMetaText(state, imageLoaded, showDecodeError);
  const compactStage = stageSize !== null && stageSize.height < 230;
  const narrowFooter = stageSize !== null && stageSize.width < 460;
  const imageContentStyle = currentNaturalSize
    ? { width: currentNaturalSize.width, height: currentNaturalSize.height }
    : undefined;

  useEffect(() => {
    setLoadedSrc((current) => (current === src ? current : ""));
  }, [src]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const measure = () => {
      const rect = stage.getBoundingClientRect();
      setStageSize((current) => {
        const next = {
          width: stage.clientWidth || rect.width,
          height: stage.clientHeight || rect.height,
        };
        if (
          current &&
          Math.abs(current.width - next.width) < 0.5 &&
          Math.abs(current.height - next.height) < 0.5
        ) {
          return current;
        }
        return next;
      });
    };

    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }

    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(stage);
    return () => resizeObserver.disconnect();
  }, [state.status]);

  // Fit only on first display and actual geometry changes. Run in useEffect so
  // child TransformComponent.init, TransformWrapper.update (minScale), and
  // ImagePreviewZoomControls's onChange subscription are all active first.
  const layout = useRef<(ImagePreviewSize & { src: string; fit: number }) | null>(null);
  useEffect(() => {
    const transform = transformRef.current;
    if (
      !imageLoaded ||
      !transform ||
      !transform.instance.wrapperComponent ||
      !transform.instance.contentComponent ||
      !stageSize ||
      !stageSize.width ||
      !stageSize.height
    ) {
      layout.current = null;
      return;
    }
    const previous = layout.current;
    layout.current = { ...stageSize, src, fit: fitScale };
    const { scale, positionX, positionY } = transform.state;
    if (!previous || previous.src !== src || scale <= previous.fit + 0.0001) {
      transform.centerView(fitScale, 0);
      return;
    }
    const nextScale = Math.max(fitScale, scale);
    applyImagePreviewTransform(
      transform,
      stageSize.width / 2 - ((previous.width / 2 - positionX) * nextScale) / scale,
      stageSize.height / 2 - ((previous.height / 2 - positionY) * nextScale) / scale,
      nextScale,
    );
  }, [src, imageLoaded, stageSize, fitScale]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!imageLoaded || !stage) return;

    const handleWheel = (event: WheelEvent) => {
      const { deltaMode, deltaY } = event;
      // Ctrl+wheel is also used for trackpad pinch. The library handles that gesture.
      if (event.ctrlKey || event.defaultPrevented || deltaY === 0) return;
      const transform = transformRef.current;
      const wrapper = transform?.instance.wrapperComponent;
      if (!transform || !wrapper?.contains(event.target as Node) || transform.instance.isPanning) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      const pixelsPerUnit =
        deltaMode === WheelEvent.DOM_DELTA_LINE
          ? WHEEL_LINE_PIXELS
          : deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? wrapper.clientHeight
            : 1;
      const notches = Math.max(-1, Math.min(1, (deltaY * pixelsPerUnit) / WHEEL_NOTCH_PIXELS));
      const { scale, positionX, positionY } = transform.state;
      const nextScale = Math.min(
        MAX_IMAGE_SCALE,
        Math.max(fitScale, scale * Math.exp(-notches * WHEEL_LOG_ZOOM_PER_NOTCH)),
      );
      if (nextScale === scale) return;

      const rect = wrapper.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const ratio = nextScale / scale;
      applyImagePreviewTransform(
        transform,
        x - (x - positionX) * ratio,
        y - (y - positionY) * ratio,
        nextScale,
      );
    };

    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [fitScale, imageLoaded]);

  async function copyPath(): Promise<void> {
    try {
      await navigator.clipboard.writeText(state.path);
      toast.success("图片路径已复制");
    } catch {
      window.prompt("Copy image path", state.path);
    }
  }

  async function copyImage(): Promise<void> {
    const image = imageRef.current;
    if (!imageLoaded || !image || copyingImage) return;

    setCopyingImage(true);
    const toastId = toast.loading("正在复制图片...");
    const lease = snapshot.subscription.current;
    const result = lease
      ? await copyOriginalImageToClipboard(
          lease.original,
          lease.signal,
          snapshot.quick ? undefined : image,
        )
      : await copyLoadedImageToClipboard(image);
    setCopyingImage(false);
    if (lease?.signal.aborted) {
      toast.dismiss(toastId);
      return;
    }

    if (result === "copied") {
      toast.success("图片已复制到剪贴板", { id: toastId });
      return;
    }
    if (result === "insecure") {
      toast.error("复制图片需要 HTTPS 安全连接", { id: toastId });
      return;
    }
    if (result === "unsupported") {
      toast.error("当前浏览器不支持复制图片", { id: toastId });
      return;
    }
    if (result === "not-ready") {
      toast.error("图片仍在加载，请稍后重试", { id: toastId });
      return;
    }
    toast.error("复制图片失败，请稍后重试", { id: toastId });
  }

  async function downloadImage(): Promise<void> {
    const relay = relayClientRef;
    const lease = snapshot.subscription.current;
    if ((!relay && !lease) || !state.path) return;
    const name = getDownloadFileName(state.path);
    const toastId = toast.loading(`正在下载 ${name}`);
    if (lease) {
      try {
        const url = URL.createObjectURL(await lease.download());
        try {
          downloadFromUrl(url, name);
        } finally {
          // The browser needs to consume the click before we can release it.
          window.setTimeout(() => URL.revokeObjectURL(url), 0);
        }
        toast.success(`已开始下载 ${state.path}`, { id: toastId });
      } catch {
        toast.error("图片下载失败", { id: toastId });
      }
      return;
    }
    if (!relay) return;
    const result = await triggerFileDownload({ relay, sessionId, path: state.path, toastId });
    if (result.ok) toast.success(`已开始下载 ${state.path}`, { id: toastId });
    else if ("cancelled" in result) toast.dismiss(toastId);
    else toast.error(result.error, { id: toastId });
  }

  return (
    <>
      <div
        className="dev-image-preview-stage relative flex min-h-0 w-full min-w-0 max-w-full items-center justify-center overflow-hidden rounded-md border border-border/35"
        data-slot="image-preview-stage"
        aria-busy={showLoading}
        ref={stageRef}
      >
        {showLoading && (
          <ImagePreviewLoading
            compact={compactStage}
            dimmed={state.status === "ready"}
            label={loadingLabel}
          />
        )}
        {state.status === "error" && <ImagePreviewError error={state.error ?? "图片预览失败"} />}
        {showDecodeError && <ImagePreviewError error={decodeErrorMessage} />}
        {state.status === "ready" && src && !showDecodeError && (
          // wheel / pinch / drag 一起承担缩放 + 平移; doubleClick reset 回 fit。
          // 初始 scale 按图片自然尺寸和 stage 尺寸计算，避免移动端宽图以 1:1
          // 内容尺寸进入 transform 后被裁切且无法横向移动。
          <TransformWrapper
            ref={transformRef}
            initialScale={fitScale}
            minScale={fitScale}
            maxScale={MAX_IMAGE_SCALE}
            centerOnInit
            centerZoomedOut
            limitToBounds
            wheel={{ wheelDisabled: true, step: 0.15 }}
            pinch={{ step: 5 }}
            doubleClick={{ mode: "reset" }}
          >
            <TransformComponent
              wrapperClass="!h-full !w-full cursor-grab active:cursor-grabbing"
              contentClass="flex items-center justify-center"
              contentStyle={imageContentStyle}
            >
              {!snapshot.promoted && (
                <img
                  key="first"
                  ref={imageRef}
                  src={src}
                  alt={state.path}
                  className="relative z-10 block h-auto max-h-none max-w-none translate-y-1 object-contain opacity-0 transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] data-[loaded=true]:translate-y-0 data-[loaded=true]:opacity-100 motion-reduce:transition-none"
                  data-slot="image-preview-img"
                  data-loaded={imageLoaded ? "true" : "false"}
                  draggable={false}
                  onContextMenu={snapshot.quick ? (event) => event.preventDefault() : undefined}
                  onCopy={
                    snapshot.quick
                      ? (event) => {
                          event.preventDefault();
                          void copyImage();
                        }
                      : undefined
                  }
                  onLoad={(event) => {
                    setNaturalSize({
                      src,
                      width: event.currentTarget.naturalWidth,
                      height: event.currentTarget.naturalHeight,
                    });
                    event.currentTarget.dataset.loaded = "true";
                    setLoadedSrc(src);
                    snapshot.subscription.current?.displayed();
                  }}
                  onError={snapshot.quick ? snapshot.failedPreview : preview.onError}
                />
              )}
              {snapshot.candidate && currentNaturalSize && (
                <img
                  key="original"
                  ref={snapshot.promoted ? imageRef : undefined}
                  src={snapshot.candidate}
                  className={
                    snapshot.promoted
                      ? "relative z-10 block h-auto max-h-none max-w-none object-contain"
                      : "invisible absolute pointer-events-none"
                  }
                  draggable={false}
                  aria-hidden={snapshot.promoted ? undefined : true}
                  alt={snapshot.promoted ? state.path : ""}
                  data-slot={snapshot.promoted ? "image-preview-img" : undefined}
                  data-loaded={snapshot.promoted ? "true" : undefined}
                  onLoad={(event) =>
                    void snapshot.confirm(
                      event.currentTarget,
                      currentNaturalSize.width,
                      currentNaturalSize.height,
                    )
                  }
                  onError={snapshot.failedCandidate}
                />
              )}
            </TransformComponent>
            {imageLoaded && <ImagePreviewZoomControls minScale={fitScale} />}
          </TransformWrapper>
        )}
      </div>

      <div
        className="flex min-w-0 max-w-full items-center justify-between gap-2 overflow-hidden"
        data-slot="image-preview-footer"
      >
        <span
          className={cn(
            "min-w-0 truncate text-xs text-muted-foreground max-sm:sr-only",
            narrowFooter && "sr-only",
          )}
          data-slot="image-preview-meta"
        >
          {metaText}
        </span>
        <div
          className={cn(
            "grid w-full shrink-0 grid-cols-3 gap-2",
            narrowFooter ? "gap-1.5" : "sm:w-80",
          )}
        >
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            onClick={() => void downloadImage()}
            disabled={!source?.url && !source?.file && !source?.snapshot}
            data-slot="image-preview-download"
          >
            <Download aria-hidden="true" />
            下载
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            onClick={() => void copyImage()}
            disabled={!imageLoaded || showDecodeError || copyingImage}
            data-slot="image-preview-copy-image"
          >
            {copyingImage ? (
              <LoaderCircle aria-hidden="true" className="animate-spin" />
            ) : (
              <ClipboardCopy aria-hidden="true" />
            )}
            {copyingImage ? "复制中" : "复制图片"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            onClick={copyPath}
            disabled={!state.path}
            data-slot="image-preview-copy-path"
          >
            <Copy aria-hidden="true" />
            复制路径
          </Button>
        </div>
      </div>
    </>
  );
}

function ImagePreviewZoomControls({ minScale }: { minScale: number }) {
  const transform = useControls();
  const scale = useTransformComponent(({ state }) => state.scale);
  const zoom = (direction: "in" | "out") => {
    const wrapper = transform.instance.wrapperComponent;
    if (!wrapper) return;
    const { scale: currentScale, positionX, positionY } = transform.state;
    const nextScale = Math.min(
      MAX_IMAGE_SCALE,
      Math.max(minScale, currentScale * Math.exp(direction === "in" ? 0.35 : -0.35)),
    );
    const centerX = wrapper.offsetWidth / 2;
    const centerY = wrapper.offsetHeight / 2;
    const duration = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 160;
    applyImagePreviewTransform(
      transform,
      centerX - ((centerX - positionX) * nextScale) / currentScale,
      centerY - ((centerY - positionY) * nextScale) / currentScale,
      nextScale,
      duration,
    );
  };

  return (
    <div
      className="absolute right-3 bottom-3 z-20 flex items-center gap-0.5 rounded-full border border-border/40 bg-background/75 p-0.5 shadow-sm backdrop-blur-md"
      data-slot="image-preview-zoom-controls"
      role="group"
      aria-label="图片缩放"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 rounded-full"
        aria-label="缩小图片"
        title="缩小图片"
        disabled={scale <= minScale + 0.0001}
        onClick={() => zoom("out")}
      >
        <Minus className="size-4" aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 rounded-full"
        aria-label="放大图片"
        title="放大图片"
        disabled={scale >= MAX_IMAGE_SCALE}
        onClick={() => zoom("in")}
      >
        <Plus className="size-4" aria-hidden="true" />
      </Button>
    </div>
  );
}

function ImagePreviewLoading({
  compact = false,
  dimmed = false,
  label,
}: {
  compact?: boolean;
  dimmed?: boolean;
  label: string;
}) {
  return (
    <div
      className={cn(
        "absolute inset-0 z-0 flex h-full w-full flex-col items-center justify-center transition-opacity duration-200 motion-reduce:transition-none",
        compact ? "gap-2.5 p-3" : "gap-3.5 p-5",
        dimmed && "opacity-55",
      )}
      data-slot="image-preview-loading"
      role="status"
      aria-live="polite"
    >
      {compact ? (
        <div className="dev-image-preview-loading-card dev-image-preview-shimmer flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/55 shadow-inner">
          <ImageIcon aria-hidden="true" className="relative z-10 size-4 text-muted-foreground/75" />
        </div>
      ) : (
        <div className="dev-image-preview-loading-card dev-image-preview-shimmer flex min-h-20 max-h-48 w-full max-w-md flex-1 items-center justify-center rounded-md border border-border/55 shadow-inner">
          <ImageIcon aria-hidden="true" className="relative z-10 size-8 text-muted-foreground/70" />
        </div>
      )}
      <div className="flex w-full max-w-xs shrink-0 flex-col items-center gap-1.5">
        <div
          className={cn("rounded-full bg-muted-foreground/20", compact ? "h-1.5 w-32" : "h-2 w-44")}
        >
          <div className="dev-image-preview-shimmer h-full w-full rounded-full bg-primary/20" />
        </div>
        <span className="max-w-full truncate text-xs text-muted-foreground">{label}</span>
      </div>
    </div>
  );
}

function ImagePreviewError({ error }: { error: string }) {
  return (
    <div className="max-w-sm px-5 text-center" data-slot="image-preview-error" role="alert">
      <p className="text-sm font-medium">无法预览这张图片</p>
      <p className="mt-2 text-xs text-muted-foreground">{error}</p>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function getImagePreviewMetaText(
  state: MediaPreviewState,
  imageLoaded: boolean,
  showDecodeError: boolean,
): string {
  if (state.status === "loading") return "正在从开发机读取图片...";
  if (state.status !== "ready" || showDecodeError) return " ";
  if (!imageLoaded) return "正在加载图片...";
  if (state.size !== undefined) return `${formatBytes(state.size)} · 图片已加载`;
  return "图片已加载";
}

function getImagePreviewFitScale(
  stageSize: ImagePreviewSize | null,
  naturalSize: ImagePreviewSize | null,
): number {
  if (
    !stageSize ||
    !naturalSize ||
    stageSize.width <= 0 ||
    stageSize.height <= 0 ||
    naturalSize.width <= 0 ||
    naturalSize.height <= 0
  ) {
    return 1;
  }
  const scale = Math.min(
    1,
    stageSize.width / naturalSize.width,
    stageSize.height / naturalSize.height,
  );
  return Math.max(0.01, Number(scale.toFixed(4)));
}
