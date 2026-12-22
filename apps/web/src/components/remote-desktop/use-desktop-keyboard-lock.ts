import { useEffect, useRef, type RefObject } from "react";

interface KeyboardLock {
  lock(keys: string[]): Promise<void>;
  unlock(): void;
}

// This hook lives on the controlling keyboard only. CSS fullscreen and
// browsers that deny the request keep the ordinary Escape-to-exit behavior.
export function useDesktopKeyboardLock(
  fullscreen: boolean,
  keyboardRef: RefObject<HTMLTextAreaElement | null>,
) {
  const locked = useRef(false);
  useEffect(() => {
    const api = (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard;
    const el = keyboardRef.current;
    if (!fullscreen || !el || !api?.lock || !api.unlock) return;

    let pending = false;
    let revision = 0;
    let focused = document.hasFocus();
    const unlock = () => {
      if (!pending && !locked.current) return;
      revision++;
      pending = locked.current = false;
      try {
        api.unlock();
      } catch {
        // The browser may already have released it on fullscreen exit.
      }
    };
    const update = () => {
      if (
        !focused ||
        document.hidden ||
        document.activeElement !== el ||
        !document.fullscreenElement?.contains(el)
      ) {
        unlock();
        return;
      }
      if (pending || locked.current) return;
      const request = ++revision;
      pending = true;
      try {
        void api.lock(["KeyW", "KeyT", "KeyN", "KeyR", "KeyL", "Escape"]).then(
          () => {
            if (revision !== request) return;
            pending = false;
            locked.current = true;
          },
          () => {
            if (revision === request) pending = false;
          },
        );
      } catch {
        pending = false;
      }
    };
    const blur = () => {
      focused = false;
      unlock();
    };
    const focus = () => {
      focused = true;
      update();
    };
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    window.addEventListener("pagehide", unlock);
    document.addEventListener("fullscreenchange", update);
    document.addEventListener("visibilitychange", update);
    el.addEventListener("focus", focus);
    el.addEventListener("blur", unlock);
    update();
    return () => {
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
      window.removeEventListener("pagehide", unlock);
      document.removeEventListener("fullscreenchange", update);
      document.removeEventListener("visibilitychange", update);
      el.removeEventListener("focus", focus);
      el.removeEventListener("blur", unlock);
      unlock();
    };
  }, [fullscreen, keyboardRef]);
  return locked;
}
