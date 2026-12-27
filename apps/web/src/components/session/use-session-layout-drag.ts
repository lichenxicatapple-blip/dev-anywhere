import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import {
  sessionDrop,
  type DragSource,
  type DropAction,
  type DropTarget,
} from "@/lib/active-session-list";

function readTarget(row: HTMLElement): DropTarget | null {
  const { layoutRow, layoutGroup: groupId, layoutPinned, sessionId } = row.dataset;
  const pinned = layoutPinned === "true";
  if (layoutRow === "end") return { kind: "end" };
  if (layoutRow === "divider") return { kind: "divider" };
  if ((layoutRow === "group" || layoutRow === "gap") && groupId)
    return { kind: layoutRow, groupId, pinned };
  if (!sessionId) return null;
  if (layoutRow === "member" && groupId) return { kind: "member", sessionId, groupId, pinned };
  if (layoutRow === "pinned") return { kind: "pinned", sessionId };
  if (layoutRow === "session") return { kind: "session", sessionId };
  return null;
}

function hitTest(root: HTMLElement, source: DragSource, x: number, y: number) {
  const hit = document.elementFromPoint(x, y);
  if (hit?.closest("[data-subagent]")) return null;
  const row = hit?.closest<HTMLElement>("[data-layout-row]");
  if (!row || !root.contains(row)) return null;
  const target = readTarget(row);
  if (!target) return null;
  const block = row.closest<HTMLElement>("[data-layout-block]");
  const measure = source.kind === "group" && block && target.kind !== "gap" ? block : row;
  const box = measure.getBoundingClientRect();
  const result = sessionDrop(source, target, (y - box.top) / Math.max(1, box.height));
  if (!result) return null;
  // Preview the actual insertion point, including drops across the boundary.
  let marker = row;
  if (source.kind === "group") {
    if (!source.pinned && block?.dataset.layoutPinned === "true") {
      const first = root.querySelector<HTMLElement>(
        '[data-layout-block]:not([data-layout-pinned="true"])',
      );
      if (!first) return null;
      marker = first;
    } else if (block) marker = block;
    else {
      const groups = root.querySelectorAll<HTMLElement>("[data-layout-block]");
      if (!groups.length) return null;
      marker = groups[groups.length - 1];
    }
  } else if (target.kind === "pinned" && source.kind !== "pinned") {
    const first = root.querySelector<HTMLElement>('[data-layout-row="session"]');
    if (!first) return null;
    marker = first;
  } else if (target.kind === "divider") {
    marker =
      root.querySelector<HTMLElement>('[data-layout-row="session"],[data-layout-row="end"]') ?? row;
  } else if (block && result.indicator === "merge") {
    marker = block.querySelector<HTMLElement>("[data-layout-card]") ?? row;
  }
  return { ...result, marker };
}

function scrollParent(root: HTMLElement) {
  for (let el = root.parentElement; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY))
      return el;
  }
  return null;
}

const MOUSE_DRAG_THRESHOLD_PX = 5;
const TOUCH_LONG_PRESS_MS = 350;
const TOUCH_SCROLL_CANCEL_PX = 6;

