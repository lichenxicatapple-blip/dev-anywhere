import {
  useEffect,
  useRef,
  useState,
  forwardRef,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { AlertTriangle, Eye, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { RemoteDesktopQuality, RemoteDesktopSession } from "@/stores/remote-desktop-store";
import type { RemoteDesktopClient } from "@/services/remote-desktop-client";
import { DesktopWheelAccumulator } from "@/services/remote-desktop-input";
import { focusDesktopKeyboard, RemoteDesktopKeyboard } from "./remote-desktop-keyboard";
import { useDesktopSurface } from "./use-desktop-surface";
import { RemoteDesktopConnectionOverlay } from "./remote-desktop-connection-overlay";
import { RemoteDesktopFullscreenBar, type DesktopShortcutAction } from "./remote-desktop-toolbar";

function rfbButtons(buttons: number) {
  return (buttons & 1) | ((buttons & 2) << 1) | ((buttons & 4) >> 1);
}

export interface RemoteDesktopStageHandle {
  sendShortcut: (shortcut: DesktopShortcutAction) => void;
  focusKeyboard: () => void;
}

interface RemoteDesktopStageProps {
  client: RemoteDesktopClient;
  proxyName: string;
  session: RemoteDesktopSession;
  fullscreen: boolean;
  onClaimControl: () => void;
  onRetryConnection: () => void;
  onDisconnect: () => void;
  onQualityChange: (quality: RemoteDesktopQuality) => void;
  onRestoreKeyboard: (event?: Event) => void;
  onScaleModeToggle: () => void;
  onExitFullscreen: () => void;
  onShortcutFeedback: (shortcut: DesktopShortcutAction) => void;
}

export const RemoteDesktopStage = forwardRef<RemoteDesktopStageHandle, RemoteDesktopStageProps>(
  function RemoteDesktopStage(
    {
      client,
      proxyName,
      session,
      fullscreen,
      onClaimControl,
      onRetryConnection,
      onDisconnect,
      onQualityChange,
      onRestoreKeyboard,
      onScaleModeToggle,
      onExitFullscreen,
      onShortcutFeedback,
    },
    ref,
  ) {
    const frameRef = useRef<HTMLDivElement>(null);
    const { width: DESKTOP_LOGICAL_WIDTH, height: DESKTOP_LOGICAL_HEIGHT } = session.resolution;
    const actualSize = session.sourceResolution ?? session.resolution;
    const keyboardRef = useRef<HTMLTextAreaElement>(null);
    const [fullscreenBarHovered, setFullscreenBarHovered] = useState(false);
    const [fullscreenBarPinned, setFullscreenBarPinned] = useState(false);
    const [fullscreenPopoverOpen, setFullscreenPopoverOpen] = useState(false);
    const [fullscreenIntroVisible, setFullscreenIntroVisible] = useState(false);
    const hoverTimerRef = useRef<number | undefined>(undefined);

    const canControl = session.status === "streaming" && session.controlMode === "controlling";
    const fullscreenBarVisible =
      fullscreen &&
      (fullscreenIntroVisible ||
        fullscreenBarHovered ||
        fullscreenBarPinned ||
        fullscreenPopoverOpen);

    function cancelHoverTimer() {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }

    function scheduleHover(hovered: boolean) {
      cancelHoverTimer();
      hoverTimerRef.current = window.setTimeout(
        () => {
          hoverTimerRef.current = undefined;
          setFullscreenBarHovered(hovered);
        },
        hovered ? 300 : 260,
      );
    }

    function openFullscreenBar() {
      cancelHoverTimer();
      setFullscreenBarHovered(true);
    }

    // Keep the introductory reveal independent of pointer movement.
    useEffect(() => {
      if (!fullscreen) {
        setFullscreenIntroVisible(false);
        setFullscreenBarHovered(false);
        setFullscreenPopoverOpen(false);
        return;
      }
      setFullscreenIntroVisible(true);
      const timer = window.setTimeout(() => setFullscreenIntroVisible(false), 2200);
      return () => {
        window.clearTimeout(timer);
        cancelHoverTimer();
      };
    }, [fullscreen]);

    const { pointer, triggerShortcut, release, canvasRef } = useDesktopSurface(
      ref,
      frameRef,
      proxyName,
      client,
      canControl,
      onShortcutFeedback,
      keyboardRef,
    );
    function sendPointer(event: ReactPointerEvent<HTMLElement>) {
      const canvas = canvasRef.current;
      if (!canControl || !canvas) return;
      if (event.type === "pointerdown") {
        event.preventDefault();
        focusDesktopKeyboard(keyboardRef.current, event.clientX, event.clientY);
        canvas.setPointerCapture?.(event.pointerId);
      }
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = (event.clientX - rect.left) / rect.width;
      const y = (event.clientY - rect.top) / rect.height;
      // Crossing onto a floating control can also fire pointerleave inside the canvas.
      if (event.type === "pointerleave" && x > 0 && x < 1 && y > 0 && y < 1) return;
      pointer(x, y, rfbButtons(event.buttons));
    }
    function moveOverMargin(event: ReactPointerEvent<HTMLDivElement>) {
      // Canvas drags already have pointer capture. Only track hover on the bare viewport.
      if (event.target === event.currentTarget && !event.buttons) sendPointer(event);
    }
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas || !canControl) return;
      const acc = new DesktopWheelAccumulator();
      const wheel = (event: WheelEvent) => {
        event.preventDefault();
        const { wheel: dy, wheelX: dx } = acc.consume(
          event.deltaX,
          event.deltaY,
          event.deltaMode,
          performance.now(),
        );
        if (!dy && !dx) return;
        const r = canvas.getBoundingClientRect();
        if (r.width && r.height)
          pointer(
            (event.clientX - r.left) / r.width,
            (event.clientY - r.top) / r.height,
            rfbButtons(event.buttons),
            dy,
            dx,
          );
      };
      canvas.addEventListener("wheel", wheel, { passive: false });
      return () => {
        acc.reset();
        canvas.removeEventListener("wheel", wheel);
      };
    }, [canControl, pointer, canvasRef]);

    return (
      <div
        className={cn(
          "relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[#101216]",
          fullscreen && "fixed inset-0 z-50",
        )}
        data-slot="remote-desktop-stage"
        data-fullscreen={fullscreen ? "true" : "false"}
        data-scale-mode={session.scaleMode}
        data-control-mode={session.controlMode}
      >
        {canControl && (
          <RemoteDesktopKeyboard
            keyboardRef={keyboardRef}
            client={client}
            fullscreen={fullscreen}
            onExitFullscreen={onExitFullscreen}
            release={release}
          />
        )}
        {/* Only the handle may intercept menu-bar input while the toolbar is hidden. */}
        {fullscreen ? (
          <div
            className="pointer-events-none absolute inset-x-0 top-0 z-40 flex justify-center"
            data-slot="remote-desktop-fullscreen-zone"
          >
            {!fullscreenBarVisible ? (
              <button
                type="button"
                aria-label="展开全屏工具栏"
                onPointerEnter={() => scheduleHover(true)}
                onPointerLeave={cancelHoverTimer}
                onPointerCancel={cancelHoverTimer}
                onClick={() => {
                  openFullscreenBar();
                  onRestoreKeyboard();
                }}
                data-slot="remote-desktop-fullscreen-handle"
                className="group pointer-events-auto flex h-2 w-14 items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="pointer-events-none h-1 w-full rounded-full bg-white/35 transition-colors group-hover:bg-white/65" />
              </button>
            ) : null}
            <div
              className={cn(
                "absolute left-1/2 top-0 w-max -translate-x-1/2 pt-1.5",
                fullscreenBarVisible ? "pointer-events-auto" : "pointer-events-none",
              )}
              inert={!fullscreenBarVisible}
              onPointerEnter={fullscreenBarVisible ? openFullscreenBar : undefined}
              onPointerLeave={fullscreenBarVisible ? () => scheduleHover(false) : undefined}
            >
              <RemoteDesktopFullscreenBar
                session={session}
                visible={fullscreenBarVisible}
                pinned={fullscreenBarPinned}
                onPinnedChange={setFullscreenBarPinned}
                onPopoverOpenChange={setFullscreenPopoverOpen}
                onSendShortcut={triggerShortcut}
                onQualityChange={onQualityChange}
                onRestoreKeyboard={onRestoreKeyboard}
                onScaleModeToggle={onScaleModeToggle}
                onExitFullscreen={onExitFullscreen}
                onDisconnect={onDisconnect}
              />
            </div>
          </div>
        ) : null}

        {/* Read-only / View-only top banner */}
        {session.status === "streaming" && session.controlMode === "view_only" ? (
          <div
            className="pointer-events-none absolute inset-x-0 top-3 z-30 flex justify-center px-4"
            data-slot="remote-desktop-view-only-banner"
          >
            <div className="pointer-events-auto flex items-center gap-3 rounded-full border border-border/80 bg-card/92 py-1.5 pl-3.5 pr-1.5 text-xs text-foreground shadow-lg backdrop-blur-xl">
              <Eye
                className="size-3.5 shrink-0 text-[var(--color-status-warning)]"
                aria-hidden="true"
              />
              <span>当前为仅查看模式，另一设备正在操控</span>
              <Button
                type="button"
                size="xs"
                className="h-6 rounded-full px-3 text-xs"
                onClick={onClaimControl}
                data-slot="remote-desktop-claim-control"
              >
                接管控制
              </Button>
            </div>
          </div>
        ) : null}

        {/* Viewport container */}
        <div
          className={cn(
            "relative flex min-h-0 flex-1",
            session.scaleMode === "actual"
              ? "overflow-auto p-4"
              : "items-center justify-center overflow-hidden p-2 sm:p-4 [container-type:size]",
            fullscreen && session.scaleMode === "fit" && "p-0 sm:p-0",
          )}
          data-slot="remote-desktop-viewport"
          onPointerMove={session.scaleMode === "fit" ? moveOverMargin : undefined}
        >
          <div
            className={cn(
              "relative shrink-0 overflow-hidden bg-black",
              canControl ? "cursor-default" : "cursor-not-allowed",
              session.scaleMode === "actual" && "m-auto",
              !fullscreen && "rounded-md ring-1 ring-white/10 shadow-2xl",
            )}
            style={
              session.scaleMode === "actual"
                ? actualSize
                : {
                    aspectRatio: `${DESKTOP_LOGICAL_WIDTH} / ${DESKTOP_LOGICAL_HEIGHT}`,
                    width: `min(100cqw, ${(DESKTOP_LOGICAL_WIDTH / DESKTOP_LOGICAL_HEIGHT) * 100}cqh)`,
                  }
            }
            ref={frameRef}
            onPointerMove={(event) => sendPointer(event)}
            onPointerLeave={(event) => sendPointer(event)}
            onPointerDown={(event) => sendPointer(event)}
            onPointerUp={(event) => sendPointer(event)}
            onPointerCancel={release}
            onContextMenu={(event) => {
              if (canControl) event.preventDefault();
            }}
          />

          {session.status === "reconnecting" ? (
            <RemoteDesktopConnectionOverlay
              attempt={session.reconnectAttempt}
              delayed={session.resuming}
              onRetry={onRetryConnection}
              onDisconnect={onDisconnect}
            />
          ) : null}

          {session.status === "error" ? (
            <div
              className="absolute inset-0 z-30 flex items-center justify-center bg-black/60 p-6 backdrop-blur-[3px]"
              data-slot="remote-desktop-error-overlay"
              role="alert"
            >
              <div className="w-full max-w-sm space-y-4 rounded-xl border border-border bg-card p-5 text-center shadow-xl">
                <div className="mx-auto flex size-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
                  <AlertTriangle className="size-5" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-foreground">远程桌面连接已中断</p>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {session.errorMessage ?? "无法继续接收开发机画面，请检查网络或屏幕共享状态"}
                  </p>
                </div>
                <div className="flex items-center justify-center gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    onClick={onRetryConnection}
                    data-slot="remote-desktop-error-retry"
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    重新连接
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={onDisconnect}>
                    关闭桌面
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    );
  },
);
