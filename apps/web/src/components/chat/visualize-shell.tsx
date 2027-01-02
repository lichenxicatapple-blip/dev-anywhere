import type { ReactNode, Ref } from "react";
import { LoaderCircle } from "lucide-react";

export const DEFAULT_VISUALIZE_HEIGHT = 180;

export function visualizeHeightKey(
  sessionId: string,
  path: string,
  instance: string,
  mode: string,
): string {
  return JSON.stringify([sessionId, path, instance, mode]);
}

export function VisualizeCardShell({
  shellRef,
  contentRef,
  mode,
  title,
  actions,
  children,
}: {
  shellRef?: Ref<HTMLSpanElement>;
  contentRef?: Ref<HTMLSpanElement>;
  mode: string;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <span
      ref={shellRef}
      data-slot="visualize-widget"
      data-mode={mode}
      className="not-prose my-2 grid min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-0.5 overflow-hidden rounded-xl border border-border/70 bg-card text-sm font-normal"
    >
      <span
        className="min-h-9 min-w-0 truncate px-3 py-2.5 text-xs font-medium text-muted-foreground max-sm:min-h-11 max-sm:flex max-sm:items-center"
        title={title}
      >
        <span className="truncate">{title}</span>
      </span>
      {actions}
      <span ref={contentRef} className="relative col-span-full block min-w-0 px-3 pb-3">
        {children}
      </span>
    </span>
  );
}

export function VisualizeSkeleton({
  height,
  label,
  overlay = false,
}: {
  height: number;
  label?: string;
  overlay?: boolean;
}) {
  return (
    <span
      data-slot="visualize-skeleton"
      aria-hidden={label ? undefined : true}
      className={
        overlay
          ? "pointer-events-none absolute inset-0 flex items-center justify-center rounded-lg bg-muted/45"
          : "flex w-full items-center justify-center rounded-lg bg-muted/45"
      }
      style={overlay ? undefined : { height }}
    >
      <LoaderCircle aria-label={label} className="size-4 animate-spin text-muted-foreground/70" />
    </span>
  );
}
