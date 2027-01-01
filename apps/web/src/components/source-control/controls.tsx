import { useRef, type ComponentProps, type PointerEvent, type ReactNode } from "react";
import type { SourceControlFileEntry, SourceControlFileStatus } from "@dev-anywhere/shared";
import { fileStatus } from "@/lib/source-control-diff";
import { cn } from "@/lib/utils";

export function IconButton({
  label,
  className,
  ...props
}: ComponentProps<"button"> & { label: string }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={cn("sc-button sc-icon", className)}
      {...props}
    />
  );
}

export function StatusBadge({ status }: { status: SourceControlFileStatus }) {
  const [letter, tone, label] = fileStatus[status];
  return (
    <span
      aria-label={label}
      title={label}
      data-tone={tone}
      className="inline-block w-4 shrink-0 select-none text-center font-mono text-xs font-bold"
    >
      {letter}
    </span>
  );
}

export function Stats({ file }: { file: Pick<SourceControlFileEntry, "additions" | "deletions"> }) {
  if (file.additions === undefined && file.deletions === undefined) return null;
  return (
    <span className="inline-flex shrink-0 gap-1.5 font-mono text-xs tabular-nums">
      {file.additions !== undefined && <span data-tone="added">+{file.additions}</span>}
      {file.deletions !== undefined && <span data-tone="deleted">-{file.deletions}</span>}
    </span>
  );
}

export function Notice({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return (
    <div
      role={retry ? "alert" : "status"}
      className="sc-notice flex flex-wrap items-center justify-center gap-2 px-4 py-5 text-center text-sm wrap-anywhere"
    >
      {children}
      {retry && (
        <button
          type="button"
          className="sc-button px-3 font-medium text-foreground underline underline-offset-4"
          onClick={retry}
        >
          重试
        </button>
      )}
    </div>
  );
}

interface ResizeProps {
  label: string;
  edge: "left" | "right";
  value: number;
  min: number;
  max: number;
  onChange: (size: number) => void;
  reset: () => void;
}

export function ResizeHandle({ label, edge, value, min, max, onChange, reset }: ResizeProps) {
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const sign = edge === "left" ? -1 : 1;
  const resize = (size: number) => onChange(Math.round(Math.min(max, Math.max(min, size))));
  function move(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start || event.pointerId !== start.id) return;
    resize(start.width + sign * (event.clientX - start.x));
  }
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      className="sc-resize"
      data-edge={edge}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, width: value };
      }}
      onPointerMove={move}
      onPointerUp={(event) => {
        if (drag.current?.id !== event.pointerId) return;
        move(event);
        drag.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onDoubleClick={reset}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") resize(value - sign * 16);
        else if (event.key === "ArrowRight") resize(value + sign * 16);
        else if (event.key === "Home") reset();
        else return;
        event.preventDefault();
      }}
    />
  );
}
