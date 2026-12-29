import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type FormEvent as ReactFormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronRight,
  CircleHelp,
  Command,
  Eye,
  Hand,
  Keyboard,
  MousePointer2,
  Power,
  SlidersHorizontal,
  X,
  ZoomOut,
} from "lucide-react";
import { toast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useVisualViewportInsets } from "@/hooks/use-visual-viewport";
import { cn } from "@/lib/utils";
import type {
  RemoteDesktopQuality,
  RemoteDesktopSession,
  RemoteDesktopTouchMode,
} from "@/stores/remote-desktop-store";
import type { RemoteDesktopClient } from "@/services/remote-desktop-client";
import { desktopModifiers } from "@/services/remote-desktop-input";
import { desktopKeysym, useDesktopSurface } from "./use-desktop-surface";
import {
  desktopShortcuts,
  DESKTOP_QUALITY_OPTIONS,
  DesktopClipboardSwitch,
  DesktopDisplaySelector,
  type DesktopShortcutAction,
} from "./remote-desktop-toolbar";
import {
  RemoteDesktopConnectionOverlay,
  RemoteDesktopErrorOverlay,
} from "./remote-desktop-connection-overlay";
import type { RemoteDesktopStageHandle } from "./remote-desktop-stage";

const MIN_ZOOM = 1;
const MAX_ZOOM = 3.5;
const TAP_MAX_DURATION_MS = 280;
const TAP_MAX_DISTANCE_PX = 12;
const TRACKPAD_MOVE_START_PX = 6;
const DOUBLE_TAP_DRAG_WINDOW_MS = 220;
const DOUBLE_TAP_MAX_SEPARATION_PX = 20;
const HOLD_TO_DRAG_MS = 520;
const DOUBLE_TAP_DRAG_DISTANCE_PX = 6;
const DIRECT_DRAG_DISTANCE_PX = 8;
const LONG_PRESS_RIGHT_CLICK_MS = 460;
const CURSOR_TIP_INSET_PX = 2;
// Leading space sentinel allows reliable Backspace detection on Android/iOS soft keyboards
// (where keydown frequently reports key="Unidentified" / keyCode=229).
const KEYBOARD_PROXY_SENTINEL = " ";

const FULLWIDTH_SHORTCUT_KEYS: Readonly<Record<string, string>> = {
  "，": ",",
  "。": ".",
  "、": "/",
  "；": ";",
  "：": ":",
  "【": "[",
  "】": "]",
  "「": "[",
  "」": "]",
  "『": "[",
  "』": "]",
  "（": "(",
  "）": ")",
  "—": "-",
  "·": "`",
  "《": "<",
  "》": ">",
  "？": "?",
  "！": "!",
  "\u201c": '"',
  "\u201d": '"',
  "\u2018": "'",
  "\u2019": "'",
  "￥": "$",
};

const SHIFTED_PUNCTUATION: Readonly<Record<string, string>> = {
  "`": "~",
  "-": "_",
  "=": "+",
  "[": "{",
  "]": "}",
  "\\": "|",
  ";": ":",
  "'": '"',
  ",": "<",
  ".": ">",
  "/": "?",
};

function resolveMobileChordKey(rawKey: string, shifted: boolean, windows: boolean): string {
  const key = FULLWIDTH_SHORTCUT_KEYS[rawKey] ?? rawKey;
  if (key.length !== 1) return key;
  if ((key >= "a" && key <= "z") || (key >= "A" && key <= "Z")) {
    return shifted ? key.toUpperCase() : key.toLowerCase();
  }
  if (!shifted) return key;
  if (!windows && key >= "0" && key <= "9") {
    return ")!@#$%^&*("[Number(key)] ?? key;
  }
  return SHIFTED_PUNCTUATION[key] ?? key;
}

const TRACKPAD_GESTURE_GUIDE: ReadonlyArray<{ gesture: string; action: string }> = [
  { gesture: "单指滑动", action: "移动光标" },
  { gesture: "单指轻点", action: "左键点击" },
  { gesture: "长按或双击按住再滑动", action: "拖拽" },
  { gesture: "双指轻点", action: "右键菜单" },
  { gesture: "双指滑动", action: "滚动页面" },
  { gesture: "双指捏合", action: "缩放画面" },
];

const DIRECT_GESTURE_GUIDE: ReadonlyArray<{ gesture: string; action: string }> = [
  { gesture: "单指轻点", action: "直接点击" },
  { gesture: "单指滑动", action: "拖拽，放大后平移画面" },
  { gesture: "放大后长按再滑动", action: "拖拽" },
  { gesture: "双指轻点或未放大时长按", action: "右键菜单" },
  { gesture: "双指滑动", action: "滚动页面" },
  { gesture: "双指捏合", action: "缩放画面" },
];

interface RemoteDesktopMobileStageProps {
  client: RemoteDesktopClient;
  proxyName: string;
  session: RemoteDesktopSession;
  landscape: boolean;
  moreSheetOpen: boolean;
  onMoreSheetOpenChange: (open: boolean) => void;
  onBack: () => void;
  onTouchModeChange: (mode: RemoteDesktopTouchMode) => void;
  onQualityChange: (quality: RemoteDesktopQuality) => void;
  onClaimControl: () => void;
  onRetryConnection: () => void;
  onDisconnect: () => void;
  onShortcutFeedback: (shortcut: DesktopShortcutAction) => void;
}

interface ViewTransform {
  scale: number;
  tx: number;
  ty: number;
}

type Position = { x: number; y: number };

interface SingleGesture {
  kind: "single";
  phase: "pending" | "moving" | "dragging" | "rightClick";
  startedAt: number;
  start: Position;
  last: Position;
  startLogical: Position | null;
  tapDrag: boolean;
  zoomed: boolean;
}

