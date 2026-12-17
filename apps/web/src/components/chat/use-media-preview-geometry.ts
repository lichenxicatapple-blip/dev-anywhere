import { useLayoutEffect, type RefObject } from "react";
import type { MediaPreviewKind } from "@/lib/media-preview-path";
import { readStorageValue, STORAGE_KEYS, writeStorageValue } from "@/lib/storage-keys";
import type { PreviewWindow } from "./media-preview-windows";

type Size = { width: number; height: number };
type Rect = Size & { left: number; top: number };
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
const sizeKey = (kind: MediaPreviewKind) => `${STORAGE_KEYS.mediaPreviewSize}.${kind}`;

function viewport(): Rect {
  const visual = window.visualViewport;
  return {
    left: (visual?.offsetLeft ?? 0) + 8,
    top: (visual?.offsetTop ?? 0) + 8,
    width: Math.max(1, (visual?.width || window.innerWidth) - 16),
    height: Math.max(1, (visual?.height || window.innerHeight) - 16),
  };
}

function initialSize(kind: MediaPreviewKind): Size {
  const defaults =
    kind === "audio"
      ? { width: 448, height: 196 }
      : {
          width: Math.min(window.innerWidth * 0.92, 1152),
          height: Math.min(window.innerHeight * 0.8, 760),
        };
  try {
    const size = JSON.parse(readStorageValue("local", sizeKey(kind)) ?? "null") as Size | null;
    if (
      size &&
      Number.isFinite(size.width) &&
      size.width > 0 &&
      Number.isFinite(size.height) &&
      size.height > 0
    )
      return size;
  } catch {
    // A corrupt preference should never keep a preview from opening.
  }
  return defaults;
}

function fit(rect: Rect, bounds: Rect, min: Size): Rect {
  const width = clamp(rect.width, min.width, bounds.width);
  const height = clamp(rect.height, min.height, bounds.height);
  return {
    width,
    height,
    left: clamp(rect.left, bounds.left, bounds.left + bounds.width - width),
    top: clamp(rect.top, bounds.top, bounds.top + bounds.height - height),
  };
}

// Resize from the original pointer-down rect. Reversing a gesture after
// hitting a limit leaves the opposite edge exactly where it started.
function adjust(start: Rect, edge: string, dx: number, dy: number, bounds: Rect, min: Size): Rect {
  if (edge === "move")
    return fit({ ...start, left: start.left + dx, top: start.top + dy }, bounds, min);
  let { left, top } = start;
  let right = left + start.width;
  let bottom = top + start.height;
  if (edge.includes("w")) left = clamp(left + dx, bounds.left, right - min.width);
  if (edge.includes("e")) right = clamp(right + dx, left + min.width, bounds.left + bounds.width);
  if (edge.includes("n")) top = clamp(top + dy, bounds.top, bottom - min.height);
  if (edge.includes("s")) bottom = clamp(bottom + dy, top + min.height, bounds.top + bounds.height);
  return fit({ left, top, width: right - left, height: bottom - top }, bounds, min);
}

export function useMediaPreviewGeometry(
  panel: RefObject<HTMLDivElement | null>,
  { id, kind, cascade }: PreviewWindow,
  wide: boolean,
) {
  // Place the panel imperatively so pointermove never rerenders the players.
  // In particular this effect must survive pinning and z-index changes.
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el || !wide) return;
    const audio = kind === "audio";
    let bounds = viewport();
    const minimum = () => ({
      width: Math.min(bounds.width, audio ? 304 : 384),
      height: Math.min(bounds.height, audio ? 1 : 268),
    });
    const size = initialSize(kind);
    if (audio) size.height = el.offsetHeight || size.height;
    const min = minimum();
    const width = clamp(size.width, min.width, bounds.width);
    const height = clamp(size.height, min.height, bounds.height);
    // Spread three pairs of slots around the center even on small desktops.
    const slot = Math.ceil(cascade / 2) * (cascade % 2 === 1 ? 1 : -1);
    const position = (space: number) => space / 2 + slot * Math.min(28, space / 6);
    let rect: Rect = {
      width,
      height,
      left: bounds.left + position(bounds.width - width),
      top: bounds.top + position(bounds.height - height),
    };
    const place = () => {
      el.style.left = "0px";
      el.style.top = "0px";
      el.style.transform = `translate3d(${Math.round(rect.left)}px, ${Math.round(rect.top)}px, 0)`;
      el.style.width = `${Math.round(rect.width)}px`;
      if (!audio) el.style.height = `${Math.round(rect.height)}px`;
      else el.style.maxHeight = `${Math.round(bounds.height)}px`;
    };
    const placePositionOnly = () => {
      el.style.transform = `translate3d(${Math.round(rect.left)}px, ${Math.round(rect.top)}px, 0)`;
    };
    place();

    let stop: (() => void) | undefined;
    const down = (event: PointerEvent) => {
      if (
        stop ||
        event.button !== 0 ||
        event.isPrimary === false ||
        !(event.target instanceof Element)
      )
        return;
      const handle = event.target.closest<HTMLElement>("[data-preview-drag]");
      const edge = handle?.dataset.previewDrag;
      if (!handle || !edge) return;
      event.preventDefault();
      const { pointerId, clientX, clientY } = event;
      const start = rect;
      let started = false;
      const move = (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        const dx = next.clientX - clientX;
        const dy = next.clientY - clientY;
        if (!started) {
          if (Math.hypot(dx, dy) <= (edge === "move" ? 4 : 0)) return;
          started = true;
          el.dataset.interacting = "true";
          el.style.animation = "none";
          el.style.willChange = edge === "move" ? "transform" : "transform, width, height";
        }
        rect = adjust(start, edge, dx, dy, bounds, minimum());
        if (edge === "move") placePositionOnly();
        else place();
      };
      const end = (next: PointerEvent) => {
        if (next.pointerId === pointerId) stop?.();
      };
      const finish = () => {
        stop = undefined;
        delete el.dataset.interacting;
        el.style.willChange = "";
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        window.removeEventListener("blur", finish);
        handle.removeEventListener("lostpointercapture", end);
        if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
        if (started && edge !== "move") {
          const { width, height } = rect;
          writeStorageValue("local", sizeKey(kind), JSON.stringify({ width, height }));
        }
      };
      stop = finish;
      handle.setPointerCapture?.(pointerId);
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
      window.addEventListener("blur", finish);
      handle.addEventListener("lostpointercapture", end);
    };

    const refit = () => {
      bounds = viewport();
      if (audio && el.offsetHeight) rect = { ...rect, height: el.offsetHeight };
      rect = fit(rect, bounds, minimum());
      place();
    };
    const observer =
      audio && typeof ResizeObserver !== "undefined" ? new ResizeObserver(refit) : null;
    observer?.observe(el);
    el.addEventListener("pointerdown", down);
    window.addEventListener("resize", refit);
    const visual = window.visualViewport;
    visual?.addEventListener("resize", refit);
    visual?.addEventListener("scroll", refit);
    return () => {
      stop?.();
      observer?.disconnect();
      el.removeEventListener("pointerdown", down);
      window.removeEventListener("resize", refit);
      visual?.removeEventListener("resize", refit);
      visual?.removeEventListener("scroll", refit);
      for (const key of [
        "left",
        "top",
        "transform",
        "willChange",
        "animation",
        "width",
        "height",
        "maxHeight",
      ] as const)
        el.style[key] = "";
      delete el.dataset.interacting;
    };
  }, [panel, id, kind, cascade, wide]);
}
