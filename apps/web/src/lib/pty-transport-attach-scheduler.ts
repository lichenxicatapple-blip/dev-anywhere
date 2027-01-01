interface PtyTransportAttachSchedulerOptions {
  schedule?: (callback: FrameRequestCallback) => number;
  cancel?: (handle: number) => void;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  activeFallbackMs?: number;
  backgroundFallbackMs?: number;
}

interface PtyTransportAttachScheduler {
  enqueue: (key: string, priority: "active" | "background", attach: () => void) => () => void;
  markReady: (key: string) => void;
  dispose: () => void;
}

interface QueuedAttach {
  attach: () => void;
  token: symbol;
}

const DEFAULT_ACTIVE_FALLBACK_MS = 10_000;
const DEFAULT_BACKGROUND_FALLBACK_MS = 4_000;

/**
 * Reconnecting a proxy can wake every kept-alive PTY at once. Each attach immediately requests a
 * snapshot, so firing them 16ms apart floods low-bandwidth Relay links and head-of-line blocks the
 * visible session (and keystrokes). Active PTYs attach immediately; background PTYs wait until
 * active syncs settle and then proceed one at a time (bounded by fallback timeouts so a stalled
 * session can never starve the queue).
 */
export function createPtyTransportAttachScheduler(
  options: PtyTransportAttachSchedulerOptions = {},
): PtyTransportAttachScheduler {
  const {
    schedule = (callback) => requestAnimationFrame(callback),
    cancel = (handle) => cancelAnimationFrame(handle),
    setTimer = (callback, ms) => setTimeout(callback, ms),
    clearTimer = (handle) => clearTimeout(handle),
    activeFallbackMs = DEFAULT_ACTIVE_FALLBACK_MS,
    backgroundFallbackMs = DEFAULT_BACKGROUND_FALLBACK_MS,
  } = options;
  const queue = new Map<string, QueuedAttach>();
  const inFlightActive = new Map<string, ReturnType<typeof setTimeout>>();
  let inFlightBackground: { key: string; timer: ReturnType<typeof setTimeout> } | null = null;
  let frame: number | null = null;
  let disposed = false;

  const cancelFrame = (): void => {
    if (frame === null) return;
    cancel(frame);
    frame = null;
  };

  const clearActive = (key: string): void => {
    const timer = inFlightActive.get(key);
    if (timer === undefined) return;
    clearTimer(timer);
    inFlightActive.delete(key);
  };

  const clearBackground = (key?: string): void => {
    if (!inFlightBackground) return;
    if (key !== undefined && inFlightBackground.key !== key) return;
    clearTimer(inFlightBackground.timer);
    inFlightBackground = null;
  };

  const canAdmitBackground = (): boolean =>
    !disposed && inFlightActive.size === 0 && inFlightBackground === null && queue.size > 0;

  const scheduleNext = (): void => {
    if (!canAdmitBackground()) {
      if (queue.size === 0 || inFlightActive.size > 0 || inFlightBackground !== null) {
        cancelFrame();
      }
      return;
    }
    if (frame !== null) return;
    frame = schedule(() => {
      frame = null;
      if (!canAdmitBackground()) return;
      const next = queue.entries().next().value as [string, QueuedAttach] | undefined;
      if (!next) return;
      const [key, entry] = next;
      queue.delete(key);
      const timer = setTimer(() => {
        if (inFlightBackground?.key !== key) return;
        inFlightBackground = null;
        scheduleNext();
      }, backgroundFallbackMs);
      inFlightBackground = { key, timer };
      entry.attach();
    });
  };

  return {
    enqueue(key, priority, attach) {
      if (disposed) return () => {};
      const token = Symbol(key);
      queue.delete(key);

      if (priority === "active") {
        clearBackground(key);
        clearActive(key);
        cancelFrame();
        const timer = setTimer(() => {
          if (inFlightActive.get(key) !== timer) return;
          inFlightActive.delete(key);
          scheduleNext();
        }, activeFallbackMs);
        inFlightActive.set(key, timer);
        attach();
        return () => {
          if (inFlightActive.get(key) === timer) {
            clearActive(key);
            scheduleNext();
          }
        };
      }

      queue.set(key, { attach, token });
      scheduleNext();
      return () => {
        const queued = queue.get(key);
        if (queued?.token === token) queue.delete(key);
        if (inFlightBackground?.key === key) clearBackground(key);
        scheduleNext();
      };
    },
    markReady(key) {
      if (disposed) return;
      clearActive(key);
      clearBackground(key);
      scheduleNext();
    },
    dispose() {
      disposed = true;
      queue.clear();
      for (const timer of inFlightActive.values()) clearTimer(timer);
      inFlightActive.clear();
      clearBackground();
      cancelFrame();
    },
  };
}

let sharedScheduler: PtyTransportAttachScheduler | null = null;

export function schedulePtyTransportAttach(
  sessionId: string,
  priority: "active" | "background",
  attach: () => void,
): () => void {
  sharedScheduler ??= createPtyTransportAttachScheduler();
  return sharedScheduler.enqueue(sessionId, priority, attach);
}

export function markPtyTransportAttachReady(sessionId: string): void {
  sharedScheduler?.markReady(sessionId);
}
