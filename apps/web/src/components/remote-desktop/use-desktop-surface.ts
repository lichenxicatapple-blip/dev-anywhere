import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  type Ref,
  type RefObject,
} from "react";
import type { RemoteDesktopClient } from "@/services/remote-desktop-client";
import type { DesktopShortcutAction } from "./remote-desktop-toolbar";
import type { RemoteDesktopStageHandle } from "./remote-desktop-stage";

const keysyms: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Delete: 0xffff,
  Insert: 0xff63,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Shift: 0xffe1,
  Control: 0xffe3,
  CapsLock: 0xffe5,
  Meta: 0xffe7,
  Alt: 0xffe9,
};
export function desktopKeysym(key: string): number | undefined {
  if (Object.hasOwn(keysyms, key)) return keysyms[key];
  if (/^F([1-9]|1\d|2[0-4])$/u.test(key)) return 0xffbd + Number(key.slice(1));
  if (key.length === 1 && key.charCodeAt(0) >= 32 && key.charCodeAt(0) <= 255)
    return key.charCodeAt(0);
  return undefined;
}
const shortcuts: Record<string, number[]> = {
  "cmd-tab": [0xffe7, 0xff09],
  "cmd-space": [0xffe7, 32],
  "ctrl-up": [0xffe3, 0xff52],
  escape: [0xff1b],
  "cmd-c": [0xffe7, 99],
  "cmd-v": [0xffe7, 118],
  "cmd-a": [0xffe7, 97],
  "cmd-w": [0xffe7, 119],
  "ctrl-cmd-q": [0xffe3, 0xffe7, 113],
  "cmd-opt-esc": [0xffe7, 0xffe9, 0xff1b],
};
const unit = (x: number) => Math.min(1, Math.max(0, x));
export function useDesktopSurface(
  ref: Ref<RemoteDesktopStageHandle>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
  client: RemoteDesktopClient,
  canControl: boolean,
  onShortcutFeedback: (shortcut: DesktopShortcutAction) => void,
  onTextFeedback: () => void,
) {
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef<(() => void) | undefined>(undefined);
  const last = useRef(-Infinity);
  const stopMove = useCallback(() => {
    clearTimeout(pending.current);
    pending.current = undefined;
    latest.current = undefined;
  }, []);
  const release = useCallback(() => {
    stopMove();
    client.release();
  }, [client, stopMove]);
  useEffect(() => {
    if (canvasRef.current) return client.attach(canvasRef.current);
  }, [canvasRef, client]);
  useEffect(() => {
    if (!canControl) stopMove();
    window.addEventListener("blur", stopMove);
    return () => {
      stopMove();
      window.removeEventListener("blur", stopMove);
    };
  }, [canControl, stopMove]);
  const pointer = useCallback(
    (x: number, y: number, buttons: number, move = false, wheel?: 1 | -1) => {
      if (!canControl) return;
      const send = () => {
        last.current = performance.now();
        void client.send({ kind: "pointer", x: unit(x), y: unit(y), buttons, wheel });
      };
      // Coalesce movement only. A click or release carries its own final coordinates.
      if (move) {
        latest.current = send;
        pending.current ??= setTimeout(
          () => {
            pending.current = undefined;
            latest.current?.();
            latest.current = undefined;
          },
          Math.max(0, 16 - (performance.now() - last.current)),
        );
      } else {
        stopMove();
        send();
      }
    },
    [client, canControl, stopMove],
  );
  const triggerShortcut = useCallback(
    (shortcut: DesktopShortcutAction) => {
      const keys = shortcuts[shortcut.id];
      if (canControl && keys)
        void client.send({ kind: "shortcut", keys }).then((ok) => {
          if (ok) onShortcutFeedback(shortcut);
        });
    },
    [canControl, client, onShortcutFeedback],
  );
  const injectText = useCallback(
    (text: string) => {
      if (canControl)
        void client.text(text, true).then((ok) => {
          if (ok) onTextFeedback();
        });
    },
    [canControl, client, onTextFeedback],
  );
  useImperativeHandle(
    ref,
    () => ({
      focusCanvas: () => canvasRef.current?.focus({ preventScroll: true }),
      sendShortcut: triggerShortcut,
      sendText: injectText,
    }),
    [canvasRef, injectText, triggerShortcut],
  );
  return { pointer, release, triggerShortcut, injectText };
}
