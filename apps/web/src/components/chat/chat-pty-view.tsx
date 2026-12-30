// PTY 模式保留 provider 原生 TUI，Web 只负责滚动和输入转发。
// 浏览器滚动容器映射到 xterm viewportY；当真实 PTY 屏幕比 Web 可视区矮时，
// scroll spacer 仍保证底部位置能映射到 xterm baseY，而不是伪造额外终端行。
//
// 编排（4 个 controller 的生命周期 + 调度器 + debug 注册）全部下沉到 usePtyView，
// 本组件仅负责 DOM 结构与 JSX 接线。
import type { PtyResizeRequest } from "@/lib/pty-fit-geometry";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent } from "react";
import { createPortal } from "react-dom";
import { formatPtyScrollTraceReport } from "@/lib/pty-scroll-trace";
import { getMediaPreviewKind } from "@/lib/media-preview-path";
import type { SessionProvider } from "@/lib/session-provider";
import { useStore } from "zustand";
import type { ProxyRuntime } from "@/services/proxy-runtime";
import { BackToBottom } from "./back-to-bottom";
import { ChatFindBar } from "./chat-find-bar";
import { PtyConnectionOverlay } from "./pty-connection-overlay";
import { PtyInputDebugPanel } from "./pty-input-debug-panel";
import { PtyMobileControls } from "./pty-mobile-controls";
import { PtyHorizontalScrollbar, PtyScrollbar } from "./pty-scrollbar";
import { useChatFindShortcuts } from "./use-chat-find-shortcuts";
import { usePtyView } from "./use-pty-view";

const SELECTION_TOOLBAR_BUTTON_CLASS =
  "min-w-14 whitespace-nowrap rounded px-3 py-1.5 text-center text-sm font-medium leading-none hover:bg-accent active:bg-accent/80";

interface ChatPtyViewProps {
  runtime: ProxyRuntime;
  proxyId: string;
  sessionId: string;
  sessionKind?: "agent" | "terminal";
  provider?: SessionProvider;
  active?: boolean;
  findRequest?: number;
  resizeRequest?: PtyResizeRequest;
}

