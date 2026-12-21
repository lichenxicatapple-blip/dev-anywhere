import {
  useEffect,
  useRef,
  useState,
  forwardRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { AlertTriangle, Eye, Keyboard, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { RemoteDesktopQuality, RemoteDesktopSession } from "@/stores/remote-desktop-store";
import type { RemoteDesktopClient } from "@/services/remote-desktop-client";
import { desktopKeysym, useDesktopSurface } from "./use-desktop-surface";
import { RemoteDesktopFullscreenBar, type DesktopShortcutAction } from "./remote-desktop-toolbar";

function rfbButtons(buttons: number) {
  return (buttons & 1) | ((buttons & 2) << 1) | ((buttons & 4) >> 1);
}

export interface RemoteDesktopStageHandle {
  sendShortcut: (shortcut: DesktopShortcutAction) => void;
  sendText: (text: string) => void;
  focusCanvas: () => void;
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
  onScaleModeToggle: () => void;
  onExitFullscreen: () => void;
  onShortcutFeedback: (shortcut: DesktopShortcutAction) => void;
  onTextFeedback: () => void;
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
      onScaleModeToggle,
      onExitFullscreen,
      onShortcutFeedback,
      onTextFeedback,
    },
    ref,
  ) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const { width: DESKTOP_LOGICAL_WIDTH, height: DESKTOP_LOGICAL_HEIGHT } = session.resolution;
    const pressed = useRef(new Map<string, number>());
    const [focused, setFocused] = useState(false);
    const [fullscreenBarHovered, setFullscreenBarHovered] = useState(false);
    const [fullscreenBarPinned, setFullscreenBarPinned] = useState(false);
    const [fullscreenPopoverOpen, setFullscreenPopoverOpen] = useState(false);
    const [fullscreenIntroVisible, setFullscreenIntroVisible] = useState(false);
    const hideTimerRef = useRef<number | null>(null);

    const canControl = session.status === "streaming" && session.controlMode === "controlling";
    const fullscreenBarVisible =
      fullscreen &&
      (fullscreenIntroVisible ||
        fullscreenBarHovered ||
        fullscreenBarPinned ||
        fullscreenPopoverOpen);

    // Briefly reveal the floating capsule when entering fullscreen so users immediately see where controls live
    useEffect(() => {
      if (!fullscreen) {
        setFullscreenIntroVisible(false);
        return;
      }
      setFullscreenIntroVisible(true);
      const timer = window.setTimeout(() => setFullscreenIntroVisible(false), 2200);
      return () => window.clearTimeout(timer);
    }, [fullscreen]);

    const { pointer, triggerShortcut, injectText, release } = useDesktopSurface(
      ref,
      canvasRef,
      client,
      canControl,
      onShortcutFeedback,
      onTextFeedback,
    );
    function sendPointer(event: ReactPointerEvent<HTMLCanvasElement>, move = false) {
      if (!canControl) return;
      if (event.type === "pointerdown") {
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width && rect.height)
        pointer(
          (event.clientX - rect.left) / rect.width,
          (event.clientY - rect.top) / rect.height,
          rfbButtons(event.buttons),
          move,
        );
    }
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas || !canControl) return;
      let last = -Infinity;
      const wheel = (event: WheelEvent) => {
        event.preventDefault();
        if (!event.deltaY || performance.now() - last < 16) return;
        last = performance.now();
        const r = canvas.getBoundingClientRect();
        if (r.width && r.height)
          pointer(
            (event.clientX - r.left) / r.width,
            (event.clientY - r.top) / r.height,
            rfbButtons(event.buttons),
            false,
            event.deltaY > 0 ? 1 : -1,
          );
      };
      const clear = () => pressed.current.clear();
      window.addEventListener("blur", clear);
      canvas.addEventListener("wheel", wheel, { passive: false });
      return () => {
        clear();
        window.removeEventListener("blur", clear);
        canvas.removeEventListener("wheel", wheel);
      };
    }, [canControl, pointer]);
    function handleKey(event: ReactKeyboardEvent<HTMLCanvasElement>, down: boolean) {
      if (!canControl || event.nativeEvent.isComposing) return;
      const id = event.code || event.key;
      if (fullscreen && event.key === "Escape" && down) {
        event.preventDefault();
        onExitFullscreen();
        return;
      }
      const keysym = pressed.current.get(id) ?? (down ? desktopKeysym(event.key) : undefined);
      if (keysym === undefined) {
        if (down && [...event.key].length === 1) void client.text(event.key);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (down) pressed.current.set(id, keysym);
      else pressed.current.delete(id);
      void client.send({ kind: "key", keysym, down });
      // macOS sometimes suppresses keyup for a key held during Command.
      if (!down && event.key === "Meta" && pressed.current.size) {
        pressed.current.clear();
        release();
      }
    }

    function openFullscreenBar() {
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      setFullscreenBarHovered(true);
    }

    function scheduleHideFullscreenBar() {
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
      }
      hideTimerRef.current = window.setTimeout(() => {
        setFullscreenBarHovered(false);
        hideTimerRef.current = null;
      }, 260);
    }

    useEffect(() => {
      return () => {
        if (hideTimerRef.current !== null) {
          window.clearTimeout(hideTimerRef.current);
        }
      };
    }, []);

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
        {/* Fullscreen top-center hover hotzone — intentionally centered and narrow so macOS top-left Apple menu and top-right status icons are never obstructed */}
        {fullscreen ? (
          <div
            className="pointer-events-none absolute inset-x-0 top-0 z-40 flex justify-center"
            data-slot="remote-desktop-fullscreen-zone"
          >
            <div
              className="pointer-events-auto flex min-w-[220px] flex-col items-center pt-1.5"
              onPointerEnter={openFullscreenBar}
              onPointerLeave={scheduleHideFullscreenBar}
            >
              {!fullscreenBarVisible ? (
                <button
                  type="button"
                  aria-label="展开全屏工具栏"
                  onClick={openFullscreenBar}
                  data-slot="remote-desktop-fullscreen-handle"
                  className="h-1.5 w-14 rounded-full bg-white/35 backdrop-blur-sm transition-all hover:w-16 hover:bg-white/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              ) : null}
              <RemoteDesktopFullscreenBar
                session={session}
                visible={fullscreenBarVisible}
                pinned={fullscreenBarPinned}
                onPinnedChange={setFullscreenBarPinned}
                onPopoverOpenChange={setFullscreenPopoverOpen}
                onSendShortcut={triggerShortcut}
                onSendText={injectText}
                onQualityChange={onQualityChange}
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
        >
          <div
            className={cn(
              "relative shrink-0 overflow-hidden bg-black",
              !fullscreen && "rounded-md ring-1 ring-white/10 shadow-2xl",
            )}
            style={
              session.scaleMode === "actual"
                ? {
                    width: `${session.resolution.width}px`,
                    height: `${session.resolution.height}px`,
                  }
                : {
                    aspectRatio: `${DESKTOP_LOGICAL_WIDTH} / ${DESKTOP_LOGICAL_HEIGHT}`,
                    width: `min(100cqw, ${(DESKTOP_LOGICAL_WIDTH / DESKTOP_LOGICAL_HEIGHT) * 100}cqh)`,
                  }
            }
          >
            <canvas
              ref={canvasRef}
              tabIndex={canControl ? 0 : -1}
              aria-label={`${proxyName} 远程桌面画面`}
              data-slot="remote-desktop-canvas"
              onFocus={() => setFocused(true)}
              onBlur={() => {
                pressed.current.clear();
                setFocused(false);
                release();
              }}
              onPointerMove={(event) => sendPointer(event, true)}
              onPointerDown={(event) => sendPointer(event)}
              onPointerUp={(event) => sendPointer(event)}
              onPointerCancel={release}
              onKeyDown={(event) => handleKey(event, true)}
              onKeyUp={(event) => handleKey(event, false)}
              onPaste={(event) => {
                if (canControl) {
                  event.preventDefault();
                  injectText(event.clipboardData.getData("text/plain"));
                }
              }}
              onContextMenu={(event) => {
                if (canControl) event.preventDefault();
              }}
              className={cn(
                "block h-full w-full select-none outline-none",
                canControl ? "cursor-default" : "cursor-not-allowed",
              )}
            />
          </div>

          {/* Unobtrusive keyboard capture hint when streaming & unfocused outside fullscreen */}
          {canControl && !focused && !fullscreen ? (
            <div
              className="pointer-events-none absolute bottom-3 right-4 hidden items-center gap-1.5 rounded-full border border-white/10 bg-black/45 px-2.5 py-1 text-[11px] text-white/65 backdrop-blur-md md:inline-flex"
              data-slot="remote-desktop-focus-hint"
            >
              <Keyboard className="size-3" aria-hidden="true" />
              <span>点击画面启用键盘输入</span>
            </div>
          ) : null}

          {/* Non-flashing Reconnecting Overlay over preserved last frame */}
          {session.status === "reconnecting" ? (
            <div
              className="absolute inset-0 z-30 flex items-center justify-center bg-black/45 p-6 backdrop-blur-[2px]"
              data-slot="remote-desktop-reconnecting-overlay"
              role="status"
              aria-live="polite"
            >
              <div className="w-full max-w-xs space-y-3.5 rounded-xl border border-border bg-card/95 p-5 text-center shadow-xl backdrop-blur-md">
                <div className="mx-auto flex size-10 items-center justify-center rounded-full bg-muted text-primary">
                  <Loader2 className="size-5 animate-spin" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground">
                    {session.reconnectAttempt ? "网络波动，正在恢复画面" : "正在连接远程桌面"}
                  </p>
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {session.reconnectAttempt
                      ? `第 ${session.reconnectAttempt} 次重连 · 保持当前登录会话不断开`
                      : "正在等待首帧"}
                  </p>
                </div>
                <div className="flex items-center justify-center gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onRetryConnection}
                    data-slot="remote-desktop-reconnect-now"
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    立即重试
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="text-muted-foreground hover:text-destructive"
                    onClick={onDisconnect}
                  >
                    断开
                  </Button>
                </div>
              </div>
            </div>
          ) : null}

          {/* Interrupted / Error Overlay */}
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