interface TwoFingerGesture {
  kind: "two";
  phase: "undecided" | "pinch" | "scroll";
  startedAt: number;
  start: Position;
  last: Position;
  distance: number;
  scale: number;
  canTap: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function touchDistance(a: React.Touch, b: React.Touch): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

function midpoint(a: React.Touch, b: React.Touch): Position {
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

export const RemoteDesktopMobileStage = forwardRef<
  RemoteDesktopStageHandle,
  RemoteDesktopMobileStageProps
>(function RemoteDesktopMobileStage(
  {
    client,
    proxyName,
    session,
    landscape,
    moreSheetOpen,
    onMoreSheetOpenChange,
    onBack,
    onTouchModeChange,
    onQualityChange,
    onClaimControl,
    onRetryConnection,
    onDisconnect,
    onShortcutFeedback,
  },
  ref,
) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const keyboardProxyRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const abortedModifierCompositionRef = useRef(false);
  const suppressBlurCloseRef = useRef(false);
  const lastHandledKeyTsRef = useRef(0);

  const { layoutBottomInset } = useVisualViewportInsets();

  const { width: DESKTOP_LOGICAL_WIDTH, height: DESKTOP_LOGICAL_HEIGHT } = session.resolution;
  const cursorRef = useRef({ x: 0.5, y: 0.5, pressed: false });
  const cursorElement = useRef<SVGSVGElement>(null);
  const transformRef = useRef<ViewTransform>({ scale: 1, tx: 0, ty: 0 });

  const [zoomLabel, setZoomLabel] = useState(1);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const windows = session.platform === "win32";
  const [stickyShift, setStickyShift] = useState(false);
  const [stickyCmd, setStickyCmd] = useState(false);
  const [stickyCtrl, setStickyCtrl] = useState(false);
  const [stickyAlt, setStickyAlt] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [landscapeMenuOpen, setLandscapeMenuOpen] = useState(false);
  const [moreSheetView, setMoreSheetView] = useState<"main" | "guide">("main");

  const canControl = session.status === "streaming" && session.controlMode === "controlling";
  const connecting = session.status === "reconnecting" && !session.transport;
  const isTrackpad = session.touchMode === "trackpad";

  const { pointer, triggerShortcut, release, canvasRef } = useDesktopSurface(
    ref,
    frameRef,
    proxyName,
    client,
    canControl,
    onShortcutFeedback,
  );
  const showCursor = useCallback(() => {
    const el = cursorElement.current,
      pos = cursorRef.current;
    if (el) {
      el.style.left = `${pos.x * 100}%`;
      el.style.top = `${pos.y * 100}%`;
      el.dataset.pressed = String(pos.pressed);
      if (isTrackpad) {
        const zoom = Math.max(MIN_ZOOM, transformRef.current.scale);
        const cursorScale = (pos.pressed ? 1.18 : 1) / zoom;
        el.style.transformOrigin = `${CURSOR_TIP_INSET_PX}px ${CURSOR_TIP_INSET_PX}px`;
        el.style.transform = `translate(-${CURSOR_TIP_INSET_PX}px, -${CURSOR_TIP_INSET_PX}px) scale(${cursorScale})`;
      } else {
        el.style.transformOrigin = "";
        el.style.transform = "";
      }
    }
  }, [isTrackpad]);
  // Direct DOM transform write — 0 React re-renders during 1:1 pinch/pan/cursor-follow
  const applyTransform = useCallback(
    (next: ViewTransform, syncLabel = false) => {
      const viewport = viewportRef.current;
      const frame = frameRef.current;
      if (!viewport || !frame) return;
      const scale = clamp(next.scale, MIN_ZOOM, MAX_ZOOM);
      const vpRect = viewport.getBoundingClientRect();
      const baseW = frame.offsetWidth || vpRect.width;
      const baseH = frame.offsetHeight || vpRect.height;
      const maxTx = Math.max(0, (baseW * scale - vpRect.width) / 2);
      const maxTy = Math.max(0, (baseH * scale - vpRect.height) / 2);
      const tx = scale <= 1.01 ? 0 : clamp(next.tx, -maxTx, maxTx);
      const ty = scale <= 1.01 ? 0 : clamp(next.ty, -maxTy, maxTy);
      transformRef.current = { scale, tx, ty };
      frame.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
      showCursor();
      if (syncLabel) {
        setZoomLabel(Math.round(scale * 10) / 10);
      }
    },
    [showCursor],
  );

  const resetZoom = useCallback(() => {
    const frame = frameRef.current;
    if (frame) {
      frame.style.transition = "transform 200ms cubic-bezier(0.23, 1, 0.32, 1)";
      window.setTimeout(() => {
        if (frameRef.current) frameRef.current.style.transition = "";
      }, 210);
    }
    applyTransform({ scale: 1, tx: 0, ty: 0 }, true);
  }, [applyTransform]);

  // Keep zoomed viewport smoothly tracking the virtual cursor near visible edges
  const followCursorInViewport = useCallback(
    (logicalX: number, logicalY: number) => {
      const { scale, tx, ty } = transformRef.current;
      if (scale <= 1.02) return;
      const viewport = viewportRef.current;
      const frame = frameRef.current;
      if (!viewport || !frame) return;
      const vpW = viewport.clientWidth;
      const vpH = viewport.clientHeight;
      const baseW = frame.offsetWidth;
      const baseH = frame.offsetHeight;
      if (vpW <= 0 || vpH <= 0 || baseW <= 0 || baseH <= 0) return;

      const cursorRelX = (logicalX - 0.5) * baseW * scale + tx;
      const cursorRelY = (logicalY - 0.5) * baseH * scale + ty;
      const marginX = vpW * 0.36;
      const marginY = vpH * 0.34;
      let nextTx = tx;
      let nextTy = ty;
      if (cursorRelX > marginX) nextTx -= cursorRelX - marginX;
      else if (cursorRelX < -marginX) nextTx -= cursorRelX + marginX;
      if (cursorRelY > marginY) nextTy -= cursorRelY - marginY;
      else if (cursorRelY < -marginY) nextTy -= cursorRelY + marginY;
      if (nextTx !== tx || nextTy !== ty) {
        applyTransform({ scale, tx: nextTx, ty: nextTy });
      }
    },
    [applyTransform],
  );

  function click(x: number, y: number, mask: number) {
    Object.assign(cursorRef.current, { x, y, pressed: false });
    showCursor();
    pointer(x, y, mask);
    pointer(x, y, 0);
  }
  const performLeftClickAt = (x: number, y: number) => click(x, y, 1);
  const performRightClickAt = (x: number, y: number) => click(x, y, 4);
  function setDrag(pressed: boolean) {
    const cursor = cursorRef.current;
    cursor.pressed = pressed;
    showCursor();
    pointer(cursor.x, cursor.y, pressed ? 1 : 0);
  }

  // Relative cursor motion with natural pointer acceleration (dampened 1:1 with zoom scale)
  const moveVirtualCursorBy = useCallback(
    (dx: number, dy: number, surfaceWidth: number) => {
      const speed = Math.hypot(dx, dy);
      const gain = speed < 2 ? 0.85 : speed < 4 ? 1.15 : speed < 14 ? 1.65 : 2.35;
      const scaleFactor = gain / Math.max(surfaceWidth, 240);
      const zoomDamping = 1 / Math.max(1, transformRef.current.scale);
      const cursor = cursorRef.current;
      const nextX = clamp(cursor.x + dx * scaleFactor * zoomDamping, 0, 1);
      const nextY = clamp(
        cursor.y +
          dy * scaleFactor * zoomDamping * (DESKTOP_LOGICAL_WIDTH / DESKTOP_LOGICAL_HEIGHT),
        0,
        1,
      );
      cursor.x = nextX;
      cursor.y = nextY;
      showCursor();
      pointer(nextX, nextY, cursor.pressed ? 1 : 0);
      followCursorInViewport(nextX, nextY);
    },
    [followCursorInViewport, showCursor, pointer, DESKTOP_LOGICAL_WIDTH, DESKTOP_LOGICAL_HEIGHT],
  );

  const gesture = useRef<SingleGesture | TwoFingerGesture | null>(null);
  const lastTapRef = useRef<{ at: number; point: Position } | null>(null);
  const holdTimer = useRef<number | undefined>(undefined);

  function clearHold() {
    window.clearTimeout(holdTimer.current);
    holdTimer.current = undefined;
  }

  function clientPointToLogical(clientX: number, clientY: number, clip = false): Position | null {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const x = (clientX - rect.left) / rect.width;
    const y = (clientY - rect.top) / rect.height;
    if (!clip && (x < 0 || y < 0 || x > 1 || y > 1)) return null;
    return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
  }

  useEffect(() => {
    showCursor();
    const cursor = cursorRef.current;
    function resetGesture() {
      clearHold();
      gesture.current = null;
      lastTapRef.current = null;
      cursor.pressed = false;
      showCursor();
    }
    // The page already sends all-up on blur. Do not let a pending hold
    // press the button again when a tab or the keyboard takes focus.
    window.addEventListener("blur", resetGesture);
    return () => {
      window.removeEventListener("blur", resetGesture);
      if (cursor.pressed) release();
      resetGesture();
    };
  }, [
    canControl,
    isTrackpad,
    landscape,
    session.activeDisplayId,
    session.locked,
    release,
    showCursor,
  ]);

  useEffect(() => {
    applyTransform(transformRef.current, true);
  }, [DESKTOP_LOGICAL_WIDTH, DESKTOP_LOGICAL_HEIGHT, applyTransform, landscape]);

  function cancelGesture() {
    clearHold();
    lastTapRef.current = null;
    gesture.current = null;
    if (cursorRef.current.pressed) setDrag(false);
  }

  function startDrag(g: SingleGesture, vibrate = false) {
    if (!isTrackpad) {
      if (!g.startLogical) return;
      Object.assign(cursorRef.current, g.startLogical);
    }
    g.phase = "dragging";
    setDrag(true);
    if (vibrate) {
      try {
        navigator.vibrate?.(10);
      } catch {
        // Haptics are optional in embedded browsers.
      }
    }
  }

  function handleViewportTouchStart(event: ReactTouchEvent<HTMLDivElement>) {
    if (!canControl) return;
    if (landscapeMenuOpen) setLandscapeMenuOpen(false);
    clearHold();
    const touches = event.touches;
    const startedAt = Date.now();
    const a = touches[0]!;
    const prevTap = lastTapRef.current;
    const tapDrag =
      isTrackpad &&
      prevTap !== null &&
      startedAt - prevTap.at <= DOUBLE_TAP_DRAG_WINDOW_MS &&
      Math.hypot(a.clientX - prevTap.point.x, a.clientY - prevTap.point.y) <=
        DOUBLE_TAP_MAX_SEPARATION_PX;
    lastTapRef.current = null;
    const prev = gesture.current;
    if (touches.length === 2) {
      // Do not turn an interrupted drag or long-press click into a second click.
      if (prev?.phase === "rightClick") {
        cancelGesture();
        return;
      }
      const earlySecondFinger = prev?.kind === "single" && startedAt - prev.startedAt <= 90;
      if (cursorRef.current.pressed) {
        setDrag(false);
        if (!earlySecondFinger) {
          gesture.current = null;
          return;
        }
      }
      const b = touches[1]!;
      const start = midpoint(a, b);
      gesture.current = {
        kind: "two",
        phase: "undecided",
        startedAt,
        start,
        last: start,
        distance: Math.max(1, touchDistance(a, b)),
        scale: transformRef.current.scale,
        canTap: !earlySecondFinger || prev?.phase === "pending",
      };
      return;
    }
    if (touches.length !== 1) {
      cancelGesture();
      return;
    }
    const start = { x: a.clientX, y: a.clientY };
    const zoomed = transformRef.current.scale > 1.02;
    const g: SingleGesture = {
      kind: "single",
      phase: "pending",
      startedAt,
      start,
      last: start,
      startLogical: isTrackpad ? null : clientPointToLogical(start.x, start.y),
      tapDrag,
      zoomed,
    };
    gesture.current = g;
    if (!isTrackpad && !g.startLogical) return;
    const holdToDrag = isTrackpad || zoomed;
    holdTimer.current = window.setTimeout(
      () => {
        holdTimer.current = undefined;
        if (gesture.current !== g || g.phase !== "pending") return;
        if (holdToDrag) startDrag(g, true);
        else if (g.startLogical) {
          g.phase = "rightClick";
          performRightClickAt(g.startLogical.x, g.startLogical.y);
        }
      },
      holdToDrag ? HOLD_TO_DRAG_MS : LONG_PRESS_RIGHT_CLICK_MS,
    );
  }

  function moveTwoFingers(g: TwoFingerGesture, a: React.Touch, b: React.Touch) {
    const mid = midpoint(a, b);
    const distance = touchDistance(a, b);
    const ratio = distance / g.distance;
    const deciding = g.phase === "undecided";
    if (deciding) {
      const travel = Math.hypot(mid.x - g.start.x, mid.y - g.start.y);
      const spread = Math.abs(distance - g.distance);
      // A few pixels of jitter between close fingers can be a large ratio,
      // whereas a one-thumb anchored pinch translates the midpoint by spread/2.
      if (spread > 16 && Math.abs(ratio - 1) > 0.12 && spread > travel * 0.9) {
        g.phase = "pinch";
      } else if (travel > 10 && spread <= Math.max(12, travel * 0.75)) {
        g.phase = "scroll";
      } else {
        if (spread > TAP_MAX_DISTANCE_PX) g.canTap = false;
        return;
      }
    }
    // Keep last at the starting midpoint until the gesture is decided.
    const dx = mid.x - g.last.x;
    const dy = mid.y - g.last.y;
    g.last = mid;
    if (g.phase === "pinch") {
      applyTransform({
        scale: g.scale * ratio,
        tx: transformRef.current.tx + dx,
        ty: transformRef.current.ty + dy,
      });
    } else {
      const point = isTrackpad
        ? cursorRef.current
        : (clientPointToLogical(mid.x, mid.y) ?? { x: 0.5, y: 0.5 });
      // Finger motion is content motion, opposite to a DOM WheelEvent.
      pointer(point.x, point.y, 0, {
        dx: client.preciseScroll ? -dx : 0,
        dy: -dy,
        start: deciding,
      });
    }
  }

  function moveSingleFinger(g: SingleGesture, touch: React.Touch) {
    if (g.phase === "rightClick") return;
    const x = touch.clientX;
    const y = touch.clientY;
    const dx = x - g.last.x;
    const dy = y - g.last.y;
    if (!dx && !dy) return;
    if (g.phase === "pending") {
      const distance = Math.hypot(x - g.start.x, y - g.start.y);
      const threshold = !isTrackpad
        ? DIRECT_DRAG_DISTANCE_PX
        : g.tapDrag
          ? DOUBLE_TAP_DRAG_DISTANCE_PX
          : TRACKPAD_MOVE_START_PX;
      if (distance < threshold) {
        // Ignore sub-threshold thumb roll so a tap never nudges the cursor off a tiny target
        // right before clicking, while keeping the full initial displacement once a move begins.
        return;
      }
      clearHold();
      if (g.tapDrag || (!isTrackpad && !g.zoomed && g.startLogical)) startDrag(g);
      else g.phase = "moving";
    }
    g.last = { x, y };
    if (isTrackpad) {
      moveVirtualCursorBy(dx, dy, viewportRef.current?.clientWidth ?? 390);
    } else if (g.phase === "dragging") {
      const point = clientPointToLogical(x, y, true);
      if (!point) return;
      Object.assign(cursorRef.current, point);
      showCursor();
      pointer(point.x, point.y, 1);
    } else if (g.zoomed) {
      const { scale, tx, ty } = transformRef.current;
      applyTransform({ scale, tx: tx + dx, ty: ty + dy });
    }
  }

  function handleViewportTouchMove(event: ReactTouchEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!canControl || !g) return;
    const touches = event.touches;
    if (g.kind === "two" && touches.length === 2) moveTwoFingers(g, touches[0]!, touches[1]!);
    if (g.kind === "single" && touches.length === 1) moveSingleFinger(g, touches[0]!);
  }

  function handleViewportTouchEnd(event: ReactTouchEvent<HTMLDivElement>) {
    const g = gesture.current;
    clearHold();
    if (!canControl || !g || event.touches.length) return;
    gesture.current = null;
    const elapsed = Date.now() - g.startedAt;
    if (g.kind === "two") {
      if (g.phase === "undecided" && g.canTap && elapsed < TAP_MAX_DURATION_MS) {
        const point = isTrackpad ? cursorRef.current : clientPointToLogical(g.start.x, g.start.y);
        if (point) performRightClickAt(point.x, point.y);
      } else if (g.phase === "pinch") {
        setZoomLabel(Math.round(transformRef.current.scale * 10) / 10);
      }
      return;
    }

    // A fast swipe can end beyond the last touchmove delivered by the browser; sub-threshold
    // thumb roll during a pending tap is ignored inside moveSingleFinger so clicks never drift.
    const final = event.changedTouches?.[0];
    if (final) moveSingleFinger(g, final);
    if (g.phase === "dragging") setDrag(false);
    else if (g.phase === "pending" && elapsed < TAP_MAX_DURATION_MS) {
      const point = isTrackpad ? cursorRef.current : g.startLogical;
      if (point) {
        performLeftClickAt(point.x, point.y);
        if (isTrackpad) lastTapRef.current = { at: Date.now(), point: g.start };
      }
    }
  }

  // Pointer fallback for mouse interaction when testing in Chrome DevTools mobile emulation
  const mouseTrackpadRef = useRef<{
    down: boolean;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  }>({
    down: false,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
  });

  function handleViewportPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "touch" || !canControl) return;
    if (landscapeMenuOpen) setLandscapeMenuOpen(false);
    if (isTrackpad) {
      mouseTrackpadRef.current = {
        down: true,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        moved: false,
      };
      event.currentTarget.setPointerCapture?.(event.pointerId);
      return;
    }
    const point = clientPointToLogical(event.clientX, event.clientY);
    if (point) {
      if (event.button === 2) performRightClickAt(point.x, point.y);
      else performLeftClickAt(point.x, point.y);
    }
  }

  function handleViewportPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "touch" || !canControl || !isTrackpad) return;
    const m = mouseTrackpadRef.current;
    if (!m.down) return;
    const dx = event.clientX - m.lastX;
    const dy = event.clientY - m.lastY;
    m.lastX = event.clientX;
    m.lastY = event.clientY;
    if (Math.hypot(event.clientX - m.startX, event.clientY - m.startY) > 6) m.moved = true;
    moveVirtualCursorBy(dx, dy, viewportRef.current?.clientWidth ?? 390);
  }

  function handleViewportPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "touch" || !isTrackpad) return;
    const m = mouseTrackpadRef.current;
    if (!m.down) return;
    m.down = false;
    if (!m.moved) {
      const cursor = cursorRef.current;
      if (event.button === 2) performRightClickAt(cursor.x, cursor.y);
      else performLeftClickAt(cursor.x, cursor.y);
    }
  }

  // ----- Direct-Typing Hidden Keyboard Proxy (zero visible textbox, zero autofill chrome) -----
  const resetKeyboardProxy = useCallback(() => {
    const el = keyboardProxyRef.current;
    if (!el) return;
    el.value = KEYBOARD_PROXY_SENTINEL;
    try {
      el.setSelectionRange(KEYBOARD_PROXY_SENTINEL.length, KEYBOARD_PROXY_SENTINEL.length);
    } catch {
      // Ignore selection errors if element is blurred
    }
  }, []);

  const compositionEcho = useRef<string | null>(null);
  useEffect(() => {
    composingRef.current = false;
    abortedModifierCompositionRef.current = false;
    compositionEcho.current = null;
    setStickyCtrl(false);
    setStickyAlt(false);
    setStickyCmd(false);
    setStickyShift(false);
    resetKeyboardProxy();
  }, [canControl, session.locked, resetKeyboardProxy]);
  const hasStickyModifier = stickyCtrl || stickyAlt || stickyCmd || stickyShift;
  function sendSpecialMobileKey(key: string) {
    const resolved =
      key.length === 1 && hasStickyModifier
        ? resolveMobileChordKey(key, stickyShift, windows)
        : key;
    const symbol = desktopKeysym(resolved);
    if (symbol === undefined) return;
    const keys: number[] = [];
    if (stickyCtrl) keys.push(desktopModifiers.Control);
    if (stickyAlt) keys.push(desktopModifiers.Alt);
    if (stickyShift) keys.push(desktopModifiers.Shift);
    if (stickyCmd) keys.push(desktopModifiers.Meta);
    keys.push(symbol);
    setStickyCmd(false);
    setStickyCtrl(false);
    setStickyAlt(false);
    setStickyShift(false);
    void client.send({ kind: "shortcut", keys });
  }
  function sendDirectTextToDesktop(text: string) {
    if (text.length === 1 && hasStickyModifier) {
      const resolved = resolveMobileChordKey(text, stickyShift, windows);
      if (desktopKeysym(resolved) !== undefined) {
        sendSpecialMobileKey(resolved);
        return;
      }
    }
    client.commitText(text);
  }
  function abortActiveImeForChord() {
    const el = keyboardProxyRef.current;
    composingRef.current = false;
    abortedModifierCompositionRef.current = true;
    compositionEcho.current = null;
    if (!el) return;
    suppressBlurCloseRef.current = true;
    try {
      el.blur();
      el.focus({ preventScroll: true });
    } finally {
      suppressBlurCloseRef.current = false;
    }
    resetKeyboardProxy();
  }
  function handleProxyInput(event: ReactFormEvent<HTMLTextAreaElement>) {
    const native = event.nativeEvent as InputEvent;
    if (native.inputType === "insertFromPaste") {
      resetKeyboardProxy();
      return;
    }
    const raw = event.currentTarget.value;
    // iOS double-space "." shortcut replaces the leading space sentinel + user space with ". ".
    const inserted =
      raw === ". "
        ? " "
        : raw.startsWith(KEYBOARD_PROXY_SENTINEL)
          ? raw.slice(KEYBOARD_PROXY_SENTINEL.length)
          : raw;
    if (composingRef.current || native.isComposing) {
      if (hasStickyModifier && inserted.length === 1) {
        const resolved = resolveMobileChordKey(inserted, stickyShift, windows);
        if (desktopKeysym(resolved) !== undefined) {
          sendSpecialMobileKey(resolved);
          abortActiveImeForChord();
        }
      }
      return;
    }
    const echo = compositionEcho.current;
    compositionEcho.current = null;
    resetKeyboardProxy();
    if (abortedModifierCompositionRef.current) {
      abortedModifierCompositionRef.current = false;
      return;
    }
    // Safari and Gboard can emit a final input after compositionend. Consume
    // only that one event. New composition/key/paste starts a new edit.
    if (echo && (echo === inserted || echo === native.data)) return;
    if (raw.length === 0 || inserted === "\n" || inserted === "\r") {
      if (Date.now() - lastHandledKeyTsRef.current > 40)
        sendSpecialMobileKey(raw.length ? "Enter" : "Backspace");
    } else if (inserted) sendDirectTextToDesktop(inserted);
  }
  function handleProxyCompositionEnd(data: string) {
    if (abortedModifierCompositionRef.current) {
      abortedModifierCompositionRef.current = false;
      composingRef.current = false;
      if (data) {
        compositionEcho.current = data;
        queueMicrotask(() => {
          if (compositionEcho.current === data) compositionEcho.current = null;
        });
      }
      resetKeyboardProxy();
      return;
    }
    if (!composingRef.current) return;
    composingRef.current = false;
    if (data) {
      compositionEcho.current = data;
      sendDirectTextToDesktop(data);
    }
    resetKeyboardProxy();
  }
  function handleProxyPaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    event.preventDefault();
    compositionEcho.current = null;
    if (!composingRef.current) {
      if (client.acceptsLocalPaste) client.paste(event.clipboardData.getData("text/plain"));
      else if (canControl && !session.locked && !session.clipboardSync)
        toast.info("请先开启剪贴板同步", { id: "remote-desktop-clipboard-sync", duration: 1800 });
    }
    resetKeyboardProxy();
  }
  function handleProxyKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.key === "Dead" ||
      event.getModifierState("AltGraph")
    )
      return;
    if (event.key !== "Unidentified") compositionEcho.current = null;
    if (
      [
        "Backspace",
        "Enter",
        "Tab",
        "Escape",
        "ArrowLeft",
        "ArrowUp",
        "ArrowDown",
        "ArrowRight",
        "Delete",
      ].includes(event.key)
    ) {
      event.preventDefault();
      lastHandledKeyTsRef.current = Date.now();
      sendSpecialMobileKey(event.key);
      resetKeyboardProxy();
    }
  }

  // Synchronous focus inside click gesture ensures iOS Safari & Android Chrome open the soft keyboard reliably
  function openMobileKeyboard() {
    setLandscapeMenuOpen(false);
    setKeyboardOpen(true);
    resetKeyboardProxy();
    keyboardProxyRef.current?.focus({ preventScroll: true });
  }

  function closeMobileKeyboard() {
    composingRef.current = false;
    abortedModifierCompositionRef.current = false;
    compositionEcho.current = null;
    resetKeyboardProxy();
    client.release();
    setKeyboardOpen(false);
    setStickyCmd(false);
    setStickyCtrl(false);
    setStickyAlt(false);
    setStickyShift(false);
    keyboardProxyRef.current?.blur();
  }

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      style={{ paddingBottom: layoutBottomInset || undefined }}
      data-slot="remote-desktop-mobile-stage"
      data-orientation={landscape ? "landscape" : "portrait"}
      data-touch-mode={session.touchMode}
      data-keyboard-open={keyboardOpen ? "true" : "false"}
    >
      {/* Hidden direct-typing keyboard proxy (always mounted for synchronous iOS/Android focus, zero autofill chrome) */}
      <textarea
        ref={keyboardProxyRef}
        aria-label="远程桌面直输键盘代理"
        data-slot="remote-desktop-keyboard-proxy"
        tabIndex={-1}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        inputMode="text"
        enterKeyHint="enter"
        onInput={handleProxyInput}
        onKeyDown={handleProxyKeyDown}
        onPaste={handleProxyPaste}
        onCompositionStart={() => {
          abortedModifierCompositionRef.current = false;
          compositionEcho.current = null;
          composingRef.current = true;
        }}
        onCompositionEnd={(event) => handleProxyCompositionEnd(event.data)}
        onBlur={() => {
          if (suppressBlurCloseRef.current) return;
          if (keyboardOpen) {
            closeMobileKeyboard();
          }
        }}
        className="pointer-events-none fixed left-0 top-0 size-px resize-none border-0 bg-transparent p-0 text-base text-transparent opacity-0 caret-transparent outline-none"
      />

      {/* Unified Full-Screen Stage (entire dark area acts as invisible trackpad or direct-touch surface) */}
      <div
        ref={viewportRef}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#101216] select-none"
        data-slot="remote-desktop-mobile-viewport"
      >
        <div
          className="absolute inset-0 flex items-center justify-center touch-none"
          style={{ containerType: "size" }}
          onTouchStart={handleViewportTouchStart}
          onTouchMove={handleViewportTouchMove}
          onTouchEnd={handleViewportTouchEnd}
          onTouchCancel={cancelGesture}
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onContextMenu={(event) => event.preventDefault()}
          data-slot="remote-desktop-gesture-surface"
        >
          <div
            ref={frameRef}
            className="relative shrink-0 bg-black will-change-transform"
            style={{
              width: `min(100cqw, calc(100cqh * ${DESKTOP_LOGICAL_WIDTH} / ${DESKTOP_LOGICAL_HEIGHT}))`,
              height: `min(100cqh, calc(100cqw * ${DESKTOP_LOGICAL_HEIGHT} / ${DESKTOP_LOGICAL_WIDTH}))`,
            }}
          >
            {canControl ? (
              <svg
                ref={cursorElement}
                data-slot="remote-desktop-mobile-cursor"
                className={cn(
                  "pointer-events-none absolute left-0 top-0 overflow-visible text-black drop-shadow-md data-[pressed=true]:text-sky-500",
                  isTrackpad
                    ? "h-6 w-5"
                    : "hidden size-6 -translate-x-1/2 -translate-y-1/2 data-[pressed=true]:block",
                )}
                viewBox={isTrackpad ? "-2 -2 20 24" : "0 0 24 24"}
                aria-hidden="true"
              >
                {isTrackpad ? (
                  <g>
                    <path
                      d="M0 0L0 16L4.4 12.1L8 19.8L10.9 18.4L7.3 10.8L14.5 10.8Z"
                      fill="none"
                      stroke="white"
                      strokeWidth="2.4"
                      strokeLinejoin="round"
                    />
                    <path
                      d="M0 0L0 16L4.4 12.1L8 19.8L10.9 18.4L7.3 10.8L14.5 10.8Z"
                      fill="currentColor"
                    />
                  </g>
                ) : (
                  <circle
                    cx="12"
                    cy="12"
                    r="10"
                    fill="currentColor"
                    fillOpacity=".45"
                    stroke="white"
                    strokeWidth="2"
                  />
                )}
              </svg>
            ) : null}
          </div>
        </div>

        {/* Zoom reset pill — appears only while zoomed in (pinch-to-zoom replaces redundant Zoom button) */}
        {zoomLabel > 1.05 ? (
          <button
            type="button"
            onClick={resetZoom}
            data-slot="remote-desktop-zoom-badge"
            className="absolute left-3 top-2.5 z-20 inline-flex h-7 items-center gap-1 rounded-full border border-white/15 bg-black/65 px-2.5 text-xs font-medium tabular-nums text-white/90 backdrop-blur-md active:scale-95"
          >
            <ZoomOut className="size-3.5" aria-hidden="true" />
            <span>{zoomLabel.toFixed(1)}×</span>
          </button>
        ) : null}

        {/* Read-only / View-only banner */}
        {session.status === "streaming" && session.controlMode === "view_only" ? (
          <div
            className="pointer-events-none absolute inset-x-0 top-2.5 z-20 flex justify-center px-3"
            data-slot="remote-desktop-view-only-banner"
          >
            <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-border/80 bg-card/92 py-1 pl-3 pr-1 text-xs text-foreground shadow-lg backdrop-blur-xl">
              <Eye
                className="size-3.5 shrink-0 text-[var(--color-status-warning)]"
                aria-hidden="true"
              />
              <span>仅查看模式</span>
              <Button
                type="button"
                size="xs"
                className="h-6 rounded-full px-2.5 text-xs"
                onClick={onClaimControl}
                data-slot="remote-desktop-claim-control"
              >
                接管控制
              </Button>
            </div>
          </div>
        ) : null}

        {/* Landscape floating corner trigger & expandable capsule */}
        {landscape && !connecting ? (
          <div
            className="absolute right-[max(0.75rem,env(safe-area-inset-right))] top-[max(0.5rem,env(safe-area-inset-top))] z-30 flex items-center gap-1.5"
            data-slot="remote-desktop-landscape-controls"
          >
            {landscapeMenuOpen ? (
              <div className="flex items-center gap-1 rounded-full border border-border/75 bg-card/90 p-1 text-foreground shadow-xl backdrop-blur-xl">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-9 rounded-full"
                  aria-label="返回"
                  onClick={onBack}
                >
                  <ArrowLeft className="size-4" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="h-9 gap-1 rounded-full px-2.5 text-xs"
                  onClick={() => onTouchModeChange(isTrackpad ? "direct" : "trackpad")}
                >
                  {isTrackpad ? (
                    <MousePointer2 className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Hand className="size-3.5" aria-hidden="true" />
                  )}
                  <span>{isTrackpad ? "触控板" : "直触"}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-9 rounded-full"
                  aria-label="键盘"
                  onClick={openMobileKeyboard}
                >
                  <Keyboard className="size-4" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-9 rounded-full"
                  aria-label="快捷键"
                  onClick={() => {
                    setLandscapeMenuOpen(false);
                    setShortcutsOpen(true);
                  }}
                >
                  <Command className="size-4" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-9 rounded-full"
                  aria-label="更多"
                  onClick={() => {
                    setLandscapeMenuOpen(false);
                    onMoreSheetOpenChange(true);
                  }}
                >
                  <SlidersHorizontal className="size-4" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-9 rounded-full text-muted-foreground"
                  aria-label="收起工具栏"
                  onClick={() => setLandscapeMenuOpen(false)}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </div>
            ) : (
              <button
                type="button"
                aria-label="展开桌面控制栏"
                data-slot="remote-desktop-landscape-fab"
                onClick={() => setLandscapeMenuOpen(true)}
                className="flex size-11 items-center justify-center rounded-full border border-white/15 bg-black/55 text-white/90 shadow-lg backdrop-blur-md active:scale-95"
              >
                <SlidersHorizontal className="size-4" aria-hidden="true" />
              </button>
            )}
          </div>
        ) : null}

        {session.status === "reconnecting" ? (
          <RemoteDesktopConnectionOverlay
            recovering={session.hasRenderedFrame}
            switching={session.switchingDisplay}
            onDisconnect={onDisconnect}
          />
        ) : null}

        {session.status === "error" ? (
          <RemoteDesktopErrorOverlay
            message={session.errorMessage}
            onRetry={onRetryConnection}
            onDisconnect={onDisconnect}
          />
        ) : null}
      </div>

      {keyboardOpen ? (
        <div
          className="flex shrink-0 items-center gap-1 border-t border-border bg-card px-1.5 pt-2 pb-[calc(var(--dev-mobile-keyboard-overlap-guard)+var(--dev-mobile-keyboard-gap))]"
          data-slot="remote-desktop-mobile-keyboard"
        >
          <div className="grid min-w-0 flex-1 grid-cols-10 gap-1">
            <KeyPill label="Esc" onClick={() => sendSpecialMobileKey("Escape")} />
            <KeyPill label="Tab" onClick={() => sendSpecialMobileKey("Tab")} />
            {windows ? (
              <>
                <KeyPill
                  slot="remote-desktop-mod-ctrl"
                  label="Ctrl"
                  active={stickyCtrl}
                  onClick={() => setStickyCtrl((v) => !v)}
                />
                <KeyPill
                  slot="remote-desktop-mod-alt"
                  label="Alt"
                  active={stickyAlt}
                  onClick={() => setStickyAlt((v) => !v)}
                />
                <KeyPill
                  slot="remote-desktop-mod-win"
                  label="Win"
                  active={stickyCmd}
                  onClick={() => setStickyCmd((v) => !v)}
                />
                <KeyPill
                  slot="remote-desktop-mod-shift"
                  label="⇧"
                  symbol
                  ariaLabel="Shift"
                  active={stickyShift}
                  onClick={() => setStickyShift((v) => !v)}
                />
              </>
            ) : (
              <>
                <KeyPill
                  slot="remote-desktop-mod-cmd"
                  label="⌘"
                  symbol
                  ariaLabel="Command"
                  active={stickyCmd}
                  onClick={() => setStickyCmd((v) => !v)}
                />
                <KeyPill
                  slot="remote-desktop-mod-ctrl"
                  label="⌃"
                  symbol
                  ariaLabel="Control"
                  active={stickyCtrl}
                  onClick={() => setStickyCtrl((v) => !v)}
                />
                <KeyPill
                  slot="remote-desktop-mod-alt"
                  label="⌥"
                  symbol
                  ariaLabel="Option"
                  active={stickyAlt}
                  onClick={() => setStickyAlt((v) => !v)}
                />
                <KeyPill
                  slot="remote-desktop-mod-shift"
                  label="⇧"
                  symbol
                  ariaLabel="Shift"
                  active={stickyShift}
                  onClick={() => setStickyShift((v) => !v)}
                />
              </>
            )}
            <KeyPill
              ariaLabel="左方向键"
              icon={<ArrowLeft className="size-3.5" aria-hidden="true" />}
              onClick={() => sendSpecialMobileKey("ArrowLeft")}
            />
            <KeyPill
              ariaLabel="上方向键"
              icon={<ArrowUp className="size-3.5" aria-hidden="true" />}
              onClick={() => sendSpecialMobileKey("ArrowUp")}
            />
            <KeyPill
              ariaLabel="下方向键"
              icon={<ArrowDown className="size-3.5" aria-hidden="true" />}
              onClick={() => sendSpecialMobileKey("ArrowDown")}
            />
            <KeyPill
              ariaLabel="右方向键"
              icon={<ArrowRight className="size-3.5" aria-hidden="true" />}
              onClick={() => sendSpecialMobileKey("ArrowRight")}
            />
          </div>
          <button
            type="button"
            onPointerDown={(event) => event.preventDefault()}
            onClick={closeMobileKeyboard}
            data-slot="remote-desktop-keyboard-close"
            className="inline-flex h-8 shrink-0 items-center rounded-md px-1.5 text-xs font-medium text-muted-foreground active:bg-accent"
          >
            收起
          </button>
        </div>
      ) : null}

      {/* Clean 3-action Portrait Bottom Thumb Bar */}
      {!landscape && !keyboardOpen && !connecting ? (
        <div
          className="grid shrink-0 grid-cols-3 gap-1 border-t border-border bg-background px-2 pt-1.5 pb-[calc(env(safe-area-inset-bottom)+0.375rem)]"
          data-slot="remote-desktop-mobile-bar"
        >
          <MobileActionTab
            slot="remote-desktop-mode-toggle"
            icon={
              isTrackpad ? (
                <MousePointer2 className="size-4" aria-hidden="true" />
              ) : (
                <Hand className="size-4" aria-hidden="true" />
              )
            }
            label={isTrackpad ? "触控板" : "直触"}
            active={!isTrackpad}
            onClick={() => onTouchModeChange(isTrackpad ? "direct" : "trackpad")}
          />
          <MobileActionTab
            slot="remote-desktop-keyboard-trigger"
            icon={<Keyboard className="size-4" aria-hidden="true" />}
            label="键盘"
            disabled={!canControl}
            onClick={openMobileKeyboard}
          />
          <MobileActionTab
            slot="remote-desktop-mobile-shortcuts-trigger"
            icon={<Command className="size-4" aria-hidden="true" />}
            label="快捷键"
            disabled={!canControl}
            onClick={() => setShortcutsOpen(true)}
          />
        </div>
      ) : null}

      {/* Mobile Shortcuts Bottom Sheet */}
      <Sheet open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
        <SheetContent
          side="bottom"
          className="inset-x-2 w-auto rounded-t-xl border border-border/80 bg-background px-4 pb-[max(theme(spacing.4),env(safe-area-inset-bottom))] pt-3"
          data-slot="remote-desktop-mobile-shortcuts-sheet"
        >
          <SheetHeader className="px-0 pb-2 pt-0 text-left">
            <SheetTitle>快捷键</SheetTitle>
          </SheetHeader>
          <div className="grid grid-cols-2 gap-2 pb-1">
            {desktopShortcuts(session.platform).map((shortcut) => (
              <button
                key={shortcut.id}
                type="button"
                onClick={() => {
                  triggerShortcut(shortcut);
                  setShortcutsOpen(false);
                }}
                className="flex min-h-12 flex-col items-start justify-center rounded-lg border border-border bg-card px-3 py-2 text-left transition-colors active:bg-accent"
              >
                <span className="text-xs font-medium text-foreground">{shortcut.label}</span>
                <span className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                  {shortcut.keys}
                </span>
              </button>
            ))}
          </div>
        </SheetContent>
      </Sheet>

      {/* Mobile More / Quality / Gesture Guide / Disconnect Bottom Sheet */}
      <Sheet
        open={moreSheetOpen}
        onOpenChange={(open) => {
          if (!open) setMoreSheetView("main");
          onMoreSheetOpenChange(open);
        }}
      >
        <SheetContent
          side="bottom"
          className="inset-x-2 max-h-[82dvh] w-auto gap-3 overflow-y-auto rounded-t-xl border border-border/80 bg-background px-4 pb-[max(theme(spacing.4),env(safe-area-inset-bottom))] pt-3"
          aria-describedby={undefined}
          data-slot="remote-desktop-mobile-more-sheet"
        >
          {moreSheetView === "guide" ? (
            <>
              <SheetHeader className="px-0 pb-2 pt-0 text-left">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="返回更多"
                    onClick={() => setMoreSheetView("main")}
                    data-slot="remote-desktop-guide-back"
                    className="-ml-1.5 inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors active:bg-accent active:text-foreground"
                  >
                    <ArrowLeft className="size-4" aria-hidden="true" />
                  </button>
                  <SheetTitle>操作说明</SheetTitle>
                </div>
              </SheetHeader>
              <div className="space-y-3 pb-1" data-slot="remote-desktop-gesture-guide">
                <GestureGuideSection
                  title="触控板模式"
                  active={isTrackpad}
                  items={TRACKPAD_GESTURE_GUIDE}
                />
                <GestureGuideSection
                  title="直触模式"
                  active={!isTrackpad}
                  items={DIRECT_GESTURE_GUIDE}
                />
              </div>
            </>
          ) : (
            <>
              <SheetHeader className="p-0 text-left">
                <SheetTitle>更多</SheetTitle>
              </SheetHeader>
              <div className="space-y-2.5">
                <fieldset className="min-w-0">
                  <legend className="mb-1.5 text-xs font-medium text-muted-foreground">画质</legend>
                  <div
                    className="grid grid-cols-4 gap-1 rounded-lg bg-muted p-1"
                    data-slot="remote-desktop-mobile-quality"
                  >
                    {DESKTOP_QUALITY_OPTIONS.map(({ value, label }) => {
                      const selected = session.quality === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => {
                            onQualityChange(value);
                            onMoreSheetOpenChange(false);
                          }}
                          className={cn(
                            "min-h-11 rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            selected
                              ? "bg-background text-foreground shadow-sm"
                              : "text-muted-foreground active:text-foreground",
                          )}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
                <DesktopDisplaySelector
                  session={session}
                  onMobileSelect={() => onMoreSheetOpenChange(false)}
                />
                <DesktopClipboardSwitch session={session} mobile />

                <button
                  type="button"
                  onClick={() => setMoreSheetView("guide")}
                  data-slot="remote-desktop-open-gesture-guide"
                  className="flex min-h-12 w-full items-center justify-between rounded-lg border border-border bg-card px-3.5 py-2.5 text-left transition-colors active:bg-accent"
                >
                  <span className="inline-flex items-center gap-2.5 text-sm font-medium text-foreground">
                    <CircleHelp className="size-4 text-muted-foreground" aria-hidden="true" />
                    操作说明
                  </span>
                  <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
                </button>

                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 w-full justify-center gap-2 border-destructive/35 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => {
                    onMoreSheetOpenChange(false);
                    onDisconnect();
                  }}
                  data-slot="remote-desktop-mobile-disconnect"
                >
                  <Power className="size-4" aria-hidden="true" />
                  断开远程桌面
                </Button>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
});

function MobileActionTab({
  slot,
  icon,
  label,
  active,
  disabled,
  onClick,
}: {
  slot: string;
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      data-slot={slot}
      aria-pressed={active}
      className={cn(
        "flex min-h-12 flex-col items-center justify-center gap-1 rounded-lg px-1 text-[11px] font-medium transition-colors active:bg-accent disabled:opacity-40",
        active ? "bg-primary/10 text-primary" : "text-muted-foreground",
      )}
    >
      {icon}
      <span className="tabular-nums leading-none">{label}</span>
    </button>
  );
}

function GestureGuideSection({
  title,
  active,
  items,
}: {
  title: string;
  active: boolean;
  items: ReadonlyArray<{ gesture: string; action: string }>;
}) {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex items-center justify-between border-b border-border/80 bg-muted/35 px-3.5 py-2">
        <span className="text-xs font-medium text-foreground">{title}</span>
        {active ? (
          <span className="rounded-full bg-primary/12 px-2 py-0.5 text-[11px] font-medium text-primary">
            当前
          </span>
        ) : null}
      </div>
      <div className="divide-y divide-border/70">
        {items.map((item) => (
          <div
            key={item.gesture}
            className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
          >
            <span className="font-medium text-foreground">{item.gesture}</span>
            <span className="text-right text-muted-foreground">{item.action}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function KeyPill({
  slot,
  label,
  ariaLabel,
  icon,
  symbol,
  active,
  onClick,
}: {
  slot?: string;
  label?: string;
  ariaLabel?: string;
  icon?: React.ReactNode;
  symbol?: boolean;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-slot={slot}
      aria-label={ariaLabel ?? label}
      aria-pressed={active}
      onPointerDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={cn(
        "inline-flex h-8 w-full min-w-0 items-center justify-center rounded-md border font-medium leading-none transition-colors active:scale-95",
        symbol ? "font-sans text-sm" : "font-mono text-[11px]",
        active
          ? "border-primary/60 bg-primary text-primary-foreground"
          : "border-border bg-background text-foreground active:bg-accent",
      )}
    >
      {icon ?? label}
    </button>
  );
}
