import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { ChevronRight } from "lucide-react";
import { effortLabel, type Effort } from "@/lib/session-model";
import { cn } from "@/lib/utils";

interface SliderProps {
  modelLabel: string;
  options: Effort[];
  value: string;
  showFocus: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
  onBrowse: () => void;
}

interface Drag {
  pointerId: number;
  left: number;
  width: number;
  index: number;
}

export function ReasoningEffortSlider({
  modelLabel,
  options,
  value,
  showFocus,
  disabled,
  onChange,
  onBrowse,
}: SliderProps) {
  const last = options.length - 1;
  const selected = options.findIndex((entry) => entry.value === value);
  const [preview, setPreview] = useState<number>();
  const index = preview !== undefined && options[preview] ? preview : selected;
  const label = effortLabel(options[index].value, options[index].label);
  const slider = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);

  function position(ratio: number) {
    if (thumb.current) thumb.current.style.transform = "translateX(" + ratio * 100 + "%)";
    if (fill.current) fill.current.style.transform = "scaleX(" + ratio + ")";
  }

  useLayoutEffect(() => {
    // Keep arrows usable immediately. The picker tracks how focus was requested
    // because programmatic focus can match :focus-visible even after a tap.
    slider.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    drag.current = null;
    setPreview(undefined);
    position(selected / last);
  }, [disabled, last, selected]);

  function move(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (
      !active ||
      active.pointerId !== event.pointerId ||
      disabled ||
      !Number.isFinite(event.clientX)
    )
      return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - active.left) / active.width));
    // Track the pointer continuously. React only needs the discrete label changes.
    position(ratio);
    const next = Math.round(ratio * last);
    if (next !== active.index) {
      active.index = next;
      setPreview(next);
    }
  }

  function finish(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    if (commit) move(event);
    drag.current = null;
    setPreview(undefined);
    const next = commit && !disabled ? active.index : selected;
    position(next / last);
    if (next !== selected) onChange(options[next].value);
  }

  return (
    <div data-slot="session-effort-panel" className="px-1 pt-1 md:px-0 md:pt-0">
      <div className="min-w-0 text-center">
        <div className="truncate text-lg leading-7 font-semibold text-primary md:text-base md:leading-6">
          {label}
        </div>
        <button
          type="button"
          data-slot="session-model-browse"
          className="relative mx-auto -mt-2.5 flex min-h-11 min-w-11 max-w-full items-center justify-center gap-0.5 rounded-lg px-1 text-sm leading-6 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onBrowse}
          disabled={disabled}
        >
          <span className="truncate">{modelLabel}</span>
          <ChevronRight className="size-3.5 shrink-0" aria-hidden />
        </button>
      </div>
      <div
        ref={slider}
        role="slider"
        data-slot="session-effort-slider"
        tabIndex={disabled ? -1 : 0}
        aria-label="思考强度"
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={index}
        aria-valuetext={label}
        aria-disabled={disabled}
        className={cn(
          "relative mx-1.5 flex h-11 cursor-pointer touch-none items-center overflow-clip rounded-full outline-none select-none aria-disabled:cursor-default",
          showFocus && "focus:ring-2 focus:ring-ring",
        )}
        onPointerDown={(event) => {
          if (disabled || drag.current || event.button !== 0) return;
          const bounds = rail.current?.getBoundingClientRect();
          if (!bounds?.width) return;
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          // Grabbing the thumb off-center should not skip a step on a dense rail.
          const offset = thumb.current?.contains(event.target as Node)
            ? event.clientX - (bounds.left + (selected / last) * bounds.width)
            : 0;
          drag.current = {
            pointerId: event.pointerId,
            left: bounds.left + offset,
            width: bounds.width,
            index: selected,
          };
          move(event);
        }}
        onPointerMove={move}
        onPointerUp={(event) => finish(event, true)}
        onPointerCancel={(event) => finish(event, false)}
        onLostPointerCapture={(event) => finish(event, false)}
        onKeyDown={(event) => {
          if (disabled || drag.current) return;
          const keys: Record<string, number> = {
            ArrowLeft: selected - 1,
            ArrowDown: selected - 1,
            ArrowRight: selected + 1,
            ArrowUp: selected + 1,
            Home: 0,
            End: last,
          };
          const next = keys[event.key];
          if (next === undefined) return;
          event.preventDefault();
          if (options[next] && next !== selected) onChange(options[next].value);
        }}
      >
        <div className="relative h-6 w-full rounded-full bg-muted ring-1 ring-inset ring-foreground/5">
          <div className="absolute inset-0 overflow-hidden rounded-full">
            <div className="absolute inset-y-0 left-0 w-4 bg-primary" />
            <div ref={fill} className="absolute inset-x-4 inset-y-0 origin-left bg-primary" />
          </div>
          <div
            ref={rail}
            data-slot="session-effort-rail"
            className="absolute inset-x-4 inset-y-0 flex items-center"
          >
            {options.map((entry, step) => (
              <span
                key={entry.value}
                aria-hidden
                data-step={entry.value}
                style={{ left: (step / last) * 100 + "%" }}
                className={cn(
                  "absolute size-1 -translate-x-1/2 rounded-full",
                  step < index ? "bg-primary-foreground/55" : "bg-foreground/30",
                )}
              />
            ))}
            <div ref={thumb} className="pointer-events-none absolute inset-0">
              <div
                data-slot="session-effort-thumb"
                className="pointer-events-auto absolute top-1/2 left-0 size-8 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary bg-background shadow-sm"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
