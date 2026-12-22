import { useCallback, useEffect, useRef, useState } from "react";
import { useRemoteDesktopClient } from "@/components/remote-desktop/remote-desktop-binding";
import { useNavigate } from "react-router";
import { Monitor, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SidebarToggle } from "@/components/shell/sidebar-toggle";
import { toast } from "@/components/toast";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useAppStore } from "@/stores/app-store";
import {
  selectRemoteDesktopSession,
  useRemoteDesktopStore,
  type RemoteDesktopQuality,
  type RemoteDesktopTouchMode,
} from "@/stores/remote-desktop-store";
import { RemoteDesktopSetupCard } from "@/components/remote-desktop/remote-desktop-setup-card";
import { RemoteDesktopAuthCard } from "@/components/remote-desktop/remote-desktop-auth-card";
import {
  RemoteDesktopHeader,
  type DesktopShortcutAction,
} from "@/components/remote-desktop/remote-desktop-toolbar";
import {
  RemoteDesktopStage,
  type RemoteDesktopStageHandle,
} from "@/components/remote-desktop/remote-desktop-stage";
import { RemoteDesktopMobileStage } from "@/components/remote-desktop/remote-desktop-mobile-stage";

export function RemoteDesktopPage() {
  const navigate = useNavigate();
  const client = useRemoteDesktopClient();
  const selectedProxyId = useAppStore((s) => s.selectedProxyId);
  const selectedProxyName = useAppStore((s) => s.selectedProxyName);
  const session = useRemoteDesktopStore((s) => selectRemoteDesktopSession(s, selectedProxyId));
  const update = useRemoteDesktopStore((s) => s.update);
  const isDesktop = useMediaQuery("(min-width: 768px)");
  // Require min-width: 600px so Android Chrome opening the soft keyboard on a portrait phone
  // (shrinking height < width) never falsely flips into landscape mode.
  const isMobileLandscape = useMediaQuery(
    "(orientation: landscape) and (min-width: 600px) and (max-height: 540px)",
  );
  const isMobileSurface = !isDesktop || isMobileLandscape;

  const pageRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<RemoteDesktopStageHandle>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  const proxyName = selectedProxyName ?? selectedProxyId ?? "开发机";

  useEffect(() => {
    if (!client) return;
    function visibility() {
      if (document.visibilityState === "hidden") client?.suspend();
      else client?.enter();
    }
    const release = () => client.release();
    visibility();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pageshow", visibility);
    window.addEventListener("blur", release);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pageshow", visibility);
      window.removeEventListener("blur", release);
      client.leave();
    };
  }, [client]);
  const canType =
    !isMobileSurface && session?.status === "streaming" && session.controlMode === "controlling";
  const restoreKeyboard = useCallback(
    (event?: Event) => {
      if (!canType) return;
      // A closing Radix menu otherwise returns focus to its trigger. Leave
      // independent local editors and modal dialogs alone.
      event?.preventDefault();
      if (
        document.hidden ||
        document.activeElement?.closest(
          'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]',
        )
      )
        return;
      stageRef.current?.focusKeyboard();
    },
    [canType],
  );

  useEffect(() => {
    restoreKeyboard();
  }, [restoreKeyboard, fullscreen]);

  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) setFullscreen(false);
      else if (document.fullscreenElement === pageRef.current) restoreKeyboard();
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, [restoreKeyboard]);

  const exitFullscreen = useCallback(() => {
    setFullscreen(false);
    if (document.fullscreenElement && document.exitFullscreen) {
      void document.exitFullscreen().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (session?.status === "auth" || session?.status === "setup_required") {
      if (fullscreen) exitFullscreen();
      setMobileMoreOpen(false);
    }
  }, [exitFullscreen, fullscreen, session?.status]);

  const toggleFullscreen = useCallback(() => {
    if (fullscreen) {
      exitFullscreen();
      return;
    }
    setFullscreen(true);
    const target = pageRef.current;
    if (target && typeof target.requestFullscreen === "function") {
      void target.requestFullscreen().catch(() => {
        // Fallback to viewport-fixed fullscreen already active via state
      });
    }
  }, [exitFullscreen, fullscreen]);

  if (!selectedProxyId || !client) {
    return (
      <div
        className="relative flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
        data-slot="remote-desktop-no-proxy"
      >
        <SidebarToggle placement="corner" />
        <Monitor className="size-8 text-muted-foreground/70" aria-hidden="true" />
        <p className="text-sm text-muted-foreground">请先连接一台开发机以使用远程桌面</p>
        <Button variant="outline" size="sm" onClick={() => navigate("/")}>
          选择开发机
        </Button>
      </div>
    );
  }

  if (!session) {
    return null;
  }

  function handleDisconnect() {
    exitFullscreen();
    client?.disconnect();
    toast.info("已断开远程桌面连接", { duration: 1800 });
    navigate("/sessions");
  }
  function handleQualityChange(quality: RemoteDesktopQuality) {
    void client?.quality(quality);
  }
  function handleScaleModeToggle() {
    restoreKeyboard();
    if (selectedProxyId && session)
      update(selectedProxyId, { scaleMode: session.scaleMode === "fit" ? "actual" : "fit" });
  }
  async function handleClaimControl() {
    if (await client?.claim()) {
      toast.success("已接管桌面控制权", { duration: 1800 });
    }
  }
  function handleTouchModeChange(touchMode: RemoteDesktopTouchMode) {
    if (selectedProxyId) update(selectedProxyId, { touchMode });
  }

  const showLiveStage =
    session.status === "streaming" ||
    session.status === "reconnecting" ||
    session.status === "error";
  const hideHeader = fullscreen || (isMobileSurface && isMobileLandscape && showLiveStage);

  return (
    <div
      ref={pageRef}
      className="relative flex h-full min-h-0 flex-col bg-background"
      data-slot="remote-desktop-page"
      data-status={session.status}
      data-transport={session.transport}
    >
      {!hideHeader ? (
        <RemoteDesktopHeader
          proxyName={proxyName}
          session={session}
          fullscreen={fullscreen}
          onBack={() => navigate("/sessions")}
          onSendShortcut={(shortcut) => stageRef.current?.sendShortcut(shortcut)}
          onQualityChange={handleQualityChange}
          onRestoreKeyboard={restoreKeyboard}
          onScaleModeToggle={handleScaleModeToggle}
          onToggleFullscreen={toggleFullscreen}
          onDisconnect={handleDisconnect}
          onOpenMobileMore={() => setMobileMoreOpen(true)}
        />
      ) : null}

      {session.status === "setup_required" ? (
        <RemoteDesktopSetupCard
          username={session.username}
          reason={session.setupReason}
          onRecheck={() => client.probe()}
          onBackToAuth={
            session.setupReason ? undefined : () => update(selectedProxyId, { status: "auth" })
          }
        />
      ) : null}

      {session.status === "auth" || session.status === "connecting" ? (
        <RemoteDesktopAuthCard
          proxyName={proxyName}
          username={session.username}
          connecting={session.status === "connecting"}
          error={session.authError}
          onUsernameChange={(value) =>
            update(selectedProxyId, { username: value, authError: null })
          }
          onSubmit={(username, password) => client.login(username, password)}
          onShowSetupGuide={() => update(selectedProxyId, { status: "setup_required" })}
        />
      ) : null}

      {showLiveStage ? (
        isMobileSurface ? (
          <RemoteDesktopMobileStage
            ref={stageRef}
            client={client}
            proxyName={proxyName}
            session={session}
            landscape={isMobileLandscape}
            moreSheetOpen={mobileMoreOpen}
            onMoreSheetOpenChange={setMobileMoreOpen}
            onBack={() => navigate("/sessions")}
            onTouchModeChange={handleTouchModeChange}
            onQualityChange={handleQualityChange}
            onClaimControl={handleClaimControl}
            onRetryConnection={() => client.retry()}
            onDisconnect={handleDisconnect}
            onShortcutFeedback={(shortcut: DesktopShortcutAction) =>
              toast.info(`已发送 ${shortcut.keys}`, { duration: 1400 })
            }
          />
        ) : (
          <RemoteDesktopStage
            ref={stageRef}
            client={client}
            proxyName={proxyName}
            session={session}
            fullscreen={fullscreen}
            onClaimControl={handleClaimControl}
            onRetryConnection={() => client.retry()}
            onDisconnect={handleDisconnect}
            onQualityChange={handleQualityChange}
            onRestoreKeyboard={restoreKeyboard}
            onScaleModeToggle={handleScaleModeToggle}
            onExitFullscreen={exitFullscreen}
            onShortcutFeedback={(shortcut: DesktopShortcutAction) =>
              toast.info(`已发送 ${shortcut.keys}`, { duration: 1400 })
            }
          />
        )
      ) : null}
      {session.unicodeNotice &&
      session.status === "streaming" &&
      !session.locked &&
      session.controlMode === "controlling" ? (
        <div
          role="status"
          data-slot="remote-desktop-unicode-notice"
          className="absolute left-1/2 top-16 z-50 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-1 rounded-lg border bg-popover py-1.5 pl-3 pr-1.5 text-sm text-popover-foreground shadow-md"
          onPointerDown={(event) => event.preventDefault()}
        >
          <span>
            {session.unicodeRequested
              ? "请在系统设置列表中开启「DEV Anywhere Aux」"
              : "开启 Mac 辅助功能权限后可直接输入中文"}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="shrink-0 text-primary"
            onClick={() => void client.requestUnicodeAccess()}
          >
            去开启
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label="收起辅助功能提示"
            onClick={() => client.dismissUnicodeNotice()}
          >
            <X className="size-4" />
          </Button>
        </div>
      ) : session.clipboardPending && session.clipboardSync ? (
        <div
          role="status"
          data-slot="remote-desktop-copy-notice"
          className="absolute left-1/2 top-16 z-50 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-lg border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md"
        >
          远端已复制
          <Button size="sm" variant="ghost" onClick={() => void client.copyPendingClipboard()}>
            复制
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label="收起复制提示"
            onClick={() => client.dismissClipboard()}
          >
            <X className="size-4" />
          </Button>
        </div>
      ) : null}
    </div>
  );
}
