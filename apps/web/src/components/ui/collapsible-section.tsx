import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const COLLAPSE_EASING = "cubic-bezier(0.23, 1, 0.32, 1)";
const HEIGHT_DURATION_MS = 200;
const EXPAND_OPACITY_DURATION_MS = 180;
const COLLAPSE_OPACITY_DURATION_MS = 150;
const FALLBACK_CLEANUP_MS = HEIGHT_DURATION_MS + 40;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function clearTransitionStyles(el: HTMLDivElement): void {
  el.style.transition = "";
  el.style.height = "";
  el.style.opacity = "";
  el.style.overflow = "";
}

function lockCollapsedStyles(el: HTMLDivElement): void {
  el.style.transition = "none";
  el.style.height = "0px";
  el.style.opacity = "0";
  el.style.overflow = "hidden";
}

interface CollapsibleSectionProps {
  open: boolean;
  children: ReactNode;
  className?: string;
}

export function CollapsibleSection({ open, children, className }: CollapsibleSectionProps) {
  const [mounted, setMounted] = useState(open);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const prevOpenRef = useRef(open);
  const shouldMount = open || mounted;

  useLayoutEffect(() => {
    if (prevOpenRef.current === open) return;
    prevOpenRef.current = open;

    if (open) {
      setMounted(true);
    }

    const el = wrapperRef.current;
    if (!el) {
      if (!open) setMounted(false);
      return;
    }

    if (prefersReducedMotion()) {
      if (open) {
        clearTransitionStyles(el);
      } else {
        lockCollapsedStyles(el);
        setMounted(false);
      }
      return;
    }

    const content = contentRef.current;
    const readNaturalHeight = () => {
      if (content) {
        const measured = Math.round(content.getBoundingClientRect().height);
        if (measured > 0) return measured;
        if (content.scrollHeight > 0) return content.scrollHeight;
      }
      return el.scrollHeight;
    };

    let cancelled = false;
    let fallbackTimer = 0;
    let resizeObserver: ResizeObserver | null = null;
    let onEnd: ((event: TransitionEvent) => void) | null = null;

    const cleanup = () => {
      cancelled = true;
      window.clearTimeout(fallbackTimer);
      resizeObserver?.disconnect();
      resizeObserver = null;
      if (onEnd) {
        el.removeEventListener("transitionend", onEnd);
        onEnd = null;
      }
    };

    const wasAnimating = el.style.overflow === "hidden";

    if (open) {
      let targetHeight = readNaturalHeight();
      if (targetHeight <= 0) {
        clearTransitionStyles(el);
        return;
      }

      const startHeight = wasAnimating ? Math.round(el.getBoundingClientRect().height) : 0;
      const startOpacity = wasAnimating ? getComputedStyle(el).opacity || "0" : "0";
      if (startHeight === targetHeight) {
        clearTransitionStyles(el);
        return;
      }

      el.style.transition = "none";
      el.style.overflow = "hidden";
      el.style.height = `${startHeight}px`;
      el.style.opacity = startOpacity;
      void el.offsetHeight;

      el.style.transition = `height ${HEIGHT_DURATION_MS}ms ${COLLAPSE_EASING}, opacity ${EXPAND_OPACITY_DURATION_MS}ms ${COLLAPSE_EASING}`;
      el.style.height = `${targetHeight}px`;
      el.style.opacity = "1";

      const settleOpen = () => {
        if (cancelled) return;
        cleanup();
        clearTransitionStyles(el);
      };
      onEnd = (event: TransitionEvent) => {
        if (event.target === el && event.propertyName === "height") settleOpen();
      };
      el.addEventListener("transitionend", onEnd);
      const armFallback = () => {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = window.setTimeout(settleOpen, FALLBACK_CLEANUP_MS);
      };
      armFallback();

      // Track natural height growth/shrink while expanding (e.g. async history load or nested toggle).
      if (content && typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => {
          if (cancelled) return;
          const nextHeight = readNaturalHeight();
          if (nextHeight <= 0 || nextHeight === targetHeight) return;
          targetHeight = nextHeight;
          el.style.height = `${targetHeight}px`;
          armFallback();
        });
        resizeObserver.observe(content);
      }

      return cleanup;
    }

    const measuredHeight = Math.round(el.getBoundingClientRect().height);
    const currentHeight = wasAnimating ? measuredHeight : measuredHeight || readNaturalHeight();
    if (currentHeight <= 0) {
      lockCollapsedStyles(el);
      setMounted(false);
      return;
    }

    const startOpacity = getComputedStyle(el).opacity || "1";
    el.style.transition = "none";
    el.style.overflow = "hidden";
    el.style.height = `${currentHeight}px`;
    el.style.opacity = startOpacity;
    void el.offsetHeight;

    el.style.transition = `height ${HEIGHT_DURATION_MS}ms ${COLLAPSE_EASING}, opacity ${COLLAPSE_OPACITY_DURATION_MS}ms ${COLLAPSE_EASING}`;
    el.style.height = "0px";
    el.style.opacity = "0";

    const settleClosed = () => {
      if (cancelled) return;
      cleanup();
      // Keep the node collapsed until React commits the unmount; clearing styles
      // beforehand restores height: auto / opacity: 1 for one frame before removal.
      lockCollapsedStyles(el);
      setMounted(false);
    };
    onEnd = (event: TransitionEvent) => {
      if (event.target === el && event.propertyName === "height") settleClosed();
    };
    el.addEventListener("transitionend", onEnd);
    fallbackTimer = window.setTimeout(settleClosed, FALLBACK_CLEANUP_MS);

    return cleanup;
  }, [open]);

  if (!shouldMount) return null;

  return (
    <div
      ref={wrapperRef}
      data-slot="collapsible-section"
      data-state={open ? "open" : "closed"}
      inert={!open ? true : undefined}
      className={cn("min-w-0", className)}
    >
      <div ref={contentRef} className="min-w-0">
        {children}
      </div>
    </div>
  );
}
