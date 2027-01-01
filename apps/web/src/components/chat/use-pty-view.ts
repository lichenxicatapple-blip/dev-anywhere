// PTY 视图编排 hook：把 3 个 controller（terminal / scroll / font-size）
// 的 bringup 顺序、命令式句柄、调试注册、image preview link provider 等横切关注点
// 集中到这里，让 chat-pty-view.tsx 退化为纯 JSX shell。
//
// 关键设计：单一 effect 在 attachPtyTerminalController 的 onTerminalReady 回调里
// 就近挂 scroll/debug——typed handshake（term 直接作为入参传入），跨 effect
// 没有隐式 ref 协议。font-size effect 因为依赖 store 状态独立 trigger 单独保留。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ClipboardEvent,
  DragEvent as ReactDragEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
  TouchEvent as ReactTouchEvent,
} from "react";
import type { ILinkProvider, Terminal } from "@xterm/xterm";
import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import { createXtermTerminal } from "@/lib/create-xterm";
import { xtermFixedDarkSearchDecorations } from "@/lib/xterm-theme";
import { applyPtyFontSize } from "@/lib/pty-font-size-controller";
import {
  adjustPtyGeometry,
  measurePtyFitGeometry,
  type PtyGeometry,
  type PtyResizeAction,
} from "@/lib/pty-fit-geometry";
import { attachPtyBufferRowIdentityTracker } from "@/lib/pty-buffer-row-identity";
import {
  attachPtyHistoryProjection,
  getRenderedPtyHistorySelectionLine,
} from "@/lib/pty-history-projection";
import {
  attachPtyManagedSelectionOverlay,
  type PtyManagedSelectionOverlayController,
  xtermSelectionToPtySelectionRange,
} from "@/lib/pty-managed-selection-overlay";
import { attachXtermRawInput } from "@/lib/pty-input";
import { isOnlyPtyNonTypingInput } from "@/lib/pty-non-typing-input";
import { attachPtyScrollController, type PtyScrollState } from "@/lib/pty-scroll-controller";
import { attachPtyTerminalController } from "@/lib/pty-terminal-controller";
import {
  markPtyTransportAttachReady,
  schedulePtyTransportAttach,
} from "@/lib/pty-transport-attach-scheduler";
import { registerMediaPreviewLinkProvider } from "@/lib/xterm-media-preview-links";
import { registerFileDownloadLinkProvider } from "@/lib/xterm-file-download-links";
import {
  activateXtermLinkAtPoint,
  hasXtermLinkAtPoint,
  type XtermLinkActivationPoint,
} from "@/lib/xterm-touch-link-activation";
import { getDownloadFileName, triggerFileDownload } from "@/lib/file-download-trigger";
import { uploadFilesAndShowToast } from "@/lib/file-upload-payload";
import { toast } from "@/components/toast";
import { createRafScheduler } from "@/lib/raf-scheduler";
import type { RafScheduler } from "@/lib/raf-scheduler";
import { useStore } from "zustand";
import type { ProxyRuntime } from "@/services/proxy-runtime";
import { ptyEntryKey } from "@/lib/pty-keepalive-cache";
import { useAppStore, type InputModePreference } from "@/stores/app-store";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useVisualViewportInsets } from "@/hooks/use-visual-viewport";
import { sendRemoteInputRaw } from "@/lib/ansi-keys";
import { encodePtyInputForTerminalModes } from "@/lib/pty-key-encoding";
import type { PtyScrollDebugProbe } from "@/lib/pty-scroll-debug-snapshot";
import {
  registerPtyDebugSnapshotProvider,
  registerPtyTerminalWindowAccessor,
  unregisterPtyDebugSnapshotProvider,
  unregisterPtyTerminalWindowAccessor,
} from "@/lib/pty-debug-snapshot";
import { buildPtyScrollDebugSnapshot } from "@/lib/pty-scroll-debug-snapshot";
import { serializeTerminalBuffer } from "@/lib/pty-serialize-buffer";
import { registerPtyLinkProvider, registerPtySerializer, registerPtyTerminal } from "@/test-hooks";
import { useMediaPreview } from "./media-preview";
import { usePtyConnectionState } from "./use-pty-connection-state";
import { shouldAutoFocusPtyInput, usePtyFocusState } from "./use-pty-focus-state";
import { usePtyFollowState } from "./use-pty-follow-state";
import {
  usePtySelectionController,
  type PtySelectionPathAction,
  type PtySelectionHandleKind,
  type PtySelectionHandleMetrics,
  type PtySelectionHandles,
} from "./use-pty-selection-controller";
import { usePtyScrollTraceEnabled } from "./use-pty-scroll-trace-enabled";
import { useTerminalPaste } from "./use-terminal-paste";

interface UsePtyViewOptions {
  runtime: ProxyRuntime;
  proxyId: string;
  sessionId: string;
  active?: boolean;
  containerEl: HTMLDivElement | null;
  spacerRef: RefObject<HTMLDivElement | null>;
  xtermHostRef: RefObject<HTMLDivElement | null>;
  selectionHandleLayerRef: RefObject<HTMLDivElement | null>;
  mobileControlsHeight: number;
}

interface PointerHandlers {
  onPointerDownCapture: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerMoveCapture: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerUpCapture: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerCancelCapture: (event: React.PointerEvent<HTMLDivElement>) => void;
  onTouchStartCapture: (event: React.TouchEvent<HTMLDivElement>) => void;
  onTouchMoveCapture: (event: React.TouchEvent<HTMLDivElement>) => void;
  onTouchEndCapture: (event: React.TouchEvent<HTMLDivElement>) => void;
  onTouchCancelCapture: (event: React.TouchEvent<HTMLDivElement>) => void;
  onContextMenuCapture: (event: React.MouseEvent<HTMLDivElement>) => void;
}

interface FocusHandlers {
  onFocusCapture: (event: React.FocusEvent<HTMLDivElement>) => void;
  onBlurCapture: (event: React.FocusEvent<HTMLDivElement>) => void;
}

interface UsePtyViewResult {
  scrollState: PtyScrollState;
  isAtBottom: boolean;
  hasNewFramesWhileAway: boolean;
  ptyInputFocused: boolean;
  showMobilePtyControls: boolean;
  touchEditingSurface: boolean;
  softKeyboardEditingSurface: boolean;
  physicalKeyboardMode: boolean;
  keyboardOffset: number;
  mobileControlsBottomInset: number;
  connectionReady: boolean;
  connectionOverlay: { connecting: boolean; subscribeDelayed: boolean };
  containerPaddingBottom: number;
  traceEnabled: boolean;
  findReady: boolean;
  findResultIndex: number;
  findResultCount: number;
  findNext: (query: string, incremental?: boolean) => boolean;
  findPrevious: (query: string) => boolean;
  clearFind: () => void;
  resizeTerminal: (action: PtyResizeAction) => void;
  scrollToBottom: (reason?: string, opts?: { force?: boolean }) => void;
  scrollToRatio: (ratio: number) => void;
  scrollToXRatio: (ratio: number) => void;
  clearNewFramesWhileAway: () => void;
  sendMobileInput: (data: string) => void;
  pasteMobileClipboard: () => void;
  handleTerminalContainerMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
  handlePasteCapture: (event: ClipboardEvent<HTMLDivElement>) => void;
  pointerHandlers: PointerHandlers;
  focusHandlers: FocusHandlers;
  ptySelectionToolbar: { left: number; top: number } | null;
  ptySelectionHandles: PtySelectionHandles | null;
  ptySelectionPathAction: PtySelectionPathAction | null;
  ptySelectionHandleMetrics: PtySelectionHandleMetrics;
  copyPtySelection: () => void;
  openPtySelectionPathAction: (disposition?: "download") => void;
  handlePtySelectionHandlePointerDown: (
    kind: PtySelectionHandleKind,
    event: ReactPointerEvent<HTMLElement>,
  ) => void;
  handlePtySelectionHandleTouchStart: (
    kind: PtySelectionHandleKind,
    event: ReactTouchEvent<HTMLElement>,
  ) => void;
  isPtyDragOver: boolean;
  handlePtyDragOver: (event: ReactDragEvent<HTMLDivElement>) => void;
  handlePtyDragLeave: (event: ReactDragEvent<HTMLDivElement>) => void;
  handlePtyDrop: (event: ReactDragEvent<HTMLDivElement>) => void;
}