// Capture on the stable list only after the threshold (or long-press on touch).
// A normal click or touch scroll must reach SessionRow / scroll container intact.
export function useSessionLayoutDrag(commit: (action: DropAction) => void) {
  const latest = useRef(commit);
  const drag = useRef<{ valid: () => boolean; stop: () => void } | undefined>(undefined);
  useLayoutEffect(() => {
    latest.current = commit;
    // A remote edit can move a row into a different zone mid-drag. In particular,
    // a newly pinned source must not finish a merge started as a flat session.
    if (drag.current && !drag.current.valid()) drag.current.stop();
  });
  useLayoutEffect(() => () => drag.current?.stop(), []);
  return (event: ReactPointerEvent<HTMLDivElement>) => {
    if (
      event.button !== 0 ||
      event.isPrimary === false ||
      event.ctrlKey ||
      !(event.target instanceof Element)
    )
      return;
    if (
      event.target.closest(
        '[data-slot="session-row-menu-trigger"],[data-slot="session-group-menu-trigger"],[data-subagent],input',
      )
    )
      return;
    const row = event.target.closest<HTMLElement>("[data-layout-row]");
    const root = event.currentTarget;
    if (!row || !root.contains(row)) return;
    const start = readTarget(row);
    if (!start || !("sessionId" in start || start.kind === "group")) return;
    const isTouch = event.pointerType === "touch";
    const source: DragSource = start;
    const sourceVisual =
      source.kind === "group" ? (row.closest<HTMLElement>("[data-layout-card]") ?? row) : row;
    const sourceRect = sourceVisual.getBoundingClientRect();
    const grabWidth = sourceRect.width > 0 ? sourceRect.width : 264;
    const grabOffsetX =
      sourceRect.width > 0
        ? Math.min(Math.max(12, event.clientX - sourceRect.left), sourceRect.width - 12)
        : 24;
    const grabOffsetY =
      sourceRect.height > 0
        ? Math.min(Math.max(10, event.clientY - sourceRect.top), sourceRect.height - 10)
        : 22;
    drag.current?.stop();
    const { pointerId, clientX, clientY } = event;
    const lifetime = new AbortController();
    const options = { signal: lifetime.signal, capture: true };
    let ghost: HTMLDivElement | undefined;
    let marker: HTMLElement | undefined;
    let frame = 0;
    let holdTimer = 0;
    let sawTouchEvents = false;
    let activeTouchId: number | null = null;
    let x = clientX,
      y = clientY;
    let scroll: HTMLElement | null = null;

    function sanitizeClone(node: HTMLElement): HTMLElement {
      const clone = node.cloneNode(true) as HTMLElement;
      for (const el of [clone, ...clone.querySelectorAll<HTMLElement>("*")]) {
        el.removeAttribute("id");
        el.removeAttribute("role");
        el.removeAttribute("tabindex");
        for (const attr of [...el.attributes]) {
          if (attr.name.startsWith("data-") || attr.name.startsWith("aria-")) {
            el.removeAttribute(attr.name);
          }
        }
      }
      return clone;
    }

    function buildDragGhost(): HTMLDivElement {
      const overlay = document.createElement("div");
      overlay.setAttribute("aria-hidden", "true");
      overlay.inert = true;
      overlay.dataset.dragOverlay = "true";
      overlay.className = "dev-session-drag-overlay pointer-events-none fixed left-0 top-0 z-50";
      overlay.style.width = `${grabWidth}px`;

      const card = document.createElement("div");
      card.className = "dev-session-drag-card";
      if (source.kind === "group") {
        // Clone only the group header and up to 2 visible member rows so large groups stay light.
        const container = document.createElement("div");
        const header = sourceVisual.querySelector<HTMLElement>('[data-layout-row="group"]');
        if (header) container.appendChild(sanitizeClone(header));
        const members = sourceVisual.querySelector<HTMLElement>("ul");
        if (members && !members.closest("[inert]")) {
          const list = members.cloneNode(false) as HTMLElement;
          for (const member of [members.children[0], members.children[1]]) {
            if (member instanceof HTMLElement) list.appendChild(sanitizeClone(member));
          }
          container.appendChild(list);
        }
        container.className = "bg-card";
        card.appendChild(container);
      } else {
        const clone = sanitizeClone(row!);
        clone.style.maxHeight = "148px";
        clone.style.overflow = "hidden";
        clone.style.margin = "0";
        clone.style.listStyle = "none";
        card.appendChild(clone);
      }
      overlay.appendChild(card);
      return overlay;
    }

    const paint = () => {
      const hit = hitTest(root, source, x, y);
      if (marker && marker !== hit?.marker) delete marker.dataset.dropIndicator;
      marker = hit?.marker;
      if (hit) hit.marker.dataset.dropIndicator = hit.indicator;
      return hit;
    };
    const positionGhost = () => {
      if (!ghost) return;
      const liftY = isTouch ? 8 : 0;
      ghost.style.transform = `translate3d(${Math.round(x - grabOffsetX)}px,${Math.round(y - grabOffsetY - liftY)}px,0)`;
    };
    const autoScroll = () => {
      frame = 0;
      if (!scroll) return;
      const rect = scroll.getBoundingClientRect();
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return;
      const edge = isTouch ? 48 : 32;
      const delta = y < rect.top + edge ? -9 : y > rect.bottom - edge ? 9 : 0;
      const before = scroll.scrollTop;
      if (!delta) return;
      scroll.scrollTop += delta;
      if (scroll.scrollTop === before) return;
      paint();
      frame = requestAnimationFrame(autoScroll);
    };
    function activateDrag() {
      if (ghost || lifetime.signal.aborted) return;
      holdTimer = 0;
      scroll = scrollParent(root);
      if (!isTouch) root.setPointerCapture?.(pointerId);
      sourceVisual.dataset.dragSource = "true";
      root.dataset.dragging = "true";
      ghost = buildDragGhost();
      positionGhost();
      document.body.appendChild(ghost);
      if (isTouch) {
        try {
          navigator.vibrate?.(12);
        } catch {
          // Ignore unsupported or blocked vibration APIs.
        }
        paint();
      }
    }
    function updateDragPosition(nextX: number, nextY: number) {
      x = nextX;
      y = nextY;
      positionGhost();
      paint();
      if (scroll && !frame) frame = requestAnimationFrame(autoScroll);
    }
    function move(next: PointerEvent) {
      if (next.pointerId !== pointerId) return;
      if (isTouch && sawTouchEvents) return;
      x = next.clientX;
      y = next.clientY;
      if (!ghost) {
        if (isTouch) {
          if (Math.hypot(x - clientX, y - clientY) > TOUCH_SCROLL_CANCEL_PX) stop();
          return;
        }
        if (Math.hypot(x - clientX, y - clientY) <= MOUSE_DRAG_THRESHOLD_PX) return;
        activateDrag();
      }
      next.preventDefault();
      updateDragPosition(x, y);
    }
    function stop() {
      if (holdTimer) {
        window.clearTimeout(holdTimer);
        holdTimer = 0;
      }
      lifetime.abort();
      drag.current = undefined;
      if (frame) cancelAnimationFrame(frame);
      if (!isTouch && root.hasPointerCapture?.(pointerId)) root.releasePointerCapture(pointerId);
      if (marker) delete marker.dataset.dropIndicator;
      if (!ghost) return;
      ghost.remove();
      delete sourceVisual.dataset.dragSource;
      delete root.dataset.dragging;
      // Browsers can synthesize one click after pointerup/touchend even on invalid drops.
      // Clear the guard immediately after consuming that click or on the user's next pointerdown
      // so fast subsequent taps on other rows are never swallowed.
      let clickGuardTimer = 0;
      const cleanupClickGuard = () => {
        if (clickGuardTimer) {
          window.clearTimeout(clickGuardTimer);
          clickGuardTimer = 0;
        }
        root.removeEventListener("click", block, true);
        root.removeEventListener("pointerdown", cleanupClickGuard, true);
      };
      const block = (click: MouseEvent) => {
        click.preventDefault();
        click.stopPropagation();
        cleanupClickGuard();
      };
      root.addEventListener("click", block, true);
      root.addEventListener("pointerdown", cleanupClickGuard, true);
      clickGuardTimer = window.setTimeout(cleanupClickGuard, isTouch ? 350 : 0);
    }
    const groupPin = row.dataset.layoutPinned;
    drag.current = {
      valid: () =>
        root.contains(row) &&
        row.dataset.layoutRow === source.kind &&
        row.dataset.layoutPinned === groupPin,
      stop,
    };
    if (isTouch) {
      const initialScroll = scrollParent(root);
      holdTimer = window.setTimeout(activateDrag, TOUCH_LONG_PRESS_MS);
      initialScroll?.addEventListener(
        "scroll",
        () => {
          if (!ghost) stop();
        },
        { signal: lifetime.signal, passive: true },
      );
      window.addEventListener(
        "contextmenu",
        (ev) => {
          ev.preventDefault();
        },
        options,
      );
      window.addEventListener(
        "touchstart",
        (ev) => {
          sawTouchEvents = true;
          if (ev.touches.length > 1) {
            stop();
            return;
          }
          if (activeTouchId === null && ev.touches.length === 1) {
            activeTouchId = ev.touches[0].identifier;
          }
        },
        options,
      );
      window.addEventListener(
        "touchmove",
        (ev) => {
          sawTouchEvents = true;
          if (ev.touches.length > 1) {
            stop();
            return;
          }
          if (activeTouchId === null && ev.touches.length === 1) {
            activeTouchId = ev.touches[0].identifier;
          }
          const touch =
            activeTouchId !== null
              ? Array.from(ev.touches).find((entry) => entry.identifier === activeTouchId)
              : ev.touches[0];
          if (!touch) {
            stop();
            return;
          }
          if (!ghost) {
            if (
              Math.hypot(touch.clientX - clientX, touch.clientY - clientY) > TOUCH_SCROLL_CANCEL_PX
            ) {
              stop();
            }
            return;
          }
          if (!ev.cancelable) {
            stop();
            return;
          }
          ev.preventDefault();
          updateDragPosition(touch.clientX, touch.clientY);
        },
        { signal: lifetime.signal, passive: false, capture: true },
      );
      window.addEventListener(
        "touchend",
        (ev) => {
          sawTouchEvents = true;
          if (ev.touches.length > 0) {
            stop();
            return;
          }
          if (!ghost) {
            stop();
            return;
          }
          const touch =
            activeTouchId !== null
              ? Array.from(ev.changedTouches).find((entry) => entry.identifier === activeTouchId)
              : ev.changedTouches[0];
          if (!touch) {
            stop();
            return;
          }
          ev.preventDefault();
          const hit = hitTest(root, source, touch.clientX, touch.clientY);
          stop();
          if (hit) latest.current(hit.action);
        },
        { signal: lifetime.signal, passive: false, capture: true },
      );
      window.addEventListener(
        "touchcancel",
        () => {
          sawTouchEvents = true;
          stop();
        },
        options,
      );
      window.addEventListener(
        "pointerdown",
        (next) => {
          if (next.pointerId !== pointerId) stop();
        },
        options,
      );
    }
    window.addEventListener("pointermove", move, options);
    window.addEventListener(
      "pointerup",
      (next) => {
        if (next.pointerId !== pointerId) return;
        if (isTouch && sawTouchEvents) return;
        const hit = ghost && hitTest(root, source, next.clientX, next.clientY);
        stop();
        if (hit) latest.current(hit.action);
      },
      options,
    );
    window.addEventListener(
      "pointercancel",
      (next) => {
        if (next.pointerId !== pointerId) return;
        if (isTouch && ghost && sawTouchEvents) return;
        stop();
      },
      options,
    );
    root.addEventListener(
      "lostpointercapture",
      (next) => {
        if ("pointerId" in next && next.pointerId === pointerId && next.target === root) stop();
      },
      options,
    );
    window.addEventListener(
      "blur",
      (ev) => {
        if (ev.target === window) stop();
      },
      { signal: lifetime.signal },
    );
    window.addEventListener(
      "keydown",
      (key) => {
        if (key.key === "Escape") {
          if (ghost) {
            key.preventDefault();
            key.stopPropagation();
          }
          stop();
        }
      },
      options,
    );
  };
}
