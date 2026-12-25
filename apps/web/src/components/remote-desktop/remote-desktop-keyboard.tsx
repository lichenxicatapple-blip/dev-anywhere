import { useEffect, useRef, type RefObject, type KeyboardEvent } from "react";
import type { RemoteDesktopClient } from "@/services/remote-desktop-client";
import { desktopModifiers } from "@/services/remote-desktop-input";
import { useDesktopKeyboardLock } from "./use-desktop-keyboard-lock";
import { desktopKeysym } from "./use-desktop-surface";

// A browser IME may report Process/229 (or punctuation from the active
// layout) even for a command. Resolve those chords from the physical key.
const modifiers = [
  ["Meta", "metaKey", desktopModifiers.Meta],
  ["Control", "ctrlKey", desktopModifiers.Control],
  ["Alt", "altKey", desktopModifiers.Alt],
  ["Shift", "shiftKey", desktopModifiers.Shift],
] as const;

const punctuation: Record<string, string> = {
  Backquote: "\x60~",
  Minus: "-_",
  Equal: "=+",
  BracketLeft: "[{",
  BracketRight: "]}",
  Backslash: "\\|",
  Semicolon: ";:",
  Quote: "'\"",
  Comma: ",<",
  Period: ".>",
  Slash: "/?",
  Space: "  ",
  IntlBackslash: "\\|",
};

function commandKeysym(code: string, shifted: boolean) {
  if (/^Key[A-Z]$/u.test(code)) return code.charCodeAt(3) + (shifted ? 0 : 32);
  if (/^Digit[0-9]$/u.test(code))
    return shifted ? ")!@#$%^&*(".charCodeAt(Number(code[5])) : code.charCodeAt(5);
  if (Object.hasOwn(punctuation, code)) return punctuation[code].charCodeAt(shifted ? 1 : 0);
  return desktopKeysym(code === "NumpadEnter" ? "Enter" : code);
}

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
  release,
}: {
  keyboardRef: RefObject<HTMLTextAreaElement | null>;
  client: RemoteDesktopClient;
  fullscreen: boolean;
  onExitFullscreen: () => void;
  release: () => void;
}) {
  const locked = useDesktopKeyboardLock(fullscreen, keyboardRef);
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
    };
  }, [keyboardRef]);

  function releaseModifiers() {
    for (const [code, keysym] of pressed.current) {
      if (keysym >= 0xffe1 && keysym <= 0xffee) {
        pressed.current.delete(code);
        void client.send({ kind: "key", keysym, down: false });
      }
    }
  }

  function key(e: KeyboardEvent<HTMLTextAreaElement>, down: boolean) {
    const id = (e.code || e.key).replace(/^(Shift|Alt|Meta|Control)(Left|Right)$/u, "$1");
    const modifier = modifiers.find(([name]) => name === id);
    const keys = pressed.current;
    e.stopPropagation();
    if (!down) {
      const keysym = keys.get(id);
      if (keysym === undefined) return;
      keys.delete(id);
      void client.send({ kind: "key", keysym, down: false });
      return;
    }
    discardInput.current = false;
    const command = e.metaKey || e.ctrlKey;
    if (
      composing.current ||
      (!command && (e.nativeEvent.isComposing || e.keyCode === 229 || e.key === "Process"))
    )
      return;
    echo.current = null;
    if ((!command && e.key === "Dead") || e.key === "AltGraph" || e.getModifierState("AltGraph")) {
      releaseModifiers();
      return;
    }
    if (fullscreen && (e.code === "Escape" || e.key === "Escape")) {
      e.preventDefault();
      if (!locked.current) {
        onExitFullscreen();
        return;
      }
      if (e.repeat) return;
    }
    const apple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
    // Wait for the chord on a Mac controlling Windows. Sending a lone Win
    // down/up before a locally handled paste would open the Start menu.
    if (apple && client.windows && id === "Meta") {
      e.preventDefault();
      return;
    }
    const plainModifier =
      !e.altKey && !e.shiftKey && (apple ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
    if (plainModifier && (e.code === "KeyV" || (!e.code && e.key.toLowerCase() === "v"))) {
      if (client.acceptsLocalPaste) {
        releaseModifiers();
        return; // Let the trusted native paste event deliver text.
      }
      if (!apple || client.windows) {
        e.preventDefault();
        releaseModifiers();
        void client.send({
          kind: "shortcut",
          keys: [client.windows ? desktopModifiers.Control : desktopModifiers.Meta, 118],
        });
        return;
      }
    }
    const keysym =
      keys.get(id) ??
      modifier?.[2] ??
      (command ? commandKeysym(e.code, e.shiftKey) : undefined) ??
      desktopKeysym(e.key);
    if (keysym === undefined || (keysym > 126 && keysym < 256)) {
      releaseModifiers();
      return;
    }
    e.preventDefault();
    if (!modifier) {
      // Native paste releases our modifiers. Reconcile them on the next
      // chord even if the browser never delivered the initial keydown.
      for (const [name, flag, symbol] of modifiers) {
        if (keys.has(name) === e[flag]) continue;
        if (e[flag]) keys.set(name, symbol);
        else keys.delete(name);
        void client.send({ kind: "key", keysym: symbol, down: e[flag] });
      }
    }
    void client.send({ kind: "key", keysym, down: true });
    if (e.metaKey && !modifier) {
      // macOS frequently suppresses the main keyup under Command. Keep
      // Command itself held (e.g. for a click), pairing only the main key.
      keys.delete(id);
      void client.send({ kind: "key", keysym, down: false });
    } else keys.set(id, keysym);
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
      }}
      onBlur={(e) => {
        discardInput.current = true;
        pressed.current.clear();
        composing.current = false;
        echo.current = null;
        e.currentTarget.value = "";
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