interface ScrollControllerHandle {
  relayout: () => void;
  scrollToBottom: (reason?: string, opts?: { force?: boolean }) => void;
  preparePageResumeRestore: () => void;
  restorePageResume: () => boolean;
  captureReviewBeforeSnapshotReset: () => void;
  restoreReviewAfterSnapshot: () => void;
  scrollToRatio: (ratio: number) => void;
  scrollToXRatio: (ratio: number) => void;
  resetHorizontalScroll: (reason?: string, opts?: { holdUntilCursorVisible?: boolean }) => void;
  resumeHorizontalCursorFollow: (reason?: string) => void;
  markHorizontalLiveFramePending: () => void;
  markSelectionAutoscrollIntent: (reason?: string) => void;
  markHorizontalScrollIntent: (reason?: string) => void;
  traceRawInputFollowScheduled: (source?: string) => void;
  traceRawInputFollowFire: () => void;
  getDebugProbe: () => PtyScrollDebugProbe;
}

interface TerminalControllerHandle {
  dispose: () => void;
  setTransportActive: (active: boolean) => void;
}

interface MobilePtyControlsVisibilityInput {
  softKeyboardEditingSurface: boolean;
  ptyInputFocused: boolean;
  keyboardOpen: boolean;
}

interface PtyKeyboardFollowInput {
  controlsVisible: boolean;
  keyboardOpen: boolean;
  previous: {
    controlsVisible: boolean;
    keyboardOpen: boolean;
  };
}

interface PtyPhysicalKeyboardModeInput {
  touchEditingSurface: boolean;
  inputModePreference: InputModePreference;
  detectedPhysicalKeyboard: boolean;
  softKeyboardDetected: boolean;
}

interface PhysicalKeyboardActivityInput {
  active: boolean;
  touchEditingSurface: boolean;
  key: string;
  code: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  targetAcceptsPtyInput?: boolean;
}

interface PtyContainerPaddingInput {
  showMobilePtyControls: boolean;
  horizontalScrollable: boolean;
  mobileControlsHeight: number;
}

const HARDWARE_KEYBOARD_CONTROL_KEYS = new Set([
  "Enter",
  "Backspace",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Delete",
  "Home",
  "End",
]);

const PTY_SEARCH_OPTIONS: ISearchOptions = {
  caseSensitive: false,
  regex: false,
  wholeWord: false,
  decorations: xtermFixedDarkSearchDecorations,
};

export function shouldShowMobilePtyControlsForState({
  softKeyboardEditingSurface,
  ptyInputFocused,
  keyboardOpen,
}: MobilePtyControlsVisibilityInput): boolean {
  return softKeyboardEditingSurface && ptyInputFocused && keyboardOpen;
}

export function shouldForcePtyKeyboardFollow({
  controlsVisible,
  keyboardOpen,
  previous,
}: PtyKeyboardFollowInput): boolean {
  if (!controlsVisible) return false;
  return !previous.controlsVisible || (keyboardOpen && !previous.keyboardOpen);
}

export function resolvePtyPhysicalKeyboardMode({
  touchEditingSurface,
  inputModePreference,
  detectedPhysicalKeyboard,
  softKeyboardDetected,
}: PtyPhysicalKeyboardModeInput): boolean {
  if (!touchEditingSurface) return true;
  if (inputModePreference === "hardware") return true;
  if (inputModePreference === "touch") return false;
  return detectedPhysicalKeyboard && !softKeyboardDetected;
}

export function shouldTreatKeydownAsPhysicalKeyboardActivity({
  active,
  touchEditingSurface,
  key,
  code,
  altKey = false,
  ctrlKey = false,
  metaKey = false,
  isComposing = false,
  targetAcceptsPtyInput = true,
}: PhysicalKeyboardActivityInput): boolean {
  if (!active || !touchEditingSurface || !targetAcceptsPtyInput) return false;
  if (isComposing) return false;
  if (altKey || ctrlKey || metaKey) return false;
  if (!code || code === "Unidentified") return false;
  if (key.length === 1) return true;
  if (key === "Unidentified" || key === "Process" || key === "Dead") return false;
  return HARDWARE_KEYBOARD_CONTROL_KEYS.has(key);
}

const PTY_CONTAINER_BASE_PADDING_PX = 8;
const PTY_CONTAINER_HORIZONTAL_SCROLL_PADDING_PX = 32;

export function resolvePtyContainerPaddingBottom({
  showMobilePtyControls,
  horizontalScrollable,
  mobileControlsHeight,
}: PtyContainerPaddingInput): number {
  if (showMobilePtyControls) {
    return Math.ceil(Math.max(0, mobileControlsHeight)) + PTY_CONTAINER_BASE_PADDING_PX;
  }
  return horizontalScrollable
    ? PTY_CONTAINER_HORIZONTAL_SCROLL_PADDING_PX
    : PTY_CONTAINER_BASE_PADDING_PX;
}

export function rawInputForPhysicalKeyboardEvent(
  event: KeyboardEvent,
  modes?: { applicationCursorKeysMode: boolean },
): string | null {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.key.length === 1) return event.key;
  if (event.key === "Enter") return event.shiftKey ? "\n" : "\r";
  if (event.key === "Backspace") return "\x7f";
  if (event.key === "Tab") return event.shiftKey ? "\x1b[Z" : "\t";
  if (event.key === "Escape") return "\x1b";
  if (event.key === "ArrowUp") return encodePtyInputForTerminalModes("\x1b[A", modes);
  if (event.key === "ArrowDown") return encodePtyInputForTerminalModes("\x1b[B", modes);
  if (event.key === "ArrowRight") return encodePtyInputForTerminalModes("\x1b[C", modes);
  if (event.key === "ArrowLeft") return encodePtyInputForTerminalModes("\x1b[D", modes);
  if (event.key === "Delete") return "\x1b[3~";
  if (event.key === "Home") return "\x1b[H";
  if (event.key === "End") return "\x1b[F";
  return null;
}