export function ChatPtyView({
  runtime,
  proxyId,
  sessionId,
  sessionKind,
  provider,
  active = true,
  findRequest,
  resizeRequest,
}: ChatPtyViewProps) {
  const shellFamily = useStore(runtime.context.session, (s) => {
    const session = s.sessions.find((entry) => entry.sessionId === sessionId);
    return session?.kind === "terminal" ? session.shellFamily : undefined;
  });
  // containerEl 用 state 是为了让 scroll controller 在 DOM 挂载后初始化
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const [mobileControlsHeight, setMobileControlsHeight] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const spacerRef = useRef<HTMLDivElement>(null);
  const xtermHostRef = useRef<HTMLDivElement>(null);
  const selectionHandleLayerRef = useRef<HTMLDivElement>(null);

  const view = usePtyView({
    runtime,
    proxyId,
    sessionId,
    active,
    containerEl,
    spacerRef,
    xtermHostRef,
    selectionHandleLayerRef,
    mobileControlsHeight,
  });
  const handleMetrics = view.ptySelectionHandleMetrics;
  const { clearFind, findNext, findPrevious, findReady, findResultCount, findResultIndex } = view;
  const lastResizeRequestRef = useRef(resizeRequest?.requestId);
  const { resizeTerminal } = view;

  useEffect(() => {
    if (resizeRequest === undefined || resizeRequest.requestId === lastResizeRequestRef.current)
      return;
    lastResizeRequestRef.current = resizeRequest.requestId;
    if (active) resizeTerminal(resizeRequest.action);
  }, [active, resizeRequest, resizeTerminal]);

  const previousFindResult = useCallback(() => {
    findPrevious(findQuery);
  }, [findPrevious, findQuery]);
  const nextFindResult = useCallback(() => {
    findNext(findQuery);
  }, [findNext, findQuery]);
  const openFind = useCallback(() => setFindOpen(true), []);
  const closeFind = useCallback(() => {
    setFindOpen(false);
    clearFind();
  }, [clearFind]);
  const findShortcuts = useChatFindShortcuts({
    enabled: active,
    open: findOpen,
    openRequest: findRequest,
    onOpen: openFind,
    onClose: closeFind,
    onPrevious: previousFindResult,
    onNext: nextFindResult,
  });

  useEffect(() => {
    if (!findOpen || !findReady) return;
    if (findQuery) findNext(findQuery, true);
    else clearFind();
  }, [clearFind, findNext, findOpen, findQuery, findReady]);

  return (
    <div
      className="flex flex-col h-full relative"
      data-slot="chat-pty-view"
      data-connection-ready={view.connectionReady ? "true" : "false"}
      aria-busy={!view.connectionReady}
    >
      {active && findOpen ? (
        <ChatFindBar
          query={findQuery}
          resultIndex={findResultIndex}
          resultCount={findResultCount}
          focusRequest={findShortcuts.focusRequest}
          loading={Boolean(findQuery) && !findReady}
          onQueryChange={setFindQuery}
          onPrevious={previousFindResult}
          onNext={nextFindResult}
          onClose={findShortcuts.closeFind}
        />
      ) : null}
      <div
        ref={setContainerEl}
        className="relative flex-1 min-h-0 overflow-auto overscroll-contain bg-background px-3 pt-2"
        style={{
          paddingBottom: `calc(env(safe-area-inset-bottom) + ${view.containerPaddingBottom}px)`,
          touchAction: "pan-x pan-y",
          overflowAnchor: "none",
        }}
        onMouseDownCapture={view.handleTerminalContainerMouseDown}
        onPointerDownCapture={(event) => {
          view.pointerHandlers.onPointerDownCapture(event);
        }}
        onPointerMoveCapture={view.pointerHandlers.onPointerMoveCapture}
        onPointerUpCapture={view.pointerHandlers.onPointerUpCapture}
        onPointerCancelCapture={view.pointerHandlers.onPointerCancelCapture}
        onTouchStartCapture={view.pointerHandlers.onTouchStartCapture}
        onTouchMoveCapture={view.pointerHandlers.onTouchMoveCapture}
        onTouchEndCapture={view.pointerHandlers.onTouchEndCapture}
        onTouchCancelCapture={view.pointerHandlers.onTouchCancelCapture}
        onContextMenuCapture={view.pointerHandlers.onContextMenuCapture}
        onPasteCapture={view.handlePasteCapture}
        onDragOver={view.handlePtyDragOver}
        onDragLeave={view.handlePtyDragLeave}
        onDrop={view.handlePtyDrop}
        onFocusCapture={view.focusHandlers.onFocusCapture}
        onBlurCapture={view.focusHandlers.onBlurCapture}
        data-slot="pty-terminal"
        data-drag-over={view.isPtyDragOver ? "true" : undefined}
      >
        <div
          ref={spacerRef}
          style={{ position: "relative", overflowAnchor: "none" }}
          data-slot="pty-spacer"
        >
          <div
            ref={xtermHostRef}
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              overflow: "hidden",
              overflowAnchor: "none",
              boxSizing: "border-box",
            }}
            data-slot="pty-host"
          />
        </div>
        <div
          ref={selectionHandleLayerRef}
          data-slot="pty-selection-handle-layer"
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: 0,
            height: 0,
            contain: "layout size",
            overflow: "visible",
            pointerEvents: "none",
            // Keep the 44px touch targets above the transient overlay scrollbars (z-10). A handle
            // can legitimately sit in the rightmost 32px; letting the scrollbar win that overlap
            // turns a handle drag into a large track jump and silently drops the selection.
            zIndex: 11,
          }}
        />
      </div>
      <BackToBottom
        visible={!view.isAtBottom}
        hasNewMessages={view.hasNewFramesWhileAway}
        className={findOpen ? "top-14" : "top-10"}
        onClick={() => {
          // 用户明示动作: 压过 intent (即便用户在回看, 点这个按钮就是要退出回看)。
          view.scrollToBottom("backToBottomBtn", { force: true });
          view.clearNewFramesWhileAway();
        }}
      />
      {active && view.showMobilePtyControls ? (
        <PtyMobileControls
          sessionKind={sessionKind}
          provider={provider}
          shellFamily={shellFamily}
          bottomInset={view.mobileControlsBottomInset}
          onInput={view.sendMobileInput}
          onPaste={view.pasteMobileClipboard}
          onHeightChange={setMobileControlsHeight}
        />
      ) : null}
      {view.ptySelectionHandles && selectionHandleLayerRef.current
        ? createPortal(
            <>
              <PtySelectionHandle
                kind="anchor"
                metrics={handleMetrics}
                aria-label="调整选区起点"
                onPointerDown={(event) => view.handlePtySelectionHandlePointerDown("anchor", event)}
                onTouchStart={(event) => view.handlePtySelectionHandleTouchStart("anchor", event)}
              />
              <PtySelectionHandle
                kind="focus"
                metrics={handleMetrics}
                aria-label="调整选区终点"
                onPointerDown={(event) => view.handlePtySelectionHandlePointerDown("focus", event)}
                onTouchStart={(event) => view.handlePtySelectionHandleTouchStart("focus", event)}
              />
            </>,
            selectionHandleLayerRef.current,
          )
        : null}
      {view.ptySelectionToolbar ? (
        <div
          className="fixed z-50 flex -translate-x-1/2 gap-1 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg"
          style={{ left: view.ptySelectionToolbar.left, top: view.ptySelectionToolbar.top }}
          data-slot="pty-selection-toolbar"
        >
          <button
            type="button"
            className={SELECTION_TOOLBAR_BUTTON_CLASS}
            onPointerDown={(event) => event.preventDefault()}
            onClick={view.copyPtySelection}
            aria-label="复制终端选区"
          >
            复制
          </button>
          {view.ptySelectionPathAction?.kind === "media-preview" ? (
            <button
              type="button"
              className={SELECTION_TOOLBAR_BUTTON_CLASS}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => view.openPtySelectionPathAction()}
              aria-label={
                "预览终端选区" +
                { image: "图片", video: "视频", audio: "音频" }[
                  getMediaPreviewKind(view.ptySelectionPathAction.path) ?? "image"
                ]
              }
            >
              预览
            </button>
          ) : null}
          {view.ptySelectionPathAction ? (
            <button
              type="button"
              className={SELECTION_TOOLBAR_BUTTON_CLASS}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => view.openPtySelectionPathAction("download")}
              aria-label="下载终端选区文件"
            >
              下载
            </button>
          ) : null}
        </div>
      ) : null}
      <PtyScrollbar
        state={view.scrollState}
        scrollContainer={containerEl}
        onScrollRatio={view.scrollToRatio}
      />
      <PtyHorizontalScrollbar state={view.scrollState} onScrollRatio={view.scrollToXRatio} />
      <PtyConnectionOverlay {...view.connectionOverlay} />
      {active && (
        <PtyInputDebugPanel
          ptyInputFocused={view.ptyInputFocused}
          touchEditingSurface={view.touchEditingSurface}
          softKeyboardEditingSurface={view.softKeyboardEditingSurface}
          physicalKeyboardMode={view.physicalKeyboardMode}
          keyboardOffset={view.keyboardOffset}
          showMobilePtyControls={view.showMobilePtyControls}
          mobileControlsBottomInset={view.mobileControlsBottomInset}
        />
      )}
      {active && view.traceEnabled ? <PtyScrollTraceButton /> : null}
    </div>
  );
}

