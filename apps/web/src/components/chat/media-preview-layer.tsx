import {
  memo,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { Pin, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { ImagePreviewContent } from "./image-preview";
import { PlaybackPreviewContent } from "./video-preview";
import { useMediaPreviewGeometry } from "./use-media-preview-geometry";
import type { MediaPreviewWindows, PreviewWindow } from "./media-preview-windows";

const labels = { image: "图片预览", video: "视频预览", audio: "音频预览" };
const desktop = () => window.innerWidth >= 640;

export function MediaPreviewLayer({ windows }: { windows: MediaPreviewWindows }) {
  const views = useSyncExternalStore(windows.subscribe, windows.snapshot);
  const [wide, setWide] = useState(desktop);
  useLayoutEffect(() => {
    const onResize = () => {
      const next = desktop();
      if (!next) windows.compact();
      setWide(next);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [windows]);

  const temporary = views.find((view) => !view.pinned);
  const modal = temporary && views.length === 1 && !temporary.deferred ? temporary : null;
  // Beside an already pinned preview the new window has no scrim. Let
  // outside presses through to chat, the sidebar and xterm unchanged.
  useLayoutEffect(() => {
    if (!temporary || modal) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest("[data-preview-window]"))
        windows.close(temporary.id);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [windows, temporary, modal]);

  if (!views.length) return null;
  return createPortal(
    <div className="pointer-events-none fixed inset-0 isolate z-40" data-slot="media-preview-layer">
      {modal && (
        <div
          data-slot="dialog-overlay"
          className="pointer-events-auto absolute inset-0 bg-black/50 touch-none"
          onClick={() => windows.close(modal.id)}
        />
      )}
      {views.map(
        (view) =>
          !view.deferred && (
            <PreviewFrame
              key={view.id}
              view={view}
              windows={windows}
              modal={modal === view}
              wide={wide}
            />
          ),
      )}
    </div>,
    document.body,
  );
}

const handles = {
  e: "right-0 inset-y-3 w-1.5 cursor-e-resize",
  w: "left-0 inset-y-3 w-1.5 cursor-w-resize",
  n: "top-0 inset-x-3 h-1.5 cursor-n-resize",
  s: "bottom-0 inset-x-3 h-1.5 cursor-s-resize",
  ne: "top-0 right-0 size-3 cursor-ne-resize",
  nw: "top-0 left-0 size-3 cursor-nw-resize",
  se: "bottom-0 right-0 size-3 cursor-se-resize",
  sw: "bottom-0 left-0 size-3 cursor-sw-resize",
};

const actionClass =
  "group absolute top-1 z-30 flex size-11 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";
const iconClass =
  "flex size-7 items-center justify-center rounded-full bg-background/85 text-muted-foreground shadow-sm ring-1 ring-border/40 group-hover:bg-accent group-hover:text-foreground";

const PreviewFrame = memo(function PreviewFrame({
  view,
  windows,
  wide,
  modal,
}: {
  view: PreviewWindow;
  windows: MediaPreviewWindows;
  wide: boolean;
  modal: boolean;
}) {
  const { id, pinned, kind, state, sessionId } = view;
  const titleId = useId();
  const pathId = useId();
  const panel = useRef<HTMLDivElement>(null);
  useMediaPreviewGeometry(panel, view, wide);

  useLayoutEffect(() => {
    const element = panel.current!;
    const previous = document.activeElement;
    return () => {
      if (!(previous instanceof HTMLElement) || !element.contains(document.activeElement)) return;
      queueMicrotask(() => {
        if (document.activeElement === document.body && previous.isConnected)
          previous.focus({ preventScroll: true });
      });
    };
  }, []);
  useLayoutEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, [view.focus]);
  useLayoutEffect(() => {
    if (!modal) return;
    const element = panel.current!;
    const keepFocus = () => {
      if (!element.contains(document.activeElement)) element.focus({ preventScroll: true });
    };
    keepFocus();
    document.addEventListener("focusin", keepFocus);
    return () => document.removeEventListener("focusin", keepFocus);
  }, [modal]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    const element = event.currentTarget;
    if (
      event.key === "Escape" &&
      !document.fullscreenElement &&
      element.contains(document.activeElement)
    ) {
      event.stopPropagation();
      event.preventDefault();
      windows.close(id);
    } else if (event.key === "Tab" && modal) {
      const controls = element.querySelectorAll<HTMLElement>(
        "button:not(:disabled),video[controls],audio[controls]",
      );
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (
        event.shiftKey &&
        (document.activeElement === first || document.activeElement === element)
      ) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  };

  const label = labels[kind];
  return (
    <div
      ref={panel}
      data-slot={`${kind}-preview-dialog`}
      data-preview-window={id}
      data-state="open"
      data-pinned={pinned}
      role="dialog"
      aria-modal={modal || undefined}
      aria-labelledby={titleId}
      aria-describedby={pathId}
      tabIndex={-1}
      style={{ zIndex: view.z }}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.style.animation = "none";
      }}
      className={cn(
        "dev-preview-fade-in pointer-events-auto absolute grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3 overflow-hidden bg-background text-foreground outline-none",
        wide
          ? "dev-floating-preview-window rounded-lg border border-border/35 p-4 shadow-xl"
          : "inset-0 h-dvh w-full p-3 pb-[max(1.5rem,env(safe-area-inset-bottom))]",
        kind === "audio" && wide
          ? "grid-rows-[auto_auto_auto] gap-4"
          : "dev-image-preview-dialog grid-rows-[auto_minmax(0,1fr)_auto]",
      )}
      onPointerDownCapture={(event) => {
        windows.raise(id);
        if (event.target instanceof Element && !event.target.closest("button,audio,video"))
          event.currentTarget.focus({ preventScroll: true });
      }}
      onFocusCapture={() => windows.raise(id)}
      onKeyDown={onKeyDown}
    >
      <header
        data-slot="media-preview-header"
        data-preview-drag={wide ? "move" : undefined}
        className={cn(
          "flex min-w-0 flex-col gap-1 text-left",
          wide ? "touch-none cursor-move select-none pr-20" : "pr-10",
        )}
      >
        <h2 id={titleId} data-slot="dialog-title" className="text-base font-semibold leading-none">
          {label}
        </h2>
        <p
          id={pathId}
          data-slot="dialog-description"
          title={state.path}
          className="block min-w-0 truncate font-mono text-xs leading-5 text-muted-foreground"
        >
          {state.path}
        </p>
      </header>
      {wide && (
        <button
          type="button"
          data-slot="media-preview-pin"
          className={cn(actionClass, "right-12")}
          aria-label={pinned ? "取消固定预览窗口" : "固定预览窗口"}
          aria-pressed={pinned}
          onClick={() => windows.setPinned(id, !pinned)}
        >
          <span
            className={cn(
              iconClass,
              pinned &&
                "bg-primary/18 text-primary ring-primary/50 group-hover:bg-primary/25 group-hover:text-primary",
            )}
          >
            <Pin
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                pinned ? "fill-current" : "rotate-45 opacity-75",
              )}
              aria-hidden="true"
            />
          </span>
        </button>
      )}
      <button
        type="button"
        data-slot="dialog-close"
        className={cn(actionClass, "right-1")}
        aria-label={`关闭${label}`}
        onClick={() => windows.close(id)}
      >
        <span data-slot={`${kind}-preview-close-visual`} className={iconClass}>
          <XIcon className="size-3.5" aria-hidden="true" />
        </span>
      </button>
      {kind === "image" ? (
        <ImagePreviewContent
          sessionId={sessionId}
          state={state}
          onConflict={view.retried ? undefined : () => windows.retry(id, true)}
        />
      ) : (
        <PlaybackPreviewContent
          kind={kind}
          state={state}
          sessionId={sessionId}
          onRetry={() => windows.retry(id)}
        />
      )}
      {wide &&
        Object.entries(handles).map(
          ([edge, position]) =>
            (kind !== "audio" || edge === "e" || edge === "w") && (
              <div
                key={edge}
                data-slot="media-preview-resize"
                data-preview-drag={edge}
                aria-hidden="true"
                className={cn("absolute z-40 touch-none select-none", position)}
              />
            ),
        )}
    </div>
  );
});
