import { useLayoutEffect, useRef } from "react";
import { PhoneOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { readStorageValue, STORAGE_KEYS, writeStorageValue } from "@/lib/storage-keys";
import { useVoicePilotControls } from "@/voice/voice-pilot-context";
import { useVoiceDisplay, useVoiceTitle, VoiceWaveform } from "./voice-pilot-display";

interface Position {
  side: "left" | "right";
  ratio: number;
}

const key = STORAGE_KEYS.voicePilotPosition;
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
function resist(n: number, low: number, high: number) {
  const edge = clamp(n, low, high);
  return edge + (n - edge) * 0.2;
}

function readPosition(): Position {
  try {
    const saved = JSON.parse(readStorageValue("local", key) ?? "null");
    if ((saved?.side === "left" || saved?.side === "right") && Number.isFinite(saved.ratio))
      return { side: saved.side, ratio: clamp(saved.ratio, 0, 1) };
  } catch {
    // Fall back to the default on corrupt or inaccessible storage.
  }
  return { side: "right", ratio: 0.72 };
}

function bounds(element: HTMLElement) {
  const viewport = window.visualViewport;
  const width = viewport?.width ?? window.innerWidth;
  const height = viewport?.height ?? window.innerHeight;
  const x = viewport?.offsetLeft || 0;
  const y = viewport?.offsetTop || 0;
  const safe = parseFloat(getComputedStyle(element).getPropertyValue("--voice-safe-bottom")) || 0;
  element.style.maxWidth = "min(22rem, " + Math.max(0, width - 24) + "px)";
  const rect = element.getBoundingClientRect();
  const left = x + 12;
  const top = y + Math.min(60, Math.max(0, height - rect.height));
  return {
    left,
    top,
    right: Math.max(left, x + width - 12 - rect.width),
    bottom: Math.max(top, y + height - rect.height - 88 - safe),
  };
}

interface Drag {
  id: number;
  x: number;
  y: number;
  startX: number;
  startY: number;
  lastX: number;
  lastTime: number;
  velocity: number;
  moved: boolean;
}

function attachDrag(element: HTMLElement, handle: HTMLButtonElement) {
  let placement = readPosition();
  let box = bounds(element);
  let drag: Drag | undefined;
  let suppressClick = false;

  function place(x: number, y: number, animate = false) {
    element.style.transition =
      animate && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        ? "transform 240ms cubic-bezier(0.23, 1, 0.32, 1)"
        : "none";
    element.style.transform = "translate3d(" + x + "px, " + y + "px, 0)";
  }
  function snap(animate: boolean) {
    place(box[placement.side], box.top + placement.ratio * (box.bottom - box.top), animate);
  }
  function resize() {
    box = bounds(element);
    if (!drag) snap(false);
  }
  function down(event: PointerEvent) {
    if (drag || event.button !== 0 || event.isPrimary === false) return;
    suppressClick = false;
    box = bounds(element);
    // Read the current visual position, including any unfinished snap animation.
    const { left, top } = element.getBoundingClientRect();
    place(left, top);
    drag = {
      id: event.pointerId,
      x: left,
      y: top,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastTime: event.timeStamp,
      velocity: 0,
      moved: false,
    };
    handle.setPointerCapture?.(event.pointerId);
  }
  function move(event: PointerEvent) {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) <= 5) return;
    drag.moved = true;
    const dt = event.timeStamp - drag.lastTime;
    if (dt > 0 && event.clientX !== drag.lastX) {
      drag.velocity = (event.clientX - drag.lastX) / dt;
      drag.lastX = event.clientX;
      drag.lastTime = event.timeStamp;
    }
    place(resist(drag.x + dx, box.left, box.right), resist(drag.y + dy, box.top, box.bottom));
  }
  function release(event: PointerEvent) {
    if (!drag || drag.id !== event.pointerId) return;
    const canceled = event.type !== "pointerup";
    if (!canceled) move(event);
    const gesture = drag;
    drag = undefined;
    if (handle.hasPointerCapture?.(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    suppressClick = gesture.moved || canceled;
    if (gesture.moved && !canceled) {
      const velocity = event.timeStamp - gesture.lastTime < 90 ? gesture.velocity : 0;
      const x = gesture.x + event.clientX - gesture.startX;
      const y = gesture.y + event.clientY - gesture.startY;
      const flick = Math.abs(velocity) >= 0.5;
      placement = {
        side: (flick ? velocity > 0 : x > (box.left + box.right) / 2) ? "right" : "left",
        ratio:
          box.bottom === box.top
            ? placement.ratio
            : clamp((y - box.top) / (box.bottom - box.top), 0, 1),
      };
      writeStorageValue("local", key, JSON.stringify(placement));
    }
    snap(true);
  }
  function click(event: MouseEvent) {
    if (!suppressClick) return;
    suppressClick = false;
    event.stopPropagation();
    event.preventDefault();
  }
  function keyboard() {
    suppressClick = false;
  }

  snap(false);
  const events = new AbortController();
  const { signal } = events;
  handle.addEventListener("pointerdown", down, { signal });
  handle.addEventListener("pointermove", move, { signal });
  handle.addEventListener("pointerup", release, { signal });
  handle.addEventListener("pointercancel", release, { signal });
  handle.addEventListener("lostpointercapture", release, { signal });
  handle.addEventListener("click", click, { signal });
  handle.addEventListener("keydown", keyboard, { signal });
  window.addEventListener("resize", resize, { signal });
  window.addEventListener("orientationchange", resize, { signal });
  window.visualViewport?.addEventListener("resize", resize, { signal });
  window.visualViewport?.addEventListener("scroll", resize, { signal });
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
  observer?.observe(element);
  return () => {
    events.abort();
    observer?.disconnect();
  };
}

export function VoicePilotFloating({
  sessionId,
  onExpand,
}: {
  sessionId: string;
  onExpand(): void;
}) {
  const panel = useRef<HTMLElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const controls = useVoicePilotControls();
  const title = useVoiceTitle(sessionId);
  const { phase, caption, toggle, ToggleIcon, paused, retry } = useVoiceDisplay(sessionId);
  useLayoutEffect(() => {
    if (panel.current && handle.current) return attachDrag(panel.current, handle.current);
  }, []);
  return (
    <aside
      ref={panel}
      aria-label="实时语音浮窗"
      data-slot="voice-pilot-floating"
      data-phase={phase}
      className="dev-voice-surface fixed top-0 left-0 z-40 flex w-72 max-w-[min(22rem,calc(100vw-1.5rem))] touch-none items-center gap-1 rounded-full border border-border/80 bg-card/95 p-2 text-card-foreground shadow-lg backdrop-blur-md select-none [--voice-safe-bottom:env(safe-area-inset-bottom,0px)]"
    >
      <button
        type="button"
        ref={handle}
        data-slot="voice-pilot-expand"
        aria-label={"展开面板，" + title}
        title={title}
        className="flex min-h-11 min-w-0 flex-1 cursor-grab touch-none items-center gap-2 rounded-full text-left outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
        onClick={onExpand}
      >
        <span className="grid size-11 shrink-0 place-items-center rounded-full bg-secondary text-[var(--voice-ink)]">
          <VoiceWaveform sessionId={sessionId} compact />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm leading-5 font-medium">{title}</span>
          <span className="dev-voice-secondary block truncate text-xs leading-5">{caption}</span>
        </span>
      </button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        data-slot="voice-pilot-primary-toggle"
        aria-pressed={retry ? undefined : paused}
        aria-label={toggle}
        title={toggle}
        className="min-h-11 min-w-11 rounded-full hover:bg-secondary"
        onClick={controls?.togglePause}
      >
        <ToggleIcon className="size-[18px]" aria-hidden="true" />
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        data-slot="voice-pilot-stop"
        aria-label="结束语音"
        title="结束语音"
        className="dev-voice-end min-h-11 min-w-11 rounded-full"
        onClick={controls?.stop}
      >
        <PhoneOff className="size-[18px]" aria-hidden="true" />
      </Button>
    </aside>
  );
}