export function usePtyView(options: UsePtyViewOptions): UsePtyViewResult {
  const {
    sessionId,
    proxyId,
    runtime,
    active = true,
    containerEl,
    spacerRef,
    xtermHostRef,
    selectionHandleLayerRef,
    mobileControlsHeight,
  } = options;
  const { ws, relay, context } = runtime;
  const sessionStore = context.session;
  const entryKey = ptyEntryKey(proxyId, sessionId);
  const sendInput = useCallback(
    (id: string, data: string) => sendRemoteInputRaw(id, data, ws),
    [ws],
  );

  // === sub-hooks (各自管自己的 state，互不依赖) ===
  const connection = usePtyConnectionState();
  const markDisconnected = connection.markDisconnected;
  const follow = usePtyFollowState();
  const traceEnabled = usePtyScrollTraceEnabled();
  const { openMediaPreview } = useMediaPreview();
  const openMediaPreviewRef = useRef(openMediaPreview);
  useLayoutEffect(() => {
    openMediaPreviewRef.current = openMediaPreview;
  }, [openMediaPreview]);
  // Keep xterm and selection handlers stable across Relay reconnects when
  // MediaPreviewHost rotates its binding-scoped window manager.
  const openPtyMediaPreview = useCallback((path: string, fallbackPath?: string) => {
    openMediaPreviewRef.current(path, fallbackPath);
  }, []);

  // === 私有 ref（仅供 hook 内部使用，不暴露给 JSX）===
  const terminalRef = useRef<Terminal | null>(null);
  const pendingResizeRef = useRef<PtyGeometry[]>([]);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const projectedSearchOverlayRef = useRef<PtyManagedSelectionOverlayController | null>(null);
  const projectedSearchActiveRef = useRef(false);
  const ptyTouchLinkProvidersRef = useRef<ILinkProvider[]>([]);
  const terminalControllerRef = useRef<TerminalControllerHandle | null>(null);
  const scrollControllerRef = useRef<ScrollControllerHandle | null>(null);
  const activeRef = useRef(active);
  const previousActiveRef = useRef(active);
  const readyRef = useRef(false);
  const transportAvailableRef = useRef(false);
  const pendingNewFrameRef = useRef(false);
  const userHasVerticalScrollIntentRef = useRef(false);
  const lastFrameWriteAtRef = useRef<number | null>(null);
  const relayoutSchedulerRef = useRef<RafScheduler | null>(null);
  const rawInputFollowSchedulerRef = useRef<RafScheduler | null>(null);
  const pendingRawInputFollowRef = useRef<{ reason: string; force: boolean } | null>(null);
  const keyboardFollowStateRef = useRef({ keyboardOpen: false, controlsVisible: false });
  const physicalKeyboardModeRef = useRef(false);
  const ptySelectionActiveRef = useRef(false);
  const pageResumePendingRef = useRef(false);
  const mobileLayoutDebugRef = useRef({
    keyboardOffset: 0,
    hasSeenSoftKeyboard: false,
    showMobilePtyControls: false,
    touchEditingSurface: false,
    ptyInputFocused: false,
    containerPaddingBottom: 0,
    mobileControlsBottomInset: 0,
  });
  // === 视图层状态 ===
  const [scrollState, setScrollState] = useState<PtyScrollState>({
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 0,
    scrollWidth: 0,
    clientHeight: 0,
    clientWidth: 0,
    scrollable: false,
    horizontalScrollable: false,
  });
  const [hasSeenSoftKeyboard, setHasSeenSoftKeyboard] = useState(false);
  const [findReady, setFindReady] = useState(false);
  const debugSnapshot = useRef<Parameters<typeof registerPtyDebugSnapshotProvider>[0] | null>(null);
  useLayoutEffect(() => {
    if (!active) return;
    registerPtyTerminalWindowAccessor(() => terminalRef.current);
    registerPtyDebugSnapshotProvider(() => debugSnapshot.current?.() ?? null);
    return () => {
      unregisterPtyTerminalWindowAccessor();
      unregisterPtyDebugSnapshotProvider();
    };
  }, [active]);
  const [findResult, setFindResult] = useState({ resultIndex: -1, resultCount: 0 });
  const connected = useStore(context.connection, (s) => s.connected);
  const proxyOnline = useStore(context.connection, (s) => s.proxyOnline);
  const bindingId = useStore(context.web, (s) => s.authoritative?.scope.bindingId);
  const attachedBinding = useRef(bindingId);
  const ptyFontSize = useAppStore((s) => s.ptyFontSize);
  const inputModePreference = useAppStore((s) => s.inputModePreference);
  const adaptiveInputModality = useAppStore((s) => s.adaptiveInputModality);
  const setAdaptiveInputModality = useAppStore((s) => s.setAdaptiveInputModality);
  const detectedPhysicalKeyboard = adaptiveInputModality === "hardware";
  const touchEditingSurface = useMediaQuery("(pointer: coarse), (hover: none)");
  const { bottomOffset: detectedKeyboardOffset, layoutBottomInset } = useVisualViewportInsets();
  const forceHardwareInput = inputModePreference === "hardware";
  const physicalKeyboardMode = resolvePtyPhysicalKeyboardMode({
    touchEditingSurface,
    inputModePreference,
    detectedPhysicalKeyboard,
    softKeyboardDetected: detectedKeyboardOffset > 0,
  });
  const softKeyboardEditingSurface = touchEditingSurface && !physicalKeyboardMode;
  const keyboardOffset = physicalKeyboardMode ? 0 : detectedKeyboardOffset;
  const keyboardOpen = keyboardOffset > 0;
  const mobileControlsBottomInset = physicalKeyboardMode ? 0 : layoutBottomInset;
  const [terminalRuntimeStarted, setTerminalRuntimeStarted] = useState(
    () => connected && proxyOnline,
  );
  physicalKeyboardModeRef.current = physicalKeyboardMode;

  // Event/RAF callbacks must observe the render that scheduled them. Effects
  // run later and can leave the previous session's readiness visible during a
  // keepalive activation transition.
  activeRef.current = active;
  readyRef.current = connection.ready;
  transportAvailableRef.current = connected && proxyOnline;

  const canAcceptInput = useCallback((): boolean => {
    return (
      activeRef.current &&
      context.isForeground() &&
      !useAppStore.getState().proxySwitchTarget &&
      readyRef.current &&
      transportAvailableRef.current
    );
  }, [context]);

  const resizeTerminal = useCallback(
    (action: PtyResizeAction): void => {
      const session = sessionStore
        .getState()
        .sessions.find((entry) => entry.sessionId === sessionId);
      if (session?.mode !== "pty" || session.ptyOwner !== "proxy-hosted") return;
      const terminal = terminalRef.current;
      const host = xtermHostRef.current;
      if (!canAcceptInput() || !terminal || !host || !containerEl || !relay) {
        toast.error("终端尚未就绪");
        return;
      }
      // Count every click even while earlier resize events are still in transit.
      const current = pendingResizeRef.current.at(-1) ?? terminal;
      const geometry =
        action === "fit"
          ? measurePtyFitGeometry(containerEl, host, terminal)
          : adjustPtyGeometry(current, action);
      if (!geometry) {
        toast.error("无法获取终端显示区域的尺寸");
        return;
      }
      if (geometry.cols === current.cols && geometry.rows === current.rows) {
        return;
      }
      // The worker owns the resize; its ordered event updates every attached browser.
      if (!relay.sendControl({ type: "terminal_resize_request", sessionId, ...geometry })) {
        toast.error("终端尺寸调整失败，请检查连接");
      } else {
        pendingResizeRef.current.push(geometry);
        sessionStore.getState().setPtyGeometry(sessionId, geometry);
      }
    },
    [canAcceptInput, containerEl, relay, sessionId, sessionStore, xtermHostRef],
  );

  useEffect(() => {
    if (!active || !connection.ready || !connected || !proxyOnline) pendingResizeRef.current = [];
    const current = pendingResizeRef.current.at(-1) ?? terminalRef.current;
    sessionStore
      .getState()
      .setPtyGeometry(
        sessionId,
        connection.ready && connected && proxyOnline && current
          ? { cols: current.cols, rows: current.rows }
          : null,
      );
  }, [active, connection.ready, connected, proxyOnline, sessionId, sessionStore]);

  // First connection boots the expensive xterm/view graph. Transient relay/proxy outages only
  // detach its transport; keeping this latch true avoids destroying and rebuilding every cached
  // terminal on each reconnect.
  useEffect(() => {
    if (connected && proxyOnline) setTerminalRuntimeStarted(true);
  }, [connected, proxyOnline]);

  useEffect(() => {
    if (keyboardOffset > 0) setHasSeenSoftKeyboard(true);
  }, [keyboardOffset]);
  const focus = usePtyFocusState({ containerEl, xtermHostRef, terminalRef });
  const {
    ptyInputFocused,
    suppressPtyFocus,
    focusPtyInput,
    handleFocusCapture,
    handleBlurCapture,
  } = focus;
  const showMobilePtyControls = shouldShowMobilePtyControlsForState({
    softKeyboardEditingSurface,
    ptyInputFocused,
    keyboardOpen,
  });

  mobileLayoutDebugRef.current = {
    keyboardOffset,
    hasSeenSoftKeyboard,
    showMobilePtyControls,
    touchEditingSurface,
    ptyInputFocused,
    containerPaddingBottom: mobileLayoutDebugRef.current.containerPaddingBottom,
    mobileControlsBottomInset,
  };

  const clearNewFramesWhileAway = follow.clearNewFramesWhileAway;

  // === scheduler（首次访问 lazy 创建，组件卸载时清理）===
  if (!relayoutSchedulerRef.current) {
    relayoutSchedulerRef.current = createRafScheduler(() => {
      scrollControllerRef.current?.relayout();
    });
  }
  const cancelPendingResumeForLiveFollow = useCallback((): void => {
    pageResumePendingRef.current = false;
  }, []);

  if (!rawInputFollowSchedulerRef.current) {
    rawInputFollowSchedulerRef.current = createRafScheduler(() => {
      const pending = pendingRawInputFollowRef.current ?? { reason: "rawInput", force: false };
      pendingRawInputFollowRef.current = null;
      if (pending.force) cancelPendingResumeForLiveFollow();
      scrollControllerRef.current?.traceRawInputFollowFire();
      scrollControllerRef.current?.scrollToBottom(
        pending.reason,
        pending.force ? { force: true } : undefined,
      );
      clearNewFramesWhileAway();
    });
  }

  const rememberHiddenPtyState = useCallback((): void => {
    if (pageResumePendingRef.current) return;
    pageResumePendingRef.current = true;
    scrollControllerRef.current?.preparePageResumeRestore();
  }, []);

  const scheduleResumeRestore = useCallback((): void => {
    if (!pageResumePendingRef.current || document.visibilityState === "hidden") return;
    // Activation is a one-shot semantic transition, not a render retry. If reconnect has not
    // attached the replacement controller yet, onTerminalReady consumes the same marker later.
    if (!activeRef.current || !readyRef.current) return;
    const scroll = scrollControllerRef.current;
    if (!scroll) return;
    const restoredReview = scroll.restorePageResume();
    if (!restoredReview) clearNewFramesWhileAway();
    pageResumePendingRef.current = false;
  }, [clearNewFramesWhileAway]);

  useEffect(() => {
    return () => {
      relayoutSchedulerRef.current?.dispose();
      rawInputFollowSchedulerRef.current?.dispose();
      relayoutSchedulerRef.current = null;
      rawInputFollowSchedulerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const handleVisibilityChange = (): void => {
      if (document.visibilityState === "hidden") {
        rememberHiddenPtyState();
        return;
      }
      scheduleResumeRestore();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", rememberHiddenPtyState);
    window.addEventListener("pageshow", scheduleResumeRestore);
    window.addEventListener("focus", scheduleResumeRestore);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", rememberHiddenPtyState);
      window.removeEventListener("pageshow", scheduleResumeRestore);
      window.removeEventListener("focus", scheduleResumeRestore);
    };
  }, [rememberHiddenPtyState, scheduleResumeRestore]);

  useLayoutEffect(() => {
    const wasActive = previousActiveRef.current;
    previousActiveRef.current = active;
    if (!active) {
      if (wasActive) {
        rememberHiddenPtyState();
        if (
          document.activeElement instanceof HTMLElement &&
          containerEl?.contains(document.activeElement)
        ) {
          document.activeElement.blur();
        }
      }
      return;
    }
    // Activation and reconnect readiness are separate transitions. If the
    // entry became active first, consume the pending restore when ready turns
    // true instead of requiring another active edge that will never arrive.
    if ((!wasActive || pageResumePendingRef.current) && connection.ready) {
      scheduleResumeRestore();
    }
  }, [active, connection.ready, containerEl, rememberHiddenPtyState, scheduleResumeRestore]);

  const scheduleRawInputFollow = useCallback(
    (source: string = "rawInput", opts?: { force?: boolean }): void => {
      const previous = pendingRawInputFollowRef.current;
      const force = previous?.force === true || opts?.force === true;
      pendingRawInputFollowRef.current = {
        reason: opts?.force === true || !previous ? source : previous.reason,
        force,
      };
      scrollControllerRef.current?.traceRawInputFollowScheduled(source);
      rawInputFollowSchedulerRef.current?.schedule();
    },
    [],
  );

  const followHorizontalScrollAfterInput = useCallback((data: string, reason: string): void => {
    if (!data || isOnlyPtyNonTypingInput(data)) return;
    scrollControllerRef.current?.resumeHorizontalCursorFollow(reason);
    if (!data.includes("\r") && !data.includes("\n")) return;
    // The terminal cursor still points at the submitted line until remote echo arrives. Keep the
    // line-start viewport stable through intervening render frames, then resume horizontal follow
    // as soon as the new cursor becomes visible.
    scrollControllerRef.current?.resetHorizontalScroll(reason, {
      holdUntilCursorVisible: true,
    });
  }, []);

  const getPtyPlainEnterBehavior = useCallback((): "submit" | "linefeed" => {
    return physicalKeyboardModeRef.current ? "submit" : "linefeed";
  }, []);

  const isPtyPhysicalKeyboardMode = useCallback((): boolean => {
    return physicalKeyboardModeRef.current;
  }, []);

  useEffect(() => {
    if (!active || inputModePreference !== "auto" || !touchEditingSurface) return;

    const targetAcceptsPtyInput = (target: EventTarget | null): boolean => {
      const host = xtermHostRef.current;
      const container = containerEl;
      if (!(target instanceof Node)) return target === window;
      if (host?.contains(target)) return true;
      if (target === document.body || target === document.documentElement) return true;
      if (!container?.contains(target)) return false;
      if (!(target instanceof HTMLElement)) return true;
      return (
        target.closest(
          'a,button,input,textarea,select,[contenteditable="true"],[role="button"],[role="textbox"]',
        ) === null
      );
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!canAcceptInput()) return;
      if (
        !shouldTreatKeydownAsPhysicalKeyboardActivity({
          active: activeRef.current,
          touchEditingSurface,
          key: event.key,
          code: event.code,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          isComposing: event.isComposing,
          targetAcceptsPtyInput: targetAcceptsPtyInput(event.target),
        })
      ) {
        return;
      }

      setAdaptiveInputModality("hardware");
      physicalKeyboardModeRef.current = true;
      terminalRef.current?.focus();

      const host = xtermHostRef.current;
      if (event.target instanceof Node && host?.contains(event.target)) return;
      const raw = rawInputForPhysicalKeyboardEvent(event, terminalRef.current?.modes);
      if (!raw || !canAcceptInput()) return;
      event.preventDefault();
      event.stopPropagation();
      sendInput(sessionId, raw);
      scheduleRawInputFollow("physicalKeyboard");
      followHorizontalScrollAfterInput(raw, "physicalKeyboardEnter");
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    active,
    canAcceptInput,
    containerEl,
    inputModePreference,
    followHorizontalScrollAfterInput,
    scheduleRawInputFollow,
    sessionId,
    sendInput,
    setAdaptiveInputModality,
    touchEditingSurface,
    xtermHostRef,
  ]);

  const downloadPtyPath = useCallback(
    (path: string, fallbackPath?: string): void => {
      if (!relay) {
        toast.error("请先连接开发机");
        return;
      }
      const toastId = toast.loading(`正在下载 ${getDownloadFileName(path)}`);
      void triggerFileDownload({ relay, sessionId, path, fallbackPath, toastId })
        .then((result) => {
          if (result.ok) toast.success(`已开始下载 ${result.path}`, { id: toastId });
          else if ("cancelled" in result) toast.dismiss(toastId);
          else toast.error(result.error, { id: toastId });
        })
        .catch((err: unknown) => {
          toast.error(err instanceof Error ? err.message : String(err), { id: toastId });
        });
    },
    [relay, sessionId],
  );

  const handlePtyTap = useCallback((point: XtermLinkActivationPoint): boolean => {
    const term = terminalRef.current;
    if (!term) return false;
    return activateXtermLinkAtPoint(term, ptyTouchLinkProvidersRef.current, point);
  }, []);

  const isPtyTapCandidate = useCallback((point: { clientX: number; clientY: number }): boolean => {
    const term = terminalRef.current;
    if (!term) return false;
    return hasXtermLinkAtPoint(term, ptyTouchLinkProvidersRef.current, point);
  }, []);

  const selection = usePtySelectionController({
    sessionId,
    terminalRef,
    xtermHostRef,
    selectionHandleLayerRef,
    scrollControllerRef,
    containerEl,
    keyboardOffset,
    ptyFontSize,
    suppressPtyFocus,
    focusPtyInput,
    onTap: handlePtyTap,
    isTapCandidate: isPtyTapCandidate,
    onDownloadPath: downloadPtyPath,
    onPreviewPath: openPtyMediaPreview,
  });
  const clearManagedPtySelection = selection.clearManagedPtySelection;
  const clearPtySelection = selection.clearPtySelection;
  ptySelectionActiveRef.current = selection.hasPtySelection();

  const refreshProjectedSearchSelection = useCallback((): void => {
    const term = terminalRef.current;
    const overlay = projectedSearchOverlayRef.current;
    const range =
      projectedSearchActiveRef.current && term
        ? xtermSelectionToPtySelectionRange(term.getSelectionPosition(), term.cols)
        : null;
    overlay?.render(range);
  }, []);

  const handleTerminalPasteCapture = useTerminalPaste({
    sessionId,
    runtime,
    canAcceptInput,
    terminalRef,
    onAfterPaste: () => scheduleRawInputFollow("paste"),
  });
  const handlePasteCapture = useCallback(
    (event: ClipboardEvent<HTMLDivElement>): void => {
      if (!canAcceptInput()) {
        event.preventDefault();
        return;
      }
      // Native-menu paste has no keydown to dismiss the previous terminal selection.
      clearPtySelection();
      handleTerminalPasteCapture(event);
    },
    [canAcceptInput, clearPtySelection, handleTerminalPasteCapture],
  );

  // 拖拽任意文件到终端容器: 上传后把 "@<path> " 写到 PTY stdin, 与 chat-header
  // upload menu 同样形状。dragover 必须 preventDefault 否则浏览器拒绝触发 drop。
  const [isPtyDragOver, setIsPtyDragOver] = useState(false);
  const handlePtyDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>): void => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setIsPtyDragOver((current) => (current ? current : true));
  }, []);
  const handlePtyDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>): void => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsPtyDragOver(false);
  }, []);
  const handlePtyDrop = useCallback(
    async (event: ReactDragEvent<HTMLDivElement>): Promise<void> => {
      const files = Array.from(event.dataTransfer.files);
      if (files.length === 0) return;
      event.preventDefault();
      setIsPtyDragOver(false);
      if (!canAcceptInput()) return;
      if (!relay) {
        toast.error("请先连接开发机");
        return;
      }
      const targetTerminal = terminalRef.current;
      const uploaded = await uploadFilesAndShowToast({ relay, sessionId, files });
      if (uploaded.length > 0 && canAcceptInput()) {
        sendInput(sessionId, uploaded.map(({ path }) => `@${path} `).join(""));
        if (targetTerminal && terminalRef.current === targetTerminal) {
          scrollControllerRef.current?.resumeHorizontalCursorFollow("dropUpload");
          scheduleRawInputFollow("dropUpload");
        }
      }
    },
    [canAcceptInput, relay, scheduleRawInputFollow, sendInput, sessionId],
  );

  const handleTerminalContainerMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>): void => {
      if (!canAcceptInput()) {
        event.preventDefault();
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest(".xterm")) return;
      // 空白 spacer 区域不是 xterm DOM。浏览器默认 mousedown 会把焦点从 xterm
      // helper textarea 移到 body，导致后续方向键 / Enter 不再进入 PTY。
      event.preventDefault();
      terminalRef.current?.focus();
    },
    [canAcceptInput],
  );

  // === persistent controller graph：单 effect 编排 terminal / scroll ===
  // attachPtyTerminalController 的 onTerminalReady 是 typed handshake：term 在 callback
  // 入参里直接给到，不再依赖 React 重渲染让下游 effect 通过 ref 读到。所有 terminal
  // 衍生 wiring（image link / debug 注册 / scroll-controller）
  // 都在这个 callback 内一并挂载。terminalRuntimeStarted 是单向 latch：首次连上后，
  // reconnect 只替换 transport，不销毁 xterm/scroll/search/字体监听这棵昂贵视图图谱。
  useEffect(() => {
    if (!terminalRuntimeStarted) return;
    const host = xtermHostRef.current;
    const container = containerEl;
    const spacer = spacerRef.current;
    if (!host || !ws || !relay || !container || !spacer) return;

    let mediaLinkDispose: (() => void) | null = null;
    let fileDownloadLinkDispose: (() => void) | null = null;
    let scrollDispose: (() => void) | null = null;
    let historyProjectionDispose: (() => void) | null = null;
    let searchResultsRegistration: { dispose(): void } | null = null;
    let searchSelectionRegistration: { dispose(): void } | null = null;
    let resizeRegistration: { dispose(): void } | null = null;
    let projectedSearchOverlay: PtyManagedSelectionOverlayController | null = null;
    let terminalSerializeAddon:
      | Awaited<ReturnType<typeof createXtermTerminal>>["serializeAddon"]
      | null = null;

    const onFramePending = (): void => {
      pendingNewFrameRef.current = true;
      scrollControllerRef.current?.markHorizontalLiveFramePending();
      if (userHasVerticalScrollIntentRef.current && !follow.hasNewFramesWhileAwayRef.current) {
        follow.setHasNewFramesWhileAway(true);
      }
    };

    const onFrameWritten = (): void => {
      lastFrameWriteAtRef.current = performance.now();
      relayoutSchedulerRef.current?.schedule();
    };

    const onRawInput = (data: string): void => {
      if (isOnlyPtyNonTypingInput(data)) return;
      scheduleRawInputFollow("rawInput", { force: true });
      followHorizontalScrollAfterInput(data, "rawInputEnter");
    };

    const termCtrl = attachPtyTerminalController({
      host,
      sessionId,
      ws,
      relay,
      // 软键盘场景进入会话时不自动聚焦 xterm helper textarea, 否则 Android/iOS 立刻起
      // IME 把视口压成一半, 用户还没看清当前 PTY 内容键盘已遮；强制实体键盘时保留 RAF auto-focus。
      // 用户想敲字仍可点 PTY 区域 (handleTerminalContainerMouseDown / pointerdown 都挂了
      // terminal.focus)。
      scheduleAutoFocus: softKeyboardEditingSurface
        ? () => {}
        : (callback) => {
            requestAnimationFrame(() => {
              if (canAcceptInput() && shouldAutoFocusPtyInput(xtermHostRef.current)) callback();
            });
          },
      createTerminal: async (terminalHost) => {
        const result = await createXtermTerminal(terminalHost, {
          fontSize: useAppStore.getState().ptyFontSize,
        });
        terminalSerializeAddon = result.serializeAddon;
        return result;
      },
      attachRawInput: (term, rawSessionId, rawOptions) =>
        attachXtermRawInput(term, rawSessionId, {
          ...rawOptions,
          sendInput,
          getPlainEnterBehavior: getPtyPlainEnterBehavior,
          isPhysicalKeyboardMode: isPtyPhysicalKeyboardMode,
          physicalKeyboardMode: forceHardwareInput,
          isCodexSession: () =>
            sessionStore
              .getState()
              .sessions.some(
                (session) =>
                  session.sessionId === rawSessionId &&
                  session.kind === "agent" &&
                  session.provider === "codex",
              ),
        }),
      isInputEnabled: canAcceptInput,
      canFocus: canAcceptInput,
      onBeforeSnapshotReset: () => scrollControllerRef.current?.captureReviewBeforeSnapshotReset(),
      onSnapshotParsed: () => scrollControllerRef.current?.restoreReviewAfterSnapshot(),
      onTerminalReady: (term) => {
        // A rebuilt Terminal is a new buffer identity. Managed ranges, captured selection rows,
        // markers and overlay listeners from the previous instance must never cross that boundary.
        clearPtySelection();
        const xterm = term as Terminal;
        terminalRef.current = xterm;
        pendingResizeRef.current = [];
        resizeRegistration = xterm.onResize(({ cols, rows }) => {
          const pending = pendingResizeRef.current;
          const index = pending.findIndex((size) => size.cols === cols && size.rows === rows);
          // Retire acknowledged requests; a different size came from another viewer or a snapshot.
          pendingResizeRef.current = index >= 0 ? pending.slice(index + 1) : [];
          if (readyRef.current && transportAvailableRef.current) {
            sessionStore
              .getState()
              .setPtyGeometry(sessionId, pendingResizeRef.current.at(-1) ?? { cols, rows });
          }
        });
        const searchAddon = new SearchAddon({ highlightLimit: 1000 });
        xterm.loadAddon(searchAddon);
        searchAddonRef.current = searchAddon;
        searchResultsRegistration = searchAddon.onDidChangeResults((result) => {
          setFindResult(result);
          refreshProjectedSearchSelection();
        });
        setFindReady(true);
        const mediaLinkRegistration = registerMediaPreviewLinkProvider(xterm, openPtyMediaPreview);
        mediaLinkDispose = mediaLinkRegistration.dispose;
        registerPtyLinkProvider(entryKey, "image-preview", mediaLinkRegistration.provider);
        const fileDownloadLinkRegistration = registerFileDownloadLinkProvider(
          xterm,
          downloadPtyPath,
        );
        fileDownloadLinkDispose = fileDownloadLinkRegistration.dispose;
        registerPtyLinkProvider(entryKey, "file-download", fileDownloadLinkRegistration.provider);
        ptyTouchLinkProvidersRef.current = [
          mediaLinkRegistration.provider,
          fileDownloadLinkRegistration.provider,
        ];
        registerPtySerializer(entryKey, () => serializeTerminalBuffer(xterm));
        registerPtyTerminal(entryKey, xterm);
        const bufferRowIdentity = attachPtyBufferRowIdentityTracker(xterm);
        const historyProjection = attachPtyHistoryProjection(host, {
          serializeRangeAsHtml: (startLine, endLine) =>
            terminalSerializeAddon?.serializeAsHTML({
              range: {
                startLine,
                endLine: Math.min(endLine, Math.max(0, xterm.buffer.active.length - 1)),
                startCol: 0,
              },
              includeGlobalBackground: true,
              onlySelection: false,
              scrollback: 0,
            }) ?? "",
          getSerializedCell: (line, column) => {
            const cell = xterm.buffer.active.getLine(line)?.getCell(column);
            if (!cell) return null;
            return {
              text: cell.getWidth() === 0 ? "" : cell.getChars() || " ",
              isDim: Boolean(cell.isDim()),
              isRenderedFgRGB: cell.isInverse() ? cell.isBgRGB() : cell.isFgRGB(),
            };
          },
          getSelectionLine: (line) => xterm.buffer.active.getLine(line) ?? null,
          getBufferRowIdentityOffset: bufferRowIdentity.getOffset,
        });
        historyProjectionDispose = () => {
          historyProjection.dispose();
          bufferRowIdentity.dispose();
        };

        const shouldRestorePageResumeOnAttach = pageResumePendingRef.current;
        if (shouldRestorePageResumeOnAttach) {
          userHasVerticalScrollIntentRef.current = false;
        }

        const scrollCtrl = attachPtyScrollController({
          container,
          spacer,
          host,
          term: xterm,
          hasNewFrame: () => pendingNewFrameRef.current,
          consumeNewFrame: () => {
            pendingNewFrameRef.current = false;
          },
          hasNewFramesWhileAway: () => follow.hasNewFramesWhileAwayRef.current,
          setNewFramesWhileAway: follow.setHasNewFramesWhileAway,
          onAtBottomChange: follow.handleAtBottomChange,
          onScrollStateChange: setScrollState,
          initialUserHasVerticalScrollIntent: userHasVerticalScrollIntentRef.current,
          onUserVerticalScrollIntentChange: (value) => {
            userHasVerticalScrollIntentRef.current = value;
          },
          onTouchReviewStart: suppressPtyFocus,
          onHistoryProjectionChange: (projection) => {
            const rendered = historyProjection.render(projection);
            if (rendered) refreshProjectedSearchSelection();
            return rendered;
          },
          getBufferRowIdentityOffset: bufferRowIdentity.getOffset,
        });
        scrollControllerRef.current = scrollCtrl;
        scrollDispose = scrollCtrl.dispose;
        projectedSearchOverlay = attachPtyManagedSelectionOverlay({
          terminal: xterm,
          container,
          getLine: (row) =>
            getRenderedPtyHistorySelectionLine(host, row) ??
            xterm.buffer.active.getLine(row) ??
            null,
          resolveRange: () =>
            projectedSearchActiveRef.current
              ? xtermSelectionToPtySelectionRange(xterm.getSelectionPosition(), xterm.cols)
              : null,
          projectionOnly: true,
          overlaySlot: "pty-search-selection-overlay",
          segmentSlot: "pty-search-selection-segment",
          selectionBackground: xtermFixedDarkSearchDecorations.activeMatchBackground,
          borderColor: xtermFixedDarkSearchDecorations.activeMatchBorder,
          opacity: "0.62",
        });
        projectedSearchOverlayRef.current = projectedSearchOverlay;
        searchSelectionRegistration = xterm.onSelectionChange(refreshProjectedSearchSelection);
        refreshProjectedSearchSelection();
        if (shouldRestorePageResumeOnAttach) {
          scrollCtrl.preparePageResumeRestore();
          scheduleResumeRestore();
        }

        debugSnapshot.current = () => {
          const rectOf = (el: Element | null) => {
            if (!el) return null;
            const rect = el.getBoundingClientRect();
            return {
              top: rect.top,
              bottom: rect.bottom,
              height: rect.height,
              left: rect.left,
              right: rect.right,
              width: rect.width,
            };
          };
          const controls = document.querySelector('[data-slot="pty-mobile-controls"]');
          const chatRoot = document.querySelector("[data-keyboard-offset]");
          const visualViewport = window.visualViewport;
          const controlsRect = rectOf(controls);
          const visualBottom = visualViewport?.height ?? window.innerHeight;
          return {
            ...buildPtyScrollDebugSnapshot(scrollCtrl.getDebugProbe, {
              container,
              spacer,
              host,
              term: xterm,
            }),
            mobileLayout: {
              ...mobileLayoutDebugRef.current,
              window: {
                innerHeight: window.innerHeight,
                outerHeight: window.outerHeight,
                documentClientHeight: document.documentElement.clientHeight,
              },
              visualViewport: visualViewport
                ? {
                    height: visualViewport.height,
                    width: visualViewport.width,
                    offsetTop: visualViewport.offsetTop,
                    pageTop: visualViewport.pageTop,
                    scale: visualViewport.scale,
                  }
                : null,
              chatRoot: {
                dataKeyboardOffset: chatRoot?.getAttribute("data-keyboard-offset") ?? null,
                rect: rectOf(chatRoot),
              },
              ptyViewRect: rectOf(container.parentElement),
              containerRect: rectOf(container),
              controlsRect,
              controlsOverflowBelowVisualViewport:
                controlsRect === null ? null : controlsRect.bottom - visualBottom,
              activeElement:
                document.activeElement instanceof HTMLElement
                  ? {
                      tag: document.activeElement.tagName,
                      ariaLabel: document.activeElement.getAttribute("aria-label"),
                      slot: document.activeElement
                        .closest("[data-slot]")
                        ?.getAttribute("data-slot"),
                    }
                  : null,
            },
            frame: {
              lastWriteAt: lastFrameWriteAtRef.current,
              pendingNewFrame: pendingNewFrameRef.current,
            },
          };
        };
      },
      onFramePending,
      onFrameWritten,
      onRawInput,
      onError: (err) => {
        markPtyTransportAttachReady(entryKey);
        const message = err instanceof Error ? err.message : String(err);
        if (activeRef.current && context.isForeground()) toast.error(`终端初始化失败：${message}`);
      },
      connectTransportInitially: connected && proxyOnline,
      ...connection.transport,
      onReady: () => {
        pendingResizeRef.current = [];
        const terminal = terminalRef.current;
        if (terminal) {
          sessionStore.getState().setPtyGeometry(sessionId, {
            cols: terminal.cols,
            rows: terminal.rows,
          });
        }
        connection.transport.onReady();
        markPtyTransportAttachReady(entryKey);
      },
    });
    terminalControllerRef.current = termCtrl;

    return () => {
      projectedSearchActiveRef.current = false;
      searchSelectionRegistration?.dispose();
      resizeRegistration?.dispose();
      pendingResizeRef.current = [];
      sessionStore.getState().setPtyGeometry(sessionId, null);
      projectedSearchOverlay?.dispose();
      if (projectedSearchOverlayRef.current === projectedSearchOverlay) {
        projectedSearchOverlayRef.current = null;
      }
      clearPtySelection();
      scrollDispose?.();
      historyProjectionDispose?.();
      searchResultsRegistration?.dispose();
      debugSnapshot.current = null;
      mediaLinkDispose?.();
      fileDownloadLinkDispose?.();
      registerPtyLinkProvider(entryKey, "image-preview", null);
      registerPtyLinkProvider(entryKey, "file-download", null);
      ptyTouchLinkProvidersRef.current = [];
      registerPtySerializer(entryKey, null);
      registerPtyTerminal(entryKey, null);
      searchAddonRef.current = null;
      setFindReady(false);
      setFindResult({ resultIndex: -1, resultCount: 0 });
      termCtrl.dispose();
      terminalRef.current = null;
      scrollControllerRef.current = null;
      terminalControllerRef.current = null;
    };
    // 故意只列 follow.handleAtBottomChange / .hasNewFramesWhileAwayRef /
    // .setHasNewFramesWhileAway 三个子字段而不是整个 follow 对象。
    //
    // usePtyFollowState 每次都返回一个新对象字面量, follow 的 === 引用每次父级
    // re-render 都不相等; 真把 follow 列进 deps 会让本 effect 每次父 render 都
    // tear down + rebuild xterm Terminal / scroll-controller,
    // 极贵且闪屏。
    //
    // 子字段反过来是 useCallback / RefObject / useState setter, React 保证引用
    // 稳定, 列子字段才是真正的"effect 何时该重跑"。lint 规则机械化, 不识别这种
    // sub-field stability 模式, 因此 disable。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    sessionId,
    entryKey,
    context,
    terminalRuntimeStarted,
    ws,
    relay,
    sessionStore,
    sendInput,
    containerEl,
    spacerRef,
    xtermHostRef,
    connection.transport,
    follow.handleAtBottomChange,
    follow.hasNewFramesWhileAwayRef,
    follow.setHasNewFramesWhileAway,
    canAcceptInput,
    forceHardwareInput,
    getPtyPlainEnterBehavior,
    isPtyPhysicalKeyboardMode,
    downloadPtyPath,
    openPtyMediaPreview,
    suppressPtyFocus,
    scheduleRawInputFollow,
    scheduleResumeRestore,
    followHorizontalScrollAfterInput,
    clearPtySelection,
    refreshProjectedSearchSelection,
  ]);

  // Network ownership is intentionally separate from the persistent terminal/view graph above.
  // The visible PTY resumes immediately; hidden kept-alive PTYs are admitted one per animation
  // frame so their snapshot parsing/layout cannot monopolize the connection UI's main thread.
  useEffect(() => {
    if (!terminalRuntimeStarted) return;
    const controller = terminalControllerRef.current;
    if (!controller) return;
    // A proxy replacement may rotate the binding without closing the client
    // WS. React may also coalesce the offline/online edges of a fast recovery.
    // Preserve xterm and reset only the stream tied to the old binding.
    const replaced = attachedBinding.current && attachedBinding.current !== bindingId;
    attachedBinding.current = bindingId;
    if (!connected || !proxyOnline || replaced) {
      markDisconnected();
      markPtyTransportAttachReady(entryKey);
      controller.setTransportActive(false);
      if (!connected || !proxyOnline || !bindingId) return;
    }
    if (readyRef.current && !replaced) {
      controller.setTransportActive(true);
      return;
    }
    return schedulePtyTransportAttach(entryKey, active ? "active" : "background", () => {
      terminalControllerRef.current?.setTransportActive(true);
    });
  }, [
    active,
    bindingId,
    connected,
    markDisconnected,
    entryKey,
    proxyOnline,
    terminalRuntimeStarted,
  ]);

  // === font-size effect：依赖 ptyFontSize 单独触发 ===
  useEffect(() => {
    const term = terminalRef.current;
    const scroll = scrollControllerRef.current;
    if (!term || !scroll) return;
    applyPtyFontSize(term, ptyFontSize, scroll.relayout);
  }, [ptyFontSize]);

  useEffect(() => {
    if (!active || !connection.ready || softKeyboardEditingSurface) return;
    const id = requestAnimationFrame(() => {
      if (canAcceptInput() && shouldAutoFocusPtyInput(xtermHostRef.current))
        terminalRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [active, canAcceptInput, connection.ready, softKeyboardEditingSurface, xtermHostRef]);

  // === 暴露给 JSX 的命令式句柄（稳定 useCallback，内部读 ref 拿当前 controller）===
  // reason 默认 "viewExternal" — 当 BackToBottom 按钮等明确入口外调时, caller 可传具体 label。
  const scrollToBottom = useCallback(
    (reason: string = "viewExternal", opts?: { force?: boolean }): void => {
      if (opts?.force) cancelPendingResumeForLiveFollow();
      scrollControllerRef.current?.scrollToBottom(reason, opts);
    },
    [cancelPendingResumeForLiveFollow],
  );
  const scrollToRatio = useCallback((ratio: number): void => {
    scrollControllerRef.current?.scrollToRatio(ratio);
  }, []);
  const scrollToXRatio = useCallback((ratio: number): void => {
    scrollControllerRef.current?.scrollToXRatio(ratio);
  }, []);

  const revealFindSelection = useCallback((previousViewportY: number): void => {
    const term = terminalRef.current;
    const selection = term?.getSelectionPosition();
    if (!term || !selection) return;
    const resultRow = selection.start.y;
    if (resultRow >= previousViewportY && resultRow < previousViewportY + term.rows) return;

    const maxViewportY = Math.max(0, term.buffer.active.length - term.rows);
    if (maxViewportY === 0) return;
    const targetViewportY = Math.max(
      0,
      Math.min(maxViewportY, resultRow - Math.floor(term.rows / 2)),
    );
    scrollControllerRef.current?.scrollToRatio(targetViewportY / maxViewportY);
  }, []);

  const findNext = useCallback(
    (query: string, incremental = false): boolean => {
      const term = terminalRef.current;
      const searchAddon = searchAddonRef.current;
      if (!term || !searchAddon || !query) {
        if (!query) {
          projectedSearchActiveRef.current = false;
          searchAddon?.clearDecorations();
          term?.clearSelection();
          clearManagedPtySelection();
          refreshProjectedSearchSelection();
          setFindResult({ resultIndex: -1, resultCount: 0 });
        }
        return false;
      }
      // SearchAddon uses xterm's native selection as the cursor for the next match. Clear only
      // the app-owned pointer/touch range here or every Enter would restart at the first result.
      clearManagedPtySelection();
      projectedSearchActiveRef.current = true;
      const previousViewportY = term.buffer.active.viewportY;
      const found = searchAddon.findNext(query, { ...PTY_SEARCH_OPTIONS, incremental });
      if (found) revealFindSelection(previousViewportY);
      refreshProjectedSearchSelection();
      return found;
    },
    [clearManagedPtySelection, refreshProjectedSearchSelection, revealFindSelection],
  );

  const findPrevious = useCallback(
    (query: string): boolean => {
      const term = terminalRef.current;
      const searchAddon = searchAddonRef.current;
      if (!term || !searchAddon || !query) return false;
      clearManagedPtySelection();
      projectedSearchActiveRef.current = true;
      const previousViewportY = term.buffer.active.viewportY;
      const found = searchAddon.findPrevious(query, PTY_SEARCH_OPTIONS);
      if (found) revealFindSelection(previousViewportY);
      refreshProjectedSearchSelection();
      return found;
    },
    [clearManagedPtySelection, refreshProjectedSearchSelection, revealFindSelection],
  );

  const clearFind = useCallback((): void => {
    projectedSearchActiveRef.current = false;
    searchAddonRef.current?.clearDecorations();
    terminalRef.current?.clearSelection();
    clearManagedPtySelection();
    refreshProjectedSearchSelection();
    setFindResult({ resultIndex: -1, resultCount: 0 });
  }, [clearManagedPtySelection, refreshProjectedSearchSelection]);

  const sendMobileInput = useCallback(
    (data: string): void => {
      if (!canAcceptInput()) return;
      const encoded = encodePtyInputForTerminalModes(data, terminalRef.current?.modes);
      sendInput(sessionId, encoded);
      scheduleRawInputFollow("mobileControl", { force: true });
      followHorizontalScrollAfterInput(data, "mobileControlEnter");
      terminalRef.current?.focus();
    },
    [
      canAcceptInput,
      followHorizontalScrollAfterInput,
      scheduleRawInputFollow,
      sendInput,
      sessionId,
    ],
  );

  const pasteMobileClipboard = useCallback((): void => {
    if (!canAcceptInput()) return;
    const readText = navigator.clipboard?.readText?.bind(navigator.clipboard);
    if (!window.isSecureContext || !readText) {
      toast.error("无法读取剪贴板");
      terminalRef.current?.focus();
      return;
    }

    void readText()
      .then((text) => {
        if (!text || !canAcceptInput()) return;
        const term = terminalRef.current;
        if (term) {
          // Let xterm apply bracketed paste mode and newline normalization, matching desktop paste.
          term.paste(text);
          return;
        }
        sendInput(sessionId, text);
        scheduleRawInputFollow("paste");
        followHorizontalScrollAfterInput(text, "pasteEnter");
      })
      .catch((err: unknown) => {
        const message = err instanceof Error && err.message ? err.message : "无法读取剪贴板";
        toast.error(message);
      })
      .finally(() => {
        if (canAcceptInput()) terminalRef.current?.focus();
      });
  }, [
    canAcceptInput,
    followHorizontalScrollAfterInput,
    scheduleRawInputFollow,
    sendInput,
    sessionId,
  ]);

  // 控制条会随横竖屏在一行/两行之间切换，PTY 留白直接跟随实测高度。
  const containerPaddingBottom = resolvePtyContainerPaddingBottom({
    showMobilePtyControls,
    horizontalScrollable: scrollState.horizontalScrollable,
    mobileControlsHeight,
  });
  mobileLayoutDebugRef.current.containerPaddingBottom = containerPaddingBottom;

  useEffect(() => {
    if (ptySelectionActiveRef.current) scrollControllerRef.current?.relayout();
    else relayoutSchedulerRef.current?.schedule();
    const previous = keyboardFollowStateRef.current;
    const shouldForceKeyboardFollow = shouldForcePtyKeyboardFollow({
      controlsVisible: showMobilePtyControls,
      keyboardOpen,
      previous,
    });
    keyboardFollowStateRef.current = {
      keyboardOpen,
      controlsVisible: showMobilePtyControls,
    };
    if (showMobilePtyControls) {
      if (ptySelectionActiveRef.current) {
        clearNewFramesWhileAway();
      } else if (shouldForceKeyboardFollow) {
        // relayout was scheduled above. Queue the forced follow after it so the bottom anchor
        // includes the keyboard controls' committed height instead of the previous frame's spacer.
        scheduleRawInputFollow("keyboardOffset", { force: true });
      }
    }
  }, [
    keyboardOffset,
    keyboardOpen,
    showMobilePtyControls,
    containerPaddingBottom,
    clearNewFramesWhileAway,
    scheduleRawInputFollow,
  ]);

  const focusHandlers = useMemo<FocusHandlers>(
    () => ({
      onFocusCapture: handleFocusCapture,
      onBlurCapture: handleBlurCapture,
    }),
    [handleFocusCapture, handleBlurCapture],
  );

  return {
    scrollState,
    isAtBottom: follow.isAtBottom,
    hasNewFramesWhileAway: follow.hasNewFramesWhileAway,
    ptyInputFocused,
    showMobilePtyControls,
    touchEditingSurface,
    keyboardOffset,
    physicalKeyboardMode,
    softKeyboardEditingSurface,
    mobileControlsBottomInset,
    connectionReady: connection.ready,
    connectionOverlay: connection.overlay,
    containerPaddingBottom,
    traceEnabled,
    findReady,
    findResultIndex: findResult.resultIndex,
    findResultCount: findResult.resultCount,
    findNext,
    findPrevious,
    clearFind,
    resizeTerminal,
    scrollToBottom,
    scrollToRatio,
    scrollToXRatio,
    clearNewFramesWhileAway,
    sendMobileInput,
    pasteMobileClipboard,
    handleTerminalContainerMouseDown,
    handlePasteCapture,
    pointerHandlers: selection.pointerHandlers,
    focusHandlers,
    ptySelectionToolbar: selection.ptySelectionToolbar,
    ptySelectionHandles: selection.ptySelectionHandles,
    ptySelectionPathAction: selection.ptySelectionPathAction,
    ptySelectionHandleMetrics: selection.ptySelectionHandleMetrics,
    copyPtySelection: selection.copyPtySelection,
    openPtySelectionPathAction: selection.openPtySelectionPathAction,
    handlePtySelectionHandlePointerDown: selection.handlePtySelectionHandlePointerDown,
    handlePtySelectionHandleTouchStart: selection.handlePtySelectionHandleTouchStart,
    isPtyDragOver,
    handlePtyDragOver,
    handlePtyDragLeave,
    handlePtyDrop,
  };
}