interface PtySelectionHandleProps {
  kind: "anchor" | "focus";
  metrics: { visualSize: number; stemSize: number; touchSize: number };
  "aria-label": string;
  onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onTouchStart: (event: ReactTouchEvent<HTMLButtonElement>) => void;
}

function PtySelectionHandle({
  kind,
  metrics,
  "aria-label": ariaLabel,
  onPointerDown,
  onTouchStart,
}: PtySelectionHandleProps) {
  const center = metrics.touchSize / 2;
  const stroke = 2;
  const bulb = metrics.visualSize;
  const stem = Math.max(metrics.stemSize + 2, bulb + 1);
  const x = center - stroke / 2;
  const y = center;
  const bulbLeft = kind === "anchor" ? x - bulb + stroke : x;
  const bulbTop = y + stem - bulb + stroke;
  const radii =
    kind === "anchor"
      ? {
          borderTopLeftRadius: bulb,
          borderBottomLeftRadius: bulb,
          borderTopRightRadius: 2,
          borderBottomRightRadius: bulb,
        }
      : {
          borderTopLeftRadius: 2,
          borderBottomLeftRadius: bulb,
          borderTopRightRadius: bulb,
          borderBottomRightRadius: bulb,
        };

  return (
    <button
      type="button"
      className="absolute z-50 touch-none rounded-full bg-transparent p-0 pointer-events-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
      style={{
        left: 0,
        top: 0,
        width: metrics.touchSize,
        height: metrics.touchSize,
        transform: "translate3d(0, 0, 0) translate(-50%, -50%)",
        visibility: "hidden",
        willChange: "transform",
      }}
      data-slot="pty-selection-handle"
      data-kind={kind}
      aria-label={ariaLabel}
      onPointerDown={onPointerDown}
      onTouchStart={onTouchStart}
    >
      <span
        className="pointer-events-none absolute rounded-full bg-primary"
        style={{
          left: x,
          top: y,
          width: stroke,
          height: stem,
        }}
        data-slot="pty-selection-handle-stem"
      />
      <span
        className="pointer-events-none absolute border-2 border-primary bg-background shadow-sm shadow-black/30"
        style={{
          left: bulbLeft,
          top: bulbTop,
          width: bulb,
          height: bulb,
          ...radii,
        }}
        data-slot="pty-selection-handle-dot"
      />
    </button>
  );
}

function PtyScrollTraceButton() {
  const [copied, setCopied] = useState(false);

  async function handleClick(): Promise<void> {
    const text = formatPtyScrollTraceReport();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      window.prompt("Copy PTY scroll trace", text);
    }
  }

  return (
    <button
      type="button"
      className="absolute left-3 top-3 z-30 rounded border border-border bg-popover/90 px-2 py-1 text-[11px] text-muted-foreground"
      onPointerDown={(event) => event.preventDefault()}
      onClick={handleClick}
      data-slot="pty-scroll-trace-copy"
    >
      {copied ? "Copied" : "Trace"}
    </button>
  );
}
