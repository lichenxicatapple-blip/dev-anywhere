import { useCallback, useEffect, useRef, useState } from "react";
import { useRemoteDesktopClient } from "@/components/remote-desktop/remote-desktop-binding";
import { useNavigate } from "react-router";
import { Monitor } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { DesktopClipboardPrompt } from "@/services/remote-desktop-client";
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

function keepMobileKeyboard(event: { preventDefault(): void }) {
  if (document.activeElement?.getAttribute("data-slot") === "remote-desktop-keyboard-proxy")
    event.preventDefault();
}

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
  const [clipboardPrompt, setClipboardPrompt] = useState<DesktopClipboardPrompt | null>(null);

  const proxyName = selectedProxyName ?? selectedProxyId ?? "开发机";

  useEffect(() => {
    if (!client) return;
    function visibility() {
      if (document.visibilityState === "hidden") client?.suspend();
      else client?.enter(setClipboardPrompt);
    }
    const leave = () => client.leave();
    const release = () => client.release();
    visibility();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", visibility);
    window.addEventListener("blur", release);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", visibility);
      window.removeEventListener("blur", release);
      client.leave();
    };
  }, [client]);
  useEffect(() => {
    if (session?.status === "streaming" && !isMobileSurface) stageRef.current?.focusCanvas();
  }, [session?.status, isMobileSurface]);

  // Sync native browser Fullscreen state
  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) {
        setFullscreen(false);
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  const exitFullscreen = useCallback(() => {
    setFullscreen(false);
    if (document.fullscreenElement) {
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
    if (selectedProxyId && session)
      update(selectedProxyId, { scaleMode: session.scaleMode === "fit" ? "actual" : "fit" });
  }
  async function handleClaimControl() {
    if (await client?.claim()) {
      toast.success("已接管桌面控制权", { duration: 1800 });
      stageRef.current?.focusCanvas();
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
      className="flex h-full min-h-0 flex-col bg-background"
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
          onSendText={(text) => stageRef.current?.sendText(text)}
          onQualityChange={handleQualityChange}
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
            onTextFeedback={() => toast.success("已发送文本到远程桌面", { duration: 1500 })}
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
            onScaleModeToggle={handleScaleModeToggle}
            onExitFullscreen={exitFullscreen}
            onShortcutFeedback={(shortcut: DesktopShortcutAction) =>
              toast.info(`已发送 ${shortcut.keys}`, { duration: 1400 })
            }
            onTextFeedback={() => toast.success("已发送文本到远程桌面", { duration: 1500 })}
          />
        )
      ) : null}
      {clipboardPrompt ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) clipboardPrompt.answer(false);
          }}
        >
          <DialogContent
            role="alertdialog"
            portalContainer={document.fullscreenElement}
            showCloseButton={false}
            className="top-[calc(var(--dev-visual-viewport-height,100dvh)/2)] max-h-[calc(var(--dev-visual-viewport-height,100dvh)-1rem)] overflow-y-auto sm:max-w-sm"
            onOpenAutoFocus={keepMobileKeyboard}
            onPointerDown={keepMobileKeyboard}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (!isMobileSurface && document.visibilityState !== "hidden")
                stageRef.current?.focusCanvas();
            }}
          >
            <DialogHeader className="text-left">
              <DialogTitle>远程剪贴板</DialogTitle>
              <DialogDescription>
                发送中文或粘贴会覆盖 Mac 当前剪贴板，本次连接内是否允许？
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => clipboardPrompt.answer(false)}>
                取消
              </Button>
              <Button type="button" onClick={() => clipboardPrompt.answer(true)}>
                允许
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
