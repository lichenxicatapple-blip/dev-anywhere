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
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronRight,
  CircleHelp,
  Command,
  Eye,
  Hand,
  Keyboard,
  Loader2,
  MousePointer2,
  Power,
  RefreshCw,
  SlidersHorizontal,
  X,
  ZoomOut,
} from "lucide-react";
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
import { desktopKeysym, useDesktopSurface } from "./use-desktop-surface";
import {
  DESKTOP_SHORTCUTS,
  QUALITY_OPTIONS,
  type DesktopShortcutAction,
} from "./remote-desktop-toolbar";
import type { RemoteDesktopStageHandle } from "./remote-desktop-stage";

const MIN_ZOOM = 1;
const MAX_ZOOM = 3.5;
const TAP_MAX_DURATION_MS = 260;
const TAP_MAX_DISTANCE_PX = 12;
const DOUBLE_TAP_DRAG_WINDOW_MS = 280;
const LONG_PRESS_RIGHT_CLICK_MS = 460;
// Leading space sentinel allows reliable Backspace detection on Android/iOS soft keyboards
// (where keydown frequently reports key="Unidentified" / keyCode=229).
const KEYBOARD_PROXY_SENTINEL = " ";

const TRACKPAD_GESTURE_GUIDE: ReadonlyArray<{ gesture: string; action: string }> = [
  { gesture: "单指滑动", action: "移动光标" },
  { gesture: "单指轻点", action: "左键点击" },
  { gesture: "双击按住拖动", action: "拖拽" },
  { gesture: "双指轻点", action: "右键菜单" },
  { gesture: "双指上下滑", action: "滚轮滚动" },
  { gesture: "双指捏合", action: "缩放画面" },
];

const DIRECT_GESTURE_GUIDE: ReadonlyArray<{ gesture: string; action: string }> = [
  { gesture: "单指轻点", action: "直接点击" },
  { gesture: "单指长按", action: "右键菜单" },
  { gesture: "双指捏合", action: "缩放画面（放大后单指平移）" },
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
  onTextFeedback: () => void;
}

