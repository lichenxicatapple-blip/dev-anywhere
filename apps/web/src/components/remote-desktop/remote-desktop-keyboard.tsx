import { useEffect, useRef, type RefObject, type KeyboardEvent } from "react";
import type { RemoteDesktopClient } from "@/services/remote-desktop-client";
import { desktopKeysym } from "./use-desktop-surface";

function place(el: HTMLTextAreaElement, x: number, y: number) {
  const vv = window.visualViewport;
  const left = vv?.offsetLeft ?? 0,
    top = vv?.offsetTop ?? 0;
  el.style.left = Math.max(left, Math.min(left + (vv?.width ?? innerWidth) - 2, x)) + "px";
  el.style.top = Math.max(top, Math.min(top + (vv?.height ?? innerHeight) - 20, y)) + "px";
}

export function focusDesktopKeyboard(el: HTMLTextAreaElement | null, x: number, y: number) {
  if (!el || el.disabled) return;
  place(el, x, y);
  el.focus({ preventScroll: true });
}

// Only physical keys and shortcuts travel as keysyms. The host IME owns the
// editing value until it commits. Its trailing input belongs to that edit only.
export function RemoteDesktopKeyboard({
  keyboardRef,
  client,
  fullscreen,
  onExitFullscreen,
  onFocusChange,
  release,
}: {
  keyboardRef: RefObject<HTMLTextAreaElement | null>;
  client: RemoteDesktopClient;
  fullscreen: boolean;
  onExitFullscreen: () => void;
  onFocusChange: (value: boolean) => void;
  release: () => void;
}) {
  const pressed = useRef(new Map<string, number>());
  const composing = useRef(false);
  const discardInput = useRef(false);
  const echo = useRef<string | null>(null);
  useEffect(() => {
    const el = keyboardRef.current;
    if (!el) return;
    const keys = pressed.current;
    const fit = () => place(el, parseFloat(el.style.left) || 0, parseFloat(el.style.top) || 0);
    const clear = () => {
      discardInput.current = true;
      composing.current = false;
      echo.current = null;
      keys.clear();
      el.value = "";
    };
    window.addEventListener("blur", clear);
    window.addEventListener("resize", fit);
    window.visualViewport?.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("blur", clear);
      window.removeEventListener("resize", fit);
      window.visualViewport?.removeEventListener("resize", fit);
      clear();
      onFocusChange(false);
    };
  }, [keyboardRef, onFocusChange]);

  function releaseModifiers() {
    for (const [code, keysym] of pressed.current) {
      if (keysym >= 0xffe1 && keysym <= 0xffea) {
        pressed.current.delete(code);
        void client.send({ kind: "key", keysym, down: false });
      }
    }
  }

  function key(e: KeyboardEvent<HTMLTextAreaElement>, down: boolean) {
    const id = e.code || e.key;
    const keys = pressed.current;
    e.stopPropagation();
    if (!down) {
      const keysym = keys.get(id);
      if (keysym === undefined) return;
      keys.delete(id);
      void client.send({ kind: "key", keysym, down: false });
      if (e.key === "Meta" && keys.size) {
        keys.clear();
        release();
      }
      return;
    }
    discardInput.current = false;
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.key === "Process")
      return;
    echo.current = null;
    if (e.key === "Dead" || e.key === "AltGraph" || e.getModifierState("AltGraph")) {
      releaseModifiers();
      return;
    }
    if (fullscreen && e.key === "Escape") {
      e.preventDefault();
      onExitFullscreen();
      return;
    }
    const apple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
    const plainModifier =
      !e.altKey && !e.shiftKey && (apple ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
    if (plainModifier && (e.code === "KeyV" || e.key.toLowerCase() === "v")) {
      if (client.acceptsLocalPaste) {
        releaseModifiers();
        return; // Let the trusted native paste event deliver text.
      }
      if (!apple) {
        e.preventDefault();
        releaseModifiers();
        void client.send({ kind: "shortcut", keys: [0xffe7, 118] });
        return;
      }
    }
    // The modifier may have been held before the surface gained focus, or
    // released above to let a previous native paste use the local clipboard.
    if (
      apple &&
      plainModifier &&
      (e.code === "KeyV" || e.code === "KeyC") &&
      ![...keys.values()].some((k) => k === 0xffe7 || k === 0xffe8)
    ) {
      e.preventDefault();
      if (!e.repeat)
        void client.send({ kind: "shortcut", keys: [0xffe7, e.code === "KeyC" ? 99 : 118] });
      return;
    }
    const keysym = keys.get(id) ?? desktopKeysym(e.key);
    if (keysym === undefined || (e.key.length === 1 && keysym > 126)) {
      releaseModifiers();
      return;
    }
    e.preventDefault();
    keys.set(id, keysym);
    void client.send({ kind: "key", keysym, down: true });
  }
  return (
    <textarea
      data-slot="remote-desktop-keyboard-proxy"
      ref={keyboardRef}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      aria-label="远程桌面键盘"
      className="pointer-events-none fixed left-0 top-0 h-5 w-px resize-none overflow-hidden border-0 p-0 text-base opacity-0"
      onFocus={() => {
        discardInput.current = false;
        onFocusChange(true);
      }}
      onBlur={(e) => {
        discardInput.current = true;
        pressed.current.clear();
        composing.current = false;
        echo.current = null;
        e.currentTarget.value = "";
        onFocusChange(false);
        release();
      }}
      onKeyDown={(e) => key(e, true)}
      onKeyUp={(e) => key(e, false)}
      onCompositionStart={() => {
        discardInput.current = false;
        echo.current = null;
        composing.current = true;
        releaseModifiers();
      }}
      onCompositionEnd={(e) => {
        if (!composing.current) return;
        composing.current = false;
        e.currentTarget.value = "";
        echo.current = e.data || null;
        if (e.data) client.commitText(e.data);
      }}
      onInput={(e) => {
        const native = e.nativeEvent as InputEvent;
        if (composing.current || native.isComposing) return;
        const value = e.currentTarget.value;
        e.currentTarget.value = "";
        const last = echo.current;
        echo.current = null;
        if (
          discardInput.current ||
          native.inputType === "insertFromPaste" ||
          !value ||
          (last && (value === last || native.data === last))
        )
          return;
        client.commitText(value);
      }}
      onPaste={(e) => {
        e.preventDefault();
        e.stopPropagation();
        echo.current = null;
        if (!client.acceptsLocalPaste || composing.current) return;
        releaseModifiers();
        client.paste(e.clipboardData.getData("text/plain"));
      }}
    />
  );
}
