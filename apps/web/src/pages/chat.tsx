// ChatPage: ChatHeader + StatusLine (4px 色带) + content(JSON/PTY) + JSON QuotePreviewBar/InputBar
// statusState 按优先级聚合 connection/terminated/approval/working/idle，StatusLine 放 Header 正下方
// PTY 模式由 xterm 自己承载逐键输入，不再保留下方聊天式命令输入框。
import type { PtyResizeRequest } from "@/lib/pty-fit-geometry";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { switchProxy } from "@/services/proxy-navigation";
import { clearLastChatRoute, consumeRestoredTarget } from "@/lib/route-restore";
import { toast } from "@/components/toast";
import { ChatHeader } from "@/components/chat/chat-header";
import { SourceControlWorkspace } from "@/components/source-control/source-control-workspace";
import { ChatJsonView } from "@/components/chat/chat-json-view";
import { PtyKeepAliveViewport } from "@/components/chat/pty-keepalive-provider";
import { InputBar } from "@/components/chat/input-bar";
import { FileDownloadProvider } from "@/components/chat/file-download-link";
import { MediaPreviewProvider } from "@/components/chat/media-preview";
import { StatusLine } from "@/components/chat/status-line";
import { PtyApprovalHint } from "@/components/chat/pty-approval-hint";
import { VoicePilotStage } from "@/components/chat/voice-pilot-stage";
import {
  isPhoneDrivingVoice,
  VoiceDrivingReturnHandle,
  VoiceDrivingSheet,
} from "@/components/chat/voice-driving-sheet";
import { useVoicePilotControls } from "@/voice/voice-pilot-context";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import { EmptyState } from "@/components/shell/empty-state";
import { SessionExitPanel } from "@/components/chat/session-exit-panel";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { useAppStore } from "@/stores/app-store";
import { sessionPreferenceKey, useSessionStore } from "@/stores/session-store";
import { EMPTY_SLICE, useChatStore } from "@/stores/chat-store";
import { useVisualViewportInsets } from "@/hooks/use-visual-viewport";
import { useMediaQuery } from "@/hooks/use-media-query";
import { describeCurrentClientDevice } from "@/lib/client-device";
import { createClientOperationId } from "@/lib/client-operation-id";
import {
  dismissFloatingKeyboardHint,
  isFloatingKeyboardHintDismissed,
  shouldShowFloatingKeyboardHint,
} from "@/lib/ipad-floating-keyboard-hint";
import {
  isRouteSessionEnded,
  resolveChatPresentation,
  resolveChatStatusState,
  shouldShowPtyApprovalHint,
} from "./chat-status";
import { syncSessionResources } from "@/services/resource-dispatcher";
import { useChatCommandSession } from "./use-chat-command-session";

export function ChatPage() {
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const proxyId = useAppStore((s) => s.selectedProxyId);
  const listLoaded = useAppStore((s) => s.proxyListLoaded);
  const switching = useAppStore((s) => !!s.proxySwitchTarget);
  const [searchParams] = useSearchParams();
  const mode = (searchParams.get("mode") ?? "json") as "json" | "pty";
  const target = searchParams.get("proxy");
  // Claim the location once. A manual switch updates the foreground before
  // Router commits its next entry, and the old URL must not switch it back.
  const owner = useRef<{ location: typeof location; proxyId: string } | null>(null);
  const [failed, setFailed] = useState<typeof location | null>(null);
  // Consume RESTORED_TARGET outside ChatPageInner (which remounts when key={proxyId}
  // transitions from null to the bound proxyId on cold start).
  const currentPath = `${location.pathname}${location.search}`;
  const [autoRestoredPath, setAutoRestoredPath] = useState<string | null>(null);
  useEffect(() => {
    const restored = consumeRestoredTarget();
    if (restored && restored === currentPath) {
      setAutoRestoredPath(currentPath);
    } else if (autoRestoredPath !== null && autoRestoredPath !== currentPath) {
      setAutoRestoredPath(null);
    }
  }, [autoRestoredPath, currentPath]);
  const wasAutoRestored = autoRestoredPath === currentPath;
  useLayoutEffect(() => {
    if (!id || owner.current?.location === location) return;
    if (switching) return;
    if (!target || target === proxyId) {
      if (proxyId) owner.current = { location, proxyId };
      return;
    }
    if (!proxyId && !listLoaded) return;
    owner.current = { location, proxyId: target };
    const name = useAppStore.getState().proxies.find((p) => p.proxyId === target)?.name;
    void switchProxy(target, name, () => {}).then(() => {
      if (useAppStore.getState().selectedProxyId !== target) setFailed(location);
    });
  }, [id, location, target, proxyId, switching, listLoaded]);

  if (!id) {
    return <EmptyState variant="no-session" />;
  }
  if (target && target !== proxyId) {
    return failed === location ? (
      <EmptyState variant="no-session" action={<Link to="/">选择开发机</Link>} />
    ) : null;
  }
  if (owner.current?.location === location && owner.current.proxyId !== proxyId) return null;
  return <ChatPageInner key={proxyId} id={id} mode={mode} wasAutoRestored={wasAutoRestored} />;
}

