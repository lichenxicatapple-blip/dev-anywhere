import { useLayoutEffect, useRef } from "react";

const OMEGA = (2 * Math.PI) / 0.28;

function axis(size: number) {
  return { value: size, target: size, velocity: 0 };
}

// Exact critically damped solution. Retargeting preserves the current velocity.
function advance(a: ReturnType<typeof axis>, dt: number) {
  const offset = a.value - a.target;
  const decay = Math.exp(-OMEGA * dt);
  const slope = a.velocity + OMEGA * offset;
  const next = (offset + slope * dt) * decay;
  if (next * offset <= 0 || Math.abs(next) < 0.25) {
    a.value = a.target;
    a.velocity = 0;
  } else {
    a.velocity = (a.velocity - OMEGA * slope * dt) * decay;
    a.value = a.target + next;
  }
}

export function useVoiceDockHeight() {
  const vessel = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const outer = vessel.current;
    const inner = content.current;
    if (!outer || !inner || typeof ResizeObserver === "undefined") return;
    const host = outer.closest<HTMLElement>("[data-voice-dock-host]");
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const width = axis(inner.offsetWidth + 2);
    const height = axis(inner.offsetHeight + 2);
    let last = 0;
    let frame = 0;
    const paint = () => {
      outer.style.width = width.value.toFixed(2) + "px";
      outer.style.height = height.value.toFixed(2) + "px";
    };
    const tick = (now: number) => {
      const dt = Math.max(0, (now - last) / 1000);
      last = now;
      advance(width, dt);
      advance(height, dt);
      paint();
      frame =
        width.value !== width.target || height.value !== height.target
          ? requestAnimationFrame(tick)
          : 0;
    };
    const reserve = () => host?.style.setProperty("--dev-voice-dock-height", height.target + "px");
    const measure = () => {
      width.target = inner.offsetWidth + 2;
      const nextHeight = inner.offsetHeight + 2;
      if (nextHeight !== height.target) {
        height.target = nextHeight;
        reserve();
      }
      if (reduced.matches || (width.target === width.value && height.target === height.value)) {
        cancelAnimationFrame(frame);
        frame = 0;
        width.value = width.target;
        height.value = height.target;
        width.velocity = height.velocity = 0;
        paint();
      } else if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };
    reserve();
    paint();
    const observer = new ResizeObserver(measure);
    observer.observe(inner);
    reduced.addEventListener("change", measure);
    return () => {
      observer.disconnect();
      reduced.removeEventListener("change", measure);
      cancelAnimationFrame(frame);
      host?.style.removeProperty("--dev-voice-dock-height");
    };
  }, []);

  return { vessel, content };
}