interface ViewTransform {
  scale: number;
  tx: number;
  ty: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function touchDistance(a: React.Touch, b: React.Touch): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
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
    onTextFeedback,
  },
  ref,
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const keyboardProxyRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const lastHandledKeyTsRef = useRef(0);

  const { layoutBottomInset } = useVisualViewportInsets();

  const { width: DESKTOP_LOGICAL_WIDTH, height: DESKTOP_LOGICAL_HEIGHT } = session.resolution;
  const cursorRef = useRef({ x: 0.5, y: 0.5, pressed: false });
  const cursorElement = useRef<SVGSVGElement>(null);
  const transformRef = useRef<ViewTransform>({ scale: 1, tx: 0, ty: 0 });

  const [zoomLabel, setZoomLabel] = useState(1);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [stickyCmd, setStickyCmd] = useState(false);
  const [stickyCtrl, setStickyCtrl] = useState(false);
  const [stickyAlt, setStickyAlt] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [landscapeMenuOpen, setLandscapeMenuOpen] = useState(false);
  const [moreSheetView, setMoreSheetView] = useState<"main" | "guide">("main");

  const canControl = session.status === "streaming" && session.controlMode === "controlling";
  const isTrackpad = session.touchMode === "trackpad";

  const { pointer, triggerShortcut, release } = useDesktopSurface(
    ref,
    canvasRef,
    client,
    canControl,
    onShortcutFeedback,
    onTextFeedback,
  );
  const showCursor = useCallback(() => {
    const el = cursorElement.current,
      pos = cursorRef.current;
    if (el) {
      el.style.left = `${pos.x * 100}%`;
      el.style.top = `${pos.y * 100}%`;
    }
  }, []);
  // Direct DOM transform write — 0 React re-renders during 1:1 pinch/pan/cursor-follow
  const applyTransform = useCallback((next: ViewTransform, syncLabel = false) => {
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
    if (syncLabel) {
      setZoomLabel(Math.round(scale * 10) / 10);
    }
  }, []);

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
    cursorRef.current = { x, y, pressed: false };
    showCursor();
    pointer(x, y, mask);
    pointer(x, y, 0);
  }
  const performLeftClickAt = (x: number, y: number) => click(x, y, 1);
  const performRightClickAt = (x: number, y: number) => click(x, y, 4);
  function setDrag(pressed: boolean) {
    const cursor = cursorRef.current;
    cursor.pressed = pressed;
    pointer(cursor.x, cursor.y, pressed ? 1 : 0);
  }

  // Relative cursor motion with natural pointer acceleration (dampened slightly when zoomed in)
  const moveVirtualCursorBy = useCallback(
    (dx: number, dy: number, surfaceWidth: number) => {
      const speed = Math.hypot(dx, dy);
      const gain = speed < 4 ? 1.15 : speed < 14 ? 1.65 : 2.35;
      const scaleFactor = gain / Math.max(surfaceWidth, 240);
      const zoomDamping = 1 / Math.max(1, transformRef.current.scale * 0.75);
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
      pointer(nextX, nextY, cursor.pressed ? 1 : 0, true);
      followCursorInViewport(nextX, nextY);
    },
    [followCursorInViewport, showCursor, pointer, DESKTOP_LOGICAL_WIDTH, DESKTOP_LOGICAL_HEIGHT],
  );

  // ----- Unified Full-Screen Gesture Engine (Trackpad & Direct Touch, Portrait & Landscape) -----
  const vpGestureRef = useRef<{
    mode: "none" | "single" | "two";
    twoFingerKind: "undecided" | "pinch" | "scroll";
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startedAt: number;
    moved: boolean;
    longPressTimer: number | null;
    rightClickFired: boolean;
    tapDragCandidate: boolean;
    dragging: boolean;
    lastSingleTapAt: number;
    pinchStartDist: number;
    pinchStartScale: number;
    pinchStartMidX: number;
    pinchStartMidY: number;
    pinchLastMidX: number;
    pinchLastMidY: number;
    scrollAccum: number;
  }>({
    mode: "none",
    twoFingerKind: "undecided",
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    startedAt: 0,
    moved: false,
    longPressTimer: null,
    rightClickFired: false,
    tapDragCandidate: false,
    dragging: false,
    lastSingleTapAt: 0,
    pinchStartDist: 1,
    pinchStartScale: 1,
    pinchStartMidX: 0,
    pinchStartMidY: 0,
    pinchLastMidX: 0,
    pinchLastMidY: 0,
    scrollAccum: 0,
  });

  function clearVpLongPress() {
    if (vpGestureRef.current.longPressTimer !== null) {
      window.clearTimeout(vpGestureRef.current.longPressTimer);
      vpGestureRef.current.longPressTimer = null;
    }
  }

  function clientPointToLogical(clientX: number, clientY: number): { x: number; y: number } | null {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    if (clientX < rect.left || clientY < rect.top || clientX > rect.right || clientY > rect.bottom)
      return null;
    return { x: (clientX - rect.left) / rect.width, y: (clientY - rect.top) / rect.height };
  }

  useEffect(() => {
    showCursor();
    const g = vpGestureRef.current,
      cursor = cursorRef.current;
    return () => {
      if (g.longPressTimer !== null) window.clearTimeout(g.longPressTimer);
      g.longPressTimer = null;
      g.mode = "none";
      g.dragging = false;
      if (cursor.pressed) {
        cursor.pressed = false;
        release();
      }
    };
  }, [canControl, isTrackpad, release, showCursor]);
  useEffect(() => {
    applyTransform(transformRef.current, true);
  }, [DESKTOP_LOGICAL_WIDTH, DESKTOP_LOGICAL_HEIGHT, applyTransform, landscape]);

  function cancelGesture() {
    clearVpLongPress();
    vpGestureRef.current.mode = "none";
    vpGestureRef.current.dragging = false;
    if (cursorRef.current.pressed) setDrag(false);
  }
  function handleViewportTouchStart(event: ReactTouchEvent<HTMLDivElement>) {
    if (!canControl) return;
    if (landscapeMenuOpen) setLandscapeMenuOpen(false);
    const g = vpGestureRef.current;
    clearVpLongPress();

    if (event.touches.length >= 2) {
      const t0 = event.touches[0]!;
      const t1 = event.touches[1]!;
      if (g.dragging) {
        g.dragging = false;
        setDrag(false);
      }
      g.mode = "two";
      g.twoFingerKind = "undecided";
      g.startedAt = Date.now();
      g.pinchStartDist = Math.max(10, touchDistance(t0, t1));
      g.pinchStartScale = transformRef.current.scale;
      g.pinchLastMidX = (t0.clientX + t1.clientX) / 2;
      g.pinchLastMidY = (t0.clientY + t1.clientY) / 2;
      g.pinchStartMidX = g.pinchLastMidX;
      g.pinchStartMidY = g.pinchLastMidY;
      g.scrollAccum = 0;
      g.moved = false;
      return;
    }

    const t = event.touches[0]!;
    const now = Date.now();
    g.mode = "single";
    g.startX = t.clientX;
    g.startY = t.clientY;
    g.lastX = t.clientX;
    g.lastY = t.clientY;
    g.startedAt = now;
    g.moved = false;
    g.rightClickFired = false;
    // Double-tap-and-hold in trackpad mode initiates left-button drag until finger lifts
    g.tapDragCandidate = isTrackpad && now - g.lastSingleTapAt <= DOUBLE_TAP_DRAG_WINDOW_MS;
    g.dragging = false;

    if (!isTrackpad) {
      const point = clientPointToLogical(t.clientX, t.clientY);
      if (point) {
        g.longPressTimer = window.setTimeout(() => {
          g.rightClickFired = true;
          performRightClickAt(point.x, point.y);
        }, LONG_PRESS_RIGHT_CLICK_MS);
      }
    }
  }

  function handleViewportTouchMove(event: ReactTouchEvent<HTMLDivElement>) {
    if (!canControl) return;
    const g = vpGestureRef.current;

    if (g.mode === "two" && event.touches.length >= 2) {
      const t0 = event.touches[0]!;
      const t1 = event.touches[1]!;
      const dist = Math.max(10, touchDistance(t0, t1));
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      const scaleRatio = dist / g.pinchStartDist;
      const dx = midX - g.pinchLastMidX;
      const dy = midY - g.pinchLastMidY;
      g.pinchLastMidX = midX;
      g.pinchLastMidY = midY;

      if (g.twoFingerKind === "undecided") {
        const movedSinceStart = Math.hypot(midX - g.pinchStartMidX, midY - g.pinchStartMidY);
        if (Math.abs(scaleRatio - 1) > 0.08) {
          g.twoFingerKind = "pinch";
          g.moved = true;
        } else if (movedSinceStart > 16) {
          g.twoFingerKind = isTrackpad && transformRef.current.scale <= 1.05 ? "scroll" : "pinch";
          g.moved = true;
        }
      }

      if (g.twoFingerKind === "pinch") {
        const nextScale = clamp(g.pinchStartScale * scaleRatio, MIN_ZOOM, MAX_ZOOM);
        applyTransform({
          scale: nextScale,
          tx: transformRef.current.tx + dx,
          ty: transformRef.current.ty + dy,
        });
      } else if (g.twoFingerKind === "scroll") {
        g.scrollAccum += dy;
        if (Math.abs(g.scrollAccum) > 36) {
          pointer(cursorRef.current.x, cursorRef.current.y, 0, false, g.scrollAccum > 0 ? 1 : -1);
          g.scrollAccum = 0;
        }
      }
      return;
    }

    if (g.mode === "single" && event.touches.length === 1) {
      const t = event.touches[0]!;
      const dx = t.clientX - g.lastX;
      const dy = t.clientY - g.lastY;
      g.lastX = t.clientX;
      g.lastY = t.clientY;
      if (Math.hypot(t.clientX - g.startX, t.clientY - g.startY) > TAP_MAX_DISTANCE_PX) {
        g.moved = true;
        clearVpLongPress();
        if (g.tapDragCandidate && !g.dragging) {
          g.dragging = true;
          setDrag(true);
        }
      }
      if (isTrackpad) {
        moveVirtualCursorBy(dx, dy, viewportRef.current?.clientWidth ?? 390);
      } else if (g.moved && transformRef.current.scale > 1.02) {
        applyTransform({
          scale: transformRef.current.scale,
          tx: transformRef.current.tx + dx,
          ty: transformRef.current.ty + dy,
        });
      }
    }
  }

  function handleViewportTouchEnd(event: ReactTouchEvent<HTMLDivElement>) {
    const g = vpGestureRef.current;
    clearVpLongPress();

    if (g.mode === "two" && event.touches.length === 0) {
      const elapsed = Date.now() - g.startedAt;
      if (g.twoFingerKind === "undecided" && elapsed < TAP_MAX_DURATION_MS + 60 && isTrackpad) {
        const cursor = cursorRef.current;
        performRightClickAt(cursor.x, cursor.y);
      } else if (g.twoFingerKind === "pinch") {
        setZoomLabel(Math.round(transformRef.current.scale * 10) / 10);
      }
      g.mode = "none";
      return;
    }

    if (g.mode === "single" && event.touches.length === 0) {
      if (g.dragging) {
        g.dragging = false;
        g.tapDragCandidate = false;
        setDrag(false);
        g.mode = "none";
        return;
      }
      const now = Date.now();
      const elapsed = now - g.startedAt;
      if (!g.moved && !g.rightClickFired && elapsed < TAP_MAX_DURATION_MS) {
        if (isTrackpad) {
          const cursor = cursorRef.current;
          performLeftClickAt(cursor.x, cursor.y);
          g.lastSingleTapAt = now;
        } else {
          const point = clientPointToLogical(g.lastX, g.lastY);
          if (point) performLeftClickAt(point.x, point.y);
        }
      }
      g.mode = "none";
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

  const compositionEcho = useRef<{ text: string; until: number } | null>(null);
  function sendSpecialMobileKey(key: string) {
    const symbol = desktopKeysym(key);
    if (symbol === undefined) return;
    const keys: number[] = [];
    if (stickyCtrl) keys.push(0xffe3);
    if (stickyAlt) keys.push(0xffe9);
    if (stickyCmd) keys.push(0xffe7);
    keys.push(symbol);
    setStickyCmd(false);
    setStickyCtrl(false);
    setStickyAlt(false);
    void client.send({ kind: "shortcut", keys });
  }
  function sendDirectTextToDesktop(text: string) {
    if (
      text.length === 1 &&
      (stickyCtrl || stickyAlt || stickyCmd) &&
      desktopKeysym(text) !== undefined
    )
      sendSpecialMobileKey(text);
    else void client.text(text);
  }
  function handleProxyInput(event: ReactFormEvent<HTMLTextAreaElement>) {
    const native = event.nativeEvent as InputEvent;
    if (composingRef.current || native.isComposing) return;
    const raw = event.currentTarget.value;
    const inserted = raw.startsWith(KEYBOARD_PROXY_SENTINEL)
      ? raw.slice(KEYBOARD_PROXY_SENTINEL.length)
      : raw;
    const echo = compositionEcho.current;
    compositionEcho.current = null;
    resetKeyboardProxy();
    // Safari and Gboard can emit a final input after compositionend. Consume
    // only that one event. New composition/key/paste starts a new edit.
    if (
      echo &&
      performance.now() <= echo.until &&
      (echo.text === inserted || echo.text === native.data)
    )
      return;
    if (raw.length === 0 || inserted === "\n" || inserted === "\r") {
      if (Date.now() - lastHandledKeyTsRef.current > 40)
        sendSpecialMobileKey(raw.length ? "Enter" : "Backspace");
    } else if (inserted) sendDirectTextToDesktop(inserted);
  }
  function handleProxyCompositionEnd(data: string) {
    if (!composingRef.current) return;
    composingRef.current = false;
    if (data) {
      compositionEcho.current = { text: data, until: performance.now() + 80 };
      sendDirectTextToDesktop(data);
    }
    resetKeyboardProxy();
  }
  function handleProxyPaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    event.preventDefault();
    compositionEcho.current = null;
    const text = event.clipboardData.getData("text/plain");
    if (text) void client.text(text, true);
    resetKeyboardProxy();
  }
  function handleProxyKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (composingRef.current || event.nativeEvent.isComposing) return;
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
    setKeyboardOpen(false);
    setStickyCmd(false);
    setStickyCtrl(false);
    setStickyAlt(false);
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
          compositionEcho.current = null;
          composingRef.current = true;
        }}
        onCompositionEnd={(event) => handleProxyCompositionEnd(event.data)}
        onBlur={() => {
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
            className="relative shrink-0 overflow-hidden bg-black will-change-transform"
            style={{
              width: `min(100cqw, calc(100cqh * ${DESKTOP_LOGICAL_WIDTH} / ${DESKTOP_LOGICAL_HEIGHT}))`,
              height: `min(100cqh, calc(100cqw * ${DESKTOP_LOGICAL_HEIGHT} / ${DESKTOP_LOGICAL_WIDTH}))`,
            }}
          >
            <canvas
              ref={canvasRef}
              aria-label={`${proxyName} 远程桌面画面`}
              data-slot="remote-desktop-canvas"
              className="block h-full w-full"
            />
            {isTrackpad && canControl ? (
              <svg
                ref={cursorElement}
                className="pointer-events-none absolute size-4 drop-shadow-md"
                viewBox="0 0 18 22"
                aria-hidden="true"
              >
                <path
                  d="M1 1L1 17L5.5 13L9.2 21L12.7 19L9 12L16.5 12Z"
                  fill="black"
                  stroke="white"
                  strokeWidth="1.5"
                  strokeLinejoin="round"
                />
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
        {landscape ? (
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
                <span className="relative flex items-center justify-center">
                  <SlidersHorizontal className="size-4" aria-hidden="true" />
                  <span
                    className={cn(
                      "absolute -right-1.5 -top-1.5 size-2 rounded-full ring-1 ring-black/60",
                      session.transport === "p2p"
                        ? "bg-[var(--color-status-success)]"
                        : "bg-[var(--color-status-working)]",
                    )}
                    aria-hidden="true"
                  />
                </span>
              </button>
            )}
          </div>
        ) : null}

        {/* Reconnecting & Error overlays */}
        {session.status === "reconnecting" ? (
          <div
            className="absolute inset-0 z-30 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
            data-slot="remote-desktop-reconnecting-overlay"
            role="status"
          >
            <div className="w-full max-w-[260px] space-y-3 rounded-xl border border-border bg-card/95 p-4 text-center shadow-xl">
              <Loader2 className="mx-auto size-5 animate-spin text-primary" aria-hidden="true" />
              <div className="space-y-0.5">
                <p className="text-sm font-medium text-foreground">
                  {session.reconnectAttempt ? "正在恢复画面" : "正在连接远程桌面"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {session.reconnectAttempt ? "保持登录会话不断开" : "正在等待首帧"}
                </p>
              </div>
              <div className="flex justify-center gap-2">
                <Button type="button" size="sm" variant="outline" onClick={onRetryConnection}>
                  立即重试
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={onDisconnect}>
                  断开
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {session.status === "error" ? (
          <div
            className="absolute inset-0 z-30 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[3px]"
            data-slot="remote-desktop-error-overlay"
            role="alert"
          >
            <div className="w-full max-w-[280px] space-y-3 rounded-xl border border-border bg-card p-4 text-center shadow-xl">
              <AlertTriangle className="mx-auto size-5 text-destructive" aria-hidden="true" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-foreground">连接已中断</p>
                <p className="text-xs text-muted-foreground">
                  {session.errorMessage ?? "无法继续接收开发机画面"}
                </p>
              </div>
              <div className="flex justify-center gap-2">
                <Button type="button" size="sm" onClick={onRetryConnection}>
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  重新连接
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={onDisconnect}>
                  关闭
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {/* Slim single-row macOS Modifier & Navigation Accessory Bar (direct typing goes straight to remote Mac) */}
      {keyboardOpen ? (
        <div
          className="flex shrink-0 items-center gap-1 border-t border-border bg-card px-1.5 pt-2 pb-[calc(var(--dev-mobile-keyboard-overlap-guard)+var(--dev-mobile-keyboard-gap))]"
          data-slot="remote-desktop-mobile-keyboard"
        >
          <div className="grid min-w-0 flex-1 grid-cols-9 gap-1">
            <KeyPill label="Esc" onClick={() => sendSpecialMobileKey("Escape")} />
            <KeyPill label="Tab" onClick={() => sendSpecialMobileKey("Tab")} />
            <KeyPill
              slot="remote-desktop-mod-cmd"
              label="⌘"
              symbol
              active={stickyCmd}
              onClick={() => setStickyCmd((v) => !v)}
            />
            <KeyPill
              slot="remote-desktop-mod-ctrl"
              label="⌃"
              symbol
              active={stickyCtrl}
              onClick={() => setStickyCtrl((v) => !v)}
            />
            <KeyPill
              slot="remote-desktop-mod-alt"
              label="⌥"
              symbol
              active={stickyAlt}
              onClick={() => setStickyAlt((v) => !v)}
            />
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
      {!landscape && !keyboardOpen ? (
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
            {DESKTOP_SHORTCUTS.map((shortcut) => (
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
          className="inset-x-2 max-h-[82dvh] w-auto overflow-y-auto rounded-t-xl border border-border/80 bg-background px-4 pb-[max(theme(spacing.4),env(safe-area-inset-bottom))] pt-3"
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
              <SheetHeader className="px-0 pb-2 pt-0 text-left">
                <SheetTitle>更多</SheetTitle>
              </SheetHeader>
              <div className="space-y-3 pb-1">
                <div className="flex items-center justify-between rounded-lg border border-border bg-muted/35 px-3.5 py-2.5 text-xs">
                  <span className="inline-flex items-center gap-2 font-medium text-foreground">
                    <span
                      className={cn(
                        "size-2 rounded-full",
                        session.transport === "p2p"
                          ? "bg-[var(--color-status-success)]"
                          : "bg-[var(--color-status-working)]",
                      )}
                      aria-hidden="true"
                    />
                    {session.transport === "p2p" ? "局域网直连" : "Relay 中继"}
                  </span>
                  <span className="tabular-nums text-muted-foreground">
                    {session.rttMs} ms · {session.resolution.height}p · {session.fps} fps
                  </span>
                </div>

                <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
                  {QUALITY_OPTIONS.map((opt) => {
                    const selected = session.quality === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => {
                          onQualityChange(opt.value);
                          onMoreSheetOpenChange(false);
                        }}
                        className="flex min-h-12 w-full items-center justify-between px-3.5 py-2.5 text-left active:bg-accent"
                      >
                        <span>
                          <span className="block text-sm font-medium text-foreground">
                            {opt.label}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {opt.description}
                          </span>
                        </span>
                        {selected ? (
                          <Check className="size-4 text-primary" aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>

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
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <span>触控手势</span>
                    <ChevronRight className="size-4" aria-hidden="true" />
                  </span>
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