function ChatPageInner({
  id,
  mode,
  wasAutoRestored,
}: {
  id: string;
  mode: "json" | "pty";
  wasAutoRestored: boolean;
}) {
  useChatCommandSession(id);
  const voice = useVoicePilotControls();
  const voiceExpanded = useVoicePilotStore((s) => {
    const pilot = s.bySessionId[id];
    return mode === "json" && s.activeSessionId === id && pilot?.viewMode === "expanded";
  });
  const voiceSurface = useVoicePilotStore((s) =>
    s.activeSessionId === id ? (s.bySessionId[id]?.surface ?? "driving") : "driving",
  );
  const [scrollbarWidth, setScrollbarWidth] = useState(0);
  const findRequestSequenceRef = useRef(0);
  const [findRequest, setFindRequest] = useState<{
    sessionId: string;
    sequence: number;
  } | null>(null);
  const [resizeRequest, setResizeRequest] = useState<
    (PtyResizeRequest & { sessionId: string }) | null
  >(null);
  const connected = useAppStore((s) => s.connected);
  const proxyOnline = useAppStore((s) => s.proxyOnline);
  const selectedProxyId = useAppStore((s) => s.selectedProxyId);
  const session = useSessionStore((s) => s.sessions.find((x) => x.sessionId === id));
  const sessionExit = useSessionStore((s) => s.recentExitsBySessionId[id]);
  const isTerminalSession = session?.kind === "terminal";
  const isCodexPty = mode === "pty" && session?.provider === "codex";
  const sessionListLoaded = useSessionStore((s) => s.sessionListLoaded);
  const agentStatus = useSessionStore((s) => s.agentStatusBySessionId[id]);
  const ptyState = useSessionStore((s) => s.ptyStateBySessionId[id]);
  const ptyAutoYesKey = sessionPreferenceKey(selectedProxyId, id);
  const ptyAutoYesEnabled = useSessionStore((s) =>
    !isCodexPty && ptyAutoYesKey ? Boolean(s.ptyAutoYesBySessionKey[ptyAutoYesKey]) : false,
  );
  const setPtyAutoYes = useSessionStore((s) => s.setPtyAutoYes);
  const pendingApprovals = useChatStore(
    (s) => s.bySessionId[id]?.pendingApprovals ?? EMPTY_SLICE.pendingApprovals,
  );
  const routeSessionEnded = isRouteSessionEnded(session, sessionListLoaded);
  const presentation = resolveChatPresentation({
    connected,
    proxyOnline,
    routeSessionEnded,
    sessionState: session?.state,
  });
  const navigate = useNavigate();
  // keyboardOffset 表示键盘是否打开/大概高度；layoutKbInset 才是当前 layout viewport 仍被
  // 键盘覆盖的物理 inset。Android Chrome 常会直接压缩 layout viewport，此时再 padding
  // 会二次避让，在 PTY controls 和键盘之间制造一条黑带。
  const { bottomOffset: kbOffset, layoutBottomInset: layoutKbInset } = useVisualViewportInsets();
  const inputModePreference = useAppStore((s) => s.inputModePreference);
  const adaptiveInputModality = useAppStore((s) => s.adaptiveInputModality);
  const setAdaptiveInputModality = useAppStore((s) => s.setAdaptiveInputModality);
  const softKeyboardDetected = kbOffset > 0;
  const hardwareInputActive =
    inputModePreference === "hardware" ||
    (inputModePreference === "auto" &&
      adaptiveInputModality === "hardware" &&
      !softKeyboardDetected);
  useEffect(() => {
    if (
      inputModePreference === "auto" &&
      adaptiveInputModality === "hardware" &&
      softKeyboardDetected
    ) {
      setAdaptiveInputModality("touch");
    }
  }, [adaptiveInputModality, inputModePreference, setAdaptiveInputModality, softKeyboardDetected]);
  const isLandscape = useMediaQuery("(orientation: landscape)");
  const [clientDevice] = useState(() => describeCurrentClientDevice());
  const isIpadClient = clientDevice.osName === "iPad";
  const isAndroidClient = clientDevice.osName === "Android";
  const floatingKeyboardHintShownRef = useRef(false);
  const chatStageHostRef = useRef<HTMLDivElement | null>(null);
  const composerHostRef = useRef<HTMLDivElement | null>(null);
  const effectiveKbOffset = hardwareInputActive ? 0 : kbOffset;
  // layoutKbInset is already zero when the browser resizes the layout viewport and
  // non-zero only when the soft keyboard overlays it.
  const effectiveLayoutKbInset = hardwareInputActive ? 0 : layoutKbInset;
  const mobileDrivingEligible = isPhoneDrivingVoice(clientDevice.deviceKind);
  const showDrivingSheet =
    mode === "json" &&
    presentation === "ok" &&
    voiceExpanded &&
    mobileDrivingEligible &&
    voiceSurface === "driving";
  const showVoiceChatPeek =
    mode === "json" &&
    presentation === "ok" &&
    voiceExpanded &&
    mobileDrivingEligible &&
    voiceSurface === "chat";
  const showVoiceDock =
    mode === "json" && presentation === "ok" && voiceExpanded && !mobileDrivingEligible;
  const showFloatingComposer =
    mode === "json" && presentation === "ok" && (!voiceExpanded || showVoiceChatPeek);

  useLayoutEffect(() => {
    const stage = chatStageHostRef.current;
    const composer = composerHostRef.current;
    if (!stage) return;
    if (!showFloatingComposer || !composer) {
      stage.style.setProperty("--dev-composer-clearance", "0px");
      return;
    }
    const sync = () => {
      const height = Math.ceil(composer.getBoundingClientRect().height);
      stage.style.setProperty("--dev-composer-clearance", `${height}px`);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(composer, { box: "border-box" });
    return () => observer.disconnect();
  }, [showFloatingComposer]);

  useEffect(() => {
    const keyboardOpen = effectiveKbOffset > 0;
    if (!keyboardOpen) {
      floatingKeyboardHintShownRef.current = false;
      return;
    }
    if (
      !shouldShowFloatingKeyboardHint({
        isIpad: isIpadClient,
        isLandscape,
        isPty: mode === "pty",
        keyboardOpen,
        shownForCurrentKeyboardOpen: floatingKeyboardHintShownRef.current,
        dismissed: isFloatingKeyboardHintDismissed(),
      })
    ) {
      return;
    }

    floatingKeyboardHintShownRef.current = true;
    toast.info("可以缩小软键盘", {
      id: "ipad-floating-keyboard-hint",
      testId: "ipad-floating-keyboard-hint",
      description: "在键盘上双指向内捏合，即可切换为浮动键盘并扩大终端显示区域。",
      duration: 8000,
      classNames: {
        actionButton: "!h-11 !px-3",
      },
      action: {
        label: "不再显示",
        onClick: () => dismissFloatingKeyboardHint(),
      },
    });
  }, [effectiveKbOffset, isIpadClient, isLandscape, mode]);

  // 会话资源按 session 做 request-scoped snapshot，避免会话切换时沿用旧命令或旧文件树。
  useEffect(() => {
    if (isTerminalSession) return;
    if (!connected || !proxyOnline) return;
    if (routeSessionEnded) return;
    const relay = relayClientRef;
    if (!relay) return;
    return syncSessionResources(relay, id);
  }, [id, connected, proxyOnline, selectedProxyId, routeSessionEnded, isTerminalSession]);

  // session 通过任何路径被终止 (用户主动终止 / 子进程退出广播) 后清掉上次 chat 路由记录,
  // 否则下次冷启动还会自动跳到一个已经不存在的 sessionId, 体验上多走一步。
  useEffect(() => {
    if (routeSessionEnded) clearLastChatRoute();
  }, [routeSessionEnded]);

  // 自动恢复到已结束会话时，保留被动退出说明；无诊断或主动终止的旧会话返回列表。
  // 用户直接打开会话链接或刷新时，始终留在当前页面。
  useEffect(() => {
    if (!wasAutoRestored) return;
    if (!routeSessionEnded || (sessionExit && sessionExit.reason !== "user-terminated")) return;
    toast.info("上次会话已结束");
    navigate("/sessions", { replace: true });
  }, [wasAutoRestored, routeSessionEnded, sessionExit, navigate]);

  // 生命周期由 session.state / 活跃列表负责；provider 语义阶段优先读 agent_status，不再从 PTY 字节推断。
  // 当前路由 session 从活跃列表消失时，本页进入 terminated，避免残留审批/working 状态压过退出态。
  const statusState = resolveChatStatusState({
    connected,
    proxyOnline,
    routeSessionEnded,
    session,
    agentStatus,
    ptyState,
    hasPendingApproval: mode === "json" && pendingApprovals.some((a) => a.status === "pending"),
  });
  const ptyWaitingApproval =
    !isTerminalSession &&
    mode === "pty" &&
    presentation === "ok" &&
    statusState === "waiting_approval";
  const showPtyApprovalHint = shouldShowPtyApprovalHint({
    ptyWaitingApproval,
    ptyAutoYesEnabled,
  });
  const activeFindRequest = findRequest?.sessionId === id ? findRequest.sequence : undefined;

  function requestFind(): void {
    findRequestSequenceRef.current += 1;
    setFindRequest({ sessionId: id, sequence: findRequestSequenceRef.current });
  }

  const chat = (
    <MediaPreviewProvider sessionId={id}>
      <FileDownloadProvider sessionId={id}>
        <div
          className="flex flex-col h-full"
          style={
            {
              paddingBottom: effectiveLayoutKbInset || undefined,
              "--dev-chat-scrollbar-compensation":
                mode === "json" ? `${scrollbarWidth}px` : undefined,
            } as CSSProperties
          }
          data-keyboard-offset={effectiveKbOffset}
          data-keyboard-layout-inset={effectiveLayoutKbInset}
        >
          <ChatHeader
            sessionId={id}
            mode={mode}
            sessionEnded={routeSessionEnded}
            onFind={requestFind}
            onResizeTerminal={(action) =>
              setResizeRequest({
                sessionId: id,
                requestId: createClientOperationId("pty-resize"),
                action,
              })
            }
          />
          {!isTerminalSession && !showPtyApprovalHint && <StatusLine state={statusState} />}
          {showPtyApprovalHint && (
            <PtyApprovalHint
              kind={isCodexPty ? "input" : "approval"}
              autoYesEnabled={ptyAutoYesEnabled}
              onAutoYesChange={(enabled) => {
                if (ptyAutoYesKey) setPtyAutoYes(ptyAutoYesKey, enabled);
              }}
            />
          )}
          <div
            ref={chatStageHostRef}
            className="relative flex min-h-0 flex-1 flex-col"
            onClickCapture={(event) => {
              // A restored URL has no activation. Wait for a click inside this
              // chat, excluding actions, portaled dialogs and the voice controls.
              if (
                mode !== "json" ||
                presentation !== "ok" ||
                voiceExpanded ||
                navigator.userActivation?.isActive === false
              )
                return;
              const target = event.target;
              if (
                !(target instanceof Element) ||
                !event.currentTarget.contains(target) ||
                target.closest(
                  'button, a, input, select, textarea, [contenteditable="true"], label, audio, video, [role="button"], [role="menuitem"], [role="dialog"], [data-slot^="voice-pilot-"]',
                )
              )
                return;
              voice?.startOnEntry(id, "gesture");
            }}
            data-voice-dock-host={showVoiceDock ? "" : undefined}
          >
            <div className="flex-1 min-h-0 relative">
              {presentation === "session-ended" ? (
                // 保留被动退出原因；只有无诊断或主动终止的旧会话才自动返回列表。
                wasAutoRestored &&
                (!sessionExit || sessionExit.reason === "user-terminated") ? null : (
                  <SessionExitPanel
                    exit={sessionExit}
                    mode={mode}
                    onBack={() => navigate("/sessions")}
                  />
                )
              ) : presentation === "session-error" ? (
                <SessionExitPanel
                  exit={sessionExit}
                  mode={mode}
                  channelFailed
                  onBack={() => navigate("/sessions")}
                />
              ) : mode === "pty" ? (
                <PtyKeepAliveViewport
                  sessionId={id}
                  sessionKind={session?.kind}
                  provider={session?.provider}
                  findRequest={activeFindRequest}
                  resizeRequest={resizeRequest?.sessionId === id ? resizeRequest : undefined}
                />
              ) : (
                <ChatJsonView
                  sessionId={id}
                  findRequest={activeFindRequest}
                  showInlineStop={showVoiceDock}
                  onScrollbarWidthChange={setScrollbarWidth}
                  onReadHistory={
                    showVoiceDock
                      ? () => useVoicePilotStore.getState().setCompact(id, true)
                      : undefined
                  }
                />
              )}
              {(presentation === "relay-disconnected" || presentation === "proxy-offline") && (
                // Overlay 不替代 chat 主体: PTY 视图 unmount 会销毁 xterm 实例, BackToBottom
                // hasNewMessages 等组件状态也丢. 重连后用户期待原状态续上, panel 浮在上层挡住即可。
                <ConnectionLostPanel
                  variant={presentation === "relay-disconnected" ? "relay" : "proxy"}
                />
              )}
            </div>
            {showDrivingSheet && <VoiceDrivingSheet sessionId={id} />}
            {showVoiceDock && <VoicePilotStage sessionId={id} />}
            {showFloatingComposer && (
              <div
                ref={composerHostRef}
                className={`dev-chat-input-rail-inset dev-composer-scrim pointer-events-none absolute inset-x-0 bottom-0 z-20 overflow-visible pt-2 ${
                  effectiveLayoutKbInset > 0
                    ? "pb-2"
                    : "pb-[max(env(safe-area-inset-bottom),0.75rem)] md:pb-[max(env(safe-area-inset-bottom),1rem)]"
                }`}
                data-slot="input-bar-region"
                // Android 输入法工具栏会侵入 visual viewport 边缘；layout inset 只负责
                // 键盘覆盖区，不能替代这段 Android 专属的可见安全间距。
                data-keyboard-edge-guard={
                  isAndroidClient && effectiveKbOffset > 0 ? "true" : undefined
                }
              >
                <div className="dev-message-rail pointer-events-auto mx-auto w-full">
                  {showVoiceChatPeek && <VoiceDrivingReturnHandle sessionId={id} />}
                  <InputBar sessionId={id} />
                </div>
              </div>
            )}
          </div>
        </div>
      </FileDownloadProvider>
    </MediaPreviewProvider>
  );
  return (
    <SourceControlWorkspace
      sessionId={id}
      mode={mode}
      enabled={connected && proxyOnline && !routeSessionEnded}
    >
      {chat}
    </SourceControlWorkspace>
  );
}

function ConnectionLostPanel({ variant }: { variant: "relay" | "proxy" }) {
  const title = variant === "relay" ? "中继连接可能遇到问题" : "开发机连接可能遇到问题";
  const message =
    variant === "relay"
      ? "正在继续尝试连接中继服务器，网络恢复后会自动返回当前会话。"
      : "正在继续尝试连接开发机。若长时间没有恢复，请确认 DEV Anywhere 正在开发机上运行。";
  return (
    <div
      className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 px-6 text-center bg-background"
      data-slot="connection-lost-panel"
      data-variant={variant}
      role="status"
      aria-live="polite"
    >
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="max-w-sm text-sm text-muted-foreground">{message}</p>
    </div>
  );
}
