import { useCallback, useEffect, useRef, useState } from "react";
import { useRemoteDesktopClient } from "@/components/remote-desktop/remote-desktop-binding";
import { useNavigate } from "react-router";
import { Info, Loader2, Monitor, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SidebarToggle } from "@/components/shell/sidebar-toggle";
import { toast } from "@/components/toast";
import { useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/lib/utils";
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
  const boundClient = useRemoteDesktopClient();
  const selectedProxyId = useAppStore((s) => s.selectedProxyId);
  const selectedProxyName = useAppStore((s) => s.selectedProxyName);
  const ownerProxyIdRef = useRef<string | null>(selectedProxyId);
  if (ownerProxyIdRef.current === null && selectedProxyId !== null) {
    ownerProxyIdRef.current = selectedProxyId;
  }
  const isForeignProxy =
    ownerProxyIdRef.current !== null &&
    selectedProxyId !== null &&
    selectedProxyId !== ownerProxyIdRef.current;
  const client =
    !isForeignProxy && boundClient && boundClient.scope.proxyId === ownerProxyIdRef.current
      ? boundClient
      : null;
  const session = useRemoteDesktopStore((s) =>
    selectRemoteDesktopSession(s, isForeignProxy ? ownerProxyIdRef.current : selectedProxyId),
  );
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
    if (isForeignProxy) {
      navigate("/sessions", { replace: true });
    }
  }, [isForeignProxy, navigate]);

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
    if (
      session?.status === "probing" ||
      session?.status === "auth" ||
      session?.status === "setup_required"
    ) {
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

  if (isForeignProxy) {
    return null;
  }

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

  function handleDisconnect() {
    exitFullscreen();
    client?.disconnect();
    if (session?.hasRenderedFrame) toast.info("已断开远程桌面连接", { duration: 1800 });
    navigate("/sessions");
  }

  // A replacement binding renders once before its enter effect resets the shared store.
  if (
    !session ||
    (!client.entered && session.status !== "paused") ||
    session.status === "probing" ||
    ((session.status === "auth" || session.status === "connecting") && !session.platform)
  ) {
    return (
      <div
        className="relative flex h-full items-center justify-center p-6"
        data-slot="remote-desktop-page"
        data-status="probing"
      >
        <SidebarToggle placement="corner" />
        <div
          data-slot="remote-desktop-probing"
          className="flex w-full max-w-[380px] items-center gap-3 rounded-xl border border-border bg-card p-6"
        >
          <Loader2
            className="size-5 shrink-0 animate-spin text-muted-foreground"
            aria-hidden="true"
          />
          <div role="status" className="min-w-0 flex-1 space-y-0.5">
            <h1 className="truncate text-base font-semibold leading-snug tracking-tight">
              连接到 {proxyName}
            </h1>
            <p className="text-xs leading-5 text-muted-foreground">正在连接…</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              client.disconnect();
              navigate("/sessions");
            }}
          >
            取消
          </Button>
        </div>
      </div>
    );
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
  // Native fullscreen only renders descendants of pageRef, outside the global toaster.
  const notice = session.unicodeNotice
    ? {
        slot: "remote-desktop-unicode-notice",
        text: session.unicodeRequested
          ? "请在系统设置列表中开启「DEV Anywhere Aux」"
          : "开启 Mac 辅助功能权限后可直接输入中文",
        action: "去开启",
        onAction: () => void client.requestUnicodeAccess(),
        dismiss: "收起辅助功能提示",
        onDismiss: () => client.dismissUnicodeNotice(),
      }
    : session.clipboardPending && session.clipboardSync
      ? {
          slot: "remote-desktop-copy-notice",
          text: "远端已复制",
          action: "复制",
          onAction: () => void client.copyPendingClipboard(),
          dismiss: "收起复制提示",
          onDismiss: () => client.dismissClipboard(),
        }
      : null;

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
          platform={session.platform}
          username={session.username}
          reason={session.setupReason}
          onRecheck={() => client.probe()}
          onBackToAuth={
            session.setupReason ? undefined : () => update(selectedProxyId, { status: "auth" })
          }
        />
      ) : null}

      {session.platform && (session.status === "auth" || session.status === "connecting") ? (
        <RemoteDesktopAuthCard
          key={selectedProxyId}
          platform={session.platform}
          authMethods={session.authMethods}
          proxyName={proxyName}
          username={session.username}
          connecting={session.status === "connecting"}
          error={session.authError}
          onUsernameChange={(value) =>
            update(selectedProxyId, { username: value, authError: null })
          }
          onSubmit={(username, password, method) => client.login(username, password, method)}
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
      {notice &&
      session.status === "streaming" &&
      !session.locked &&
      session.controlMode === "controlling" ? (
        <div
          role="status"
          data-slot={notice.slot}
          className={cn(
            "absolute left-1/2 z-50 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-2",
            "rounded-lg border border-border border-l-4 border-l-[var(--color-status-working)] bg-card px-3.5 py-2.5 text-[13px] font-medium leading-5 text-foreground shadow-[0_4px_12px_rgba(0,0,0,0.1)]",
            fullscreen ? "top-14" : "top-4",
          )}
          onPointerDown={(event) => event.preventDefault()}
        >
          <Info className="size-4 shrink-0 text-[var(--color-status-working)]" aria-hidden="true" />
          <span className="min-w-0">{notice.text}</span>
          <Button
            type="button"
            size="sm"
            className="h-7 px-2.5 text-xs font-medium"
            onClick={notice.onAction}
          >
            {notice.action}
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            className="text-muted-foreground hover:text-foreground dark:hover:bg-accent"
            aria-label={notice.dismiss}
            onClick={notice.onDismiss}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </div>
  );
}
