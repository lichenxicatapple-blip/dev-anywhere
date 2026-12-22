import {
  useCallback,
  useLayoutEffect,
  useRef,
  useImperativeHandle,
  type Ref,
  type RefObject,
} from "react";
import type { RemoteDesktopClient } from "@/services/remote-desktop-client";
import { desktopModifiers } from "@/services/remote-desktop-input";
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
  CapsLock: 0xffe5,
  ...desktopModifiers,
};
export function desktopKeysym(key: string): number | undefined {
  if (Object.hasOwn(keysyms, key)) return keysyms[key];
  if (/^F([1-9]|1\d|2[0-4])$/u.test(key)) return 0xffbd + Number(key.slice(1));
  if (key.length === 1 && key.charCodeAt(0) >= 32 && key.charCodeAt(0) <= 255)
    return key.charCodeAt(0);
  return undefined;
}
const shortcuts: Record<string, number[]> = {
  "cmd-tab": [desktopModifiers.Meta, 0xff09],
  "cmd-space": [desktopModifiers.Meta, 32],
  "ctrl-up": [desktopModifiers.Control, 0xff52],
  escape: [0xff1b],
  "cmd-c": [desktopModifiers.Meta, 99],
  "cmd-v": [desktopModifiers.Meta, 118],
  "cmd-a": [desktopModifiers.Meta, 97],
  "cmd-w": [desktopModifiers.Meta, 119],
  "ctrl-cmd-q": [desktopModifiers.Control, desktopModifiers.Meta, 113],
};
const unit = (x: number) => Math.min(1, Math.max(0, x));
export function useDesktopSurface(
  ref: Ref<RemoteDesktopStageHandle>,
  frameRef: RefObject<HTMLDivElement | null>,
  proxyName: string,
  client: RemoteDesktopClient,
  canControl: boolean,
  onShortcutFeedback: (shortcut: DesktopShortcutAction) => void,
  keyboardRef?: RefObject<HTMLTextAreaElement | null>,
) {
  const release = useCallback(() => client.release(), [client]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    canvasRef.current = client.attach(frame);
    return () => {
      client.detach(frame);
      canvasRef.current = null;
    };
  }, [frameRef, client]);
  useLayoutEffect(() => {
    canvasRef.current?.setAttribute("aria-label", proxyName + " 远程桌面画面");
  }, [client, proxyName]);
  const pointer = useCallback(
    (x: number, y: number, buttons: number, wheel?: number, wheelX?: number) => {
      if (canControl)
        void client.send({
          kind: "pointer",
          x: unit(x),
          y: unit(y),
          buttons,
          ...(wheel ? { wheel } : {}),
          ...(wheelX ? { wheelX } : {}),
        });
    },
    [client, canControl],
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
  useImperativeHandle(
    ref,
    () => ({
      focusKeyboard: () => keyboardRef?.current?.focus({ preventScroll: true }),
      sendShortcut: triggerShortcut,
    }),
    [keyboardRef, triggerShortcut],
  );
  return { pointer, release, triggerShortcut, canvasRef };
}
