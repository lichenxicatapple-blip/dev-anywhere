// SessionList dual-layout 组件：page 全屏列表，sidebar 嵌入桌面侧栏。
// layout=page: 移动端全屏列表 + 底部浮动 "+ 新建会话" 按钮
// layout=sidebar: 桌面侧栏中段；"+ 新建会话" 由 Sidebar 底部 slot 通过 CreateSessionButton 单独承载
//
// Sidebar imports both SessionList and CreateSessionButton from this module; keep those exports stable.
//
// 历史会话区 (HistoryList) 渲染在活跃列表下方, 即使无活跃会话但有历史时也可见,
// 只要历史非空就提供 "继续上次对话" 的入口, 空态仅在 active=0 && history=0 时出现
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type UIEvent,
} from "react";
import { useNavigate, useMatch, useSearchParams } from "react-router";
import { chatRoute } from "@/lib/chat-route";
import {
  ArrowLeft,
  Bot,
  Loader2,
  MonitorSmartphone,
  PlusCircle,
  ScreenShare,
  Terminal,
} from "lucide-react";
import { useVoicePilotControls } from "@/voice/voice-pilot-context";
import { useSessionStore } from "@/stores/session-store";
import { useSidebarSections } from "@/stores/sidebar-sections";
import {
  getSessionListScrollTop,
  setSessionListScrollTop,
  type SessionListLayout,
} from "@/stores/session-list-view-state";
import { useChatStore } from "@/stores/chat-store";
import { useAppStore } from "@/stores/app-store";
import { Button } from "@/components/ui/button";
import { CollapsibleSection } from "@/components/ui/collapsible-section";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/shell/empty-state";
import { cn } from "@/lib/utils";
import { openRelatedSession } from "@/services/proxy-navigation";
import type {
  RemoteSubagent,
  SessionInfo,
  TerminalShell,
  TerminalShellOption,
} from "@dev-anywhere/shared";
import { ActiveSessionList } from "./active-session-list";
import { SessionRow } from "./session-row";
import { SessionSectionHeading } from "./session-section-heading";
import { TerminalShellIcon } from "./terminal-shell-icon";
import { HistoryList } from "./history-list";
import { CreateSessionDialog } from "./create-session-dialog";
import { submitTerminalCreate } from "./create-session-submit";
import { SessionRenameDialog } from "./session-rename-dialog";
import { SessionTerminationDialog } from "./session-termination-dialog";
import { proxyContext } from "@/services/proxy-context";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { toast } from "@/components/toast";
import { resolveSessionRowState } from "@/lib/session-row-state";
import { CreateFrontendPreviewDialog } from "@/components/preview/create-frontend-preview-dialog";
import { PreviewList } from "@/components/preview/preview-list";
import { RemoteDesktopSection } from "@/components/remote-desktop/remote-desktop-row";
import { samePreviewScope } from "@/services/preview-scope";
import { selectRemoteDesktopSession, useRemoteDesktopStore } from "@/stores/remote-desktop-store";

interface SessionListProps {
  layout: SessionListLayout;
}

export function SessionList({ layout }: SessionListProps) {
  const sessions = useSessionStore((s) => s.sessions);
  const sessionListLoaded = useSessionStore((s) => s.sessionListLoaded);
  const agentStatusBySessionId = useSessionStore((s) => s.agentStatusBySessionId);
  const ptyStateBySessionId = useSessionStore((s) => s.ptyStateBySessionId);
  const renameSession = useSessionStore((s) => s.renameSession);
  const chatBySessionId = useChatStore((s) => s.bySessionId);
  // 选中态绑 URL: /chat/:id 命中当前行才高亮, 离开 chat 页 (/sessions, /) 自动全部无高亮
  const chatMatch = useMatch("/chat/:id");
  const [params] = useSearchParams();
  const owner = params.get("proxy");
  const voice = useVoicePilotControls();
  const selectedProxyId = useAppStore((s) => s.selectedProxyId);
  const activeSessionId =
    !owner || owner === selectedProxyId ? (chatMatch?.params.id ?? null) : null;
  const hasProxy = !!selectedProxyId;
  const proxyListLoaded = useAppStore((s) => s.proxyListLoaded);
  const proxySwitchTarget = useAppStore((s) => s.proxySwitchTarget);
  const loadingProxyName = useSessionStore((s) => s.loadingProxyName);
  // 冷启动刷新时, proxy_list / session_list envelope 均未到, 显示 spinner 避免 no-proxy / no-session 一闪而过
  const isLoading =
    proxySwitchTarget !== null || !proxyListLoaded || (hasProxy && !sessionListLoaded);
  const loadingLabel = proxySwitchTarget?.name ?? loadingProxyName;
  const loadingMessage = loadingLabel ? `正在连接 ${loadingLabel}...` : "连接中...";
  const navigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const [createTypeOpen, setCreateTypeOpen] = useState(false);
  const [createShellOpen, setCreateShellOpen] = useState(false);
  const [createPreviewOpen, setCreatePreviewOpen] = useState(false);
  const [pendingRename, setPendingRename] = useState<SessionInfo | null>(null);
  type Termination = SessionInfo | (RemoteSubagent & { bindingId: string });
  const [pendingTermination, setPendingTermination] = useState<Termination | null>(null);
  useLayoutEffect(() => setPendingTermination(null), [selectedProxyId]);
  const { creatingTerminal, creatingShell, createTerminal } = useTerminalCreator();
  const {
    sections: { terminal: terminalExpanded },
    toggleSection,
  } = useSidebarSections(selectedProxyId);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollActive = !isLoading && hasProxy;
  // Keep relative times current every minute and on tab return.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  useLayoutEffect(() => {
    if (!scrollActive || !selectedProxyId) return;
    const el = scrollRef.current;
    if (!el) return;
    const saved = getSessionListScrollTop(layout, selectedProxyId);
    if (el.scrollTop !== saved) {
      el.scrollTop = saved;
    }
    return () => {
      // A hidden sibling layout (display:none) always reports scrollTop === 0.
      // Only flush positive offsets on unmount so it never clobbers a saved position;
      // scrolling back to 0 is already captured by handleScroll.
      if (el.scrollTop > 0) {
        setSessionListScrollTop(layout, selectedProxyId, el.scrollTop);
      }
    };
  }, [layout, selectedProxyId, scrollActive]);

  function handleScroll(event: UIEvent<HTMLDivElement>) {
    if (!selectedProxyId) return;
    setSessionListScrollTop(layout, selectedProxyId, event.currentTarget.scrollTop);
  }

  function handleRowClick(sessionId: string, mode: "pty" | "json", remote?: RemoteSubagent) {
    if (remote) {
      if (remote.proxyOnline && !remote.closing) {
        const standalone =
          window.matchMedia?.("(display-mode: standalone)").matches ||
          Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
        if (layout === "sidebar" && !standalone) {
          window.open(
            `#${chatRoute(sessionId, mode, remote.proxyId)}`,
            "_blank",
            "noopener,noreferrer",
          );
          return;
        }
        void openRelatedSession(navigate, remote.proxyId, sessionId, mode, remote.proxyName);
      }
      return;
    }
    if (mode === "json" && sessionId !== activeSessionId) voice?.startOnEntry(sessionId, "gesture");
    // URL 更新但不触发页面级 transition；AppShell 是父路由，Outlet 内直接切换。
    navigate(chatRoute(sessionId, mode, selectedProxyId), { replace: false });
  }

  function confirmTermination(session: SessionInfo | RemoteSubagent) {
    if (!("relationId" in session)) return setPendingTermination(session);
    const bindingId = useSessionStore.getState().layoutBindingId;
    if (bindingId && !session.closing) setPendingTermination({ ...session, bindingId });
  }

  function handleTerminate(session: Termination) {
    const sessionId = session.sessionId;
    const relay = relayClientRef;
    if (!relay) {
      toast.error("请先连接开发机");
      return;
    }
    if ("relationId" in session) {
      const scope = relay.getPreviewScope();
      const app = useAppStore.getState();
      const current = useSessionStore
        .getState()
        .remoteSubagents.find((c) => c.relationId === session.relationId);
      if (!current || current.closing) return;
      if (
        !scope ||
        app.proxySwitchTarget ||
        !app.proxyOnline ||
        !app.connected ||
        scope.proxyId !== app.selectedProxyId ||
        scope.bindingId !== session.bindingId ||
        !relay.sendControl({
          type: "subagent_close",
          bindingId: scope.bindingId,
          relationId: session.relationId,
          parentSessionId: session.parentSessionId,
        })
      ) {
        toast.error("无法终止子会话，请检查开发机连接");
      }
      return;
    }
    relay.sendControl({ type: "session_terminate", sessionId });
    useSessionStore.getState().removeSession(sessionId);
    useChatStore.getState().clearSession(sessionId);
    if (sessionId === activeSessionId) navigate("/sessions");
    if (
      session?.kind === "agent" &&
      session.mode === "pty" &&
      session.ptyOwner === "local-terminal"
    ) {
      // local-terminal "页面断开" 是行为说明, 给用户读完整句的时间
      toast.info("已断开页面连接，本地终端仍在运行");
    } else {
      // 其它路径已经做了 optimistic 移除, sidebar 立刻更新, toast 只是动作回执;
      // 默认 4s 太长, 缩到 1.5s 即扫即过
      toast.info("正在终止会话", { duration: 1500 });
    }
  }

  async function handleRename(sessionId: string, name: string): Promise<void> {
    const relay = relayClientRef;
    if (!relay) {
      throw new Error("请先连接开发机");
    }
    const result = await relay.renameSession(sessionId, name);
    if (!result.success) {
      throw new Error(result.error ?? "重命名失败");
    }
    renameSession(sessionId, result.name ?? name);
    toast.success("已重命名会话");
  }

  function withDisplayState(session: SessionInfo): SessionInfo {
    const hasPendingApproval =
      session.mode === "json" &&
      (chatBySessionId[session.sessionId]?.pendingApprovals.some((a) => a.status === "pending") ??
        false);
    const displayState = resolveSessionRowState({
      session,
      agentStatus: agentStatusBySessionId[session.sessionId],
      ptyState: ptyStateBySessionId[session.sessionId],
      hasPendingApproval,
    });
    return displayState === session.state ? session : { ...session, state: displayState };
  }

  function renderSessionRow(session: SessionInfo) {
    return (
      <SessionRow
        key={session.sessionId}
        session={withDisplayState(session)}
        selected={session.sessionId === activeSessionId}
        now={now}
        onClick={() => handleRowClick(session.sessionId, session.mode)}
        onRename={() => setPendingRename(session)}
        onTerminate={() => setPendingTermination(session)}
      />
    );
  }
  if (layout === "sidebar" && (isLoading || !hasProxy)) {
    return (
      <>
        <div
          className="px-4 py-3 text-sm text-muted-foreground/70"
          data-slot={isLoading ? "session-list-loading" : undefined}
          role={isLoading ? "status" : undefined}
          aria-live={isLoading ? "polite" : undefined}
        >
          {isLoading ? loadingMessage : "请先连接开发机"}
        </div>
        <CreateSessionDialog open={createOpen} onOpenChange={setCreateOpen} />
        <SessionTerminationDialog
          open={pendingTermination !== null}
          session={pendingTermination}
          onOpenChange={(open) => {
            if (!open) setPendingTermination(null);
          }}
          onConfirm={handleTerminate}
        />
        <SessionRenameDialog
          open={pendingRename !== null}
          sessionId={pendingRename?.sessionId ?? null}
          initialName={pendingRename?.name}
          onOpenChange={(open) => {
            if (!open) setPendingRename(null);
          }}
          onRename={handleRename}
        />
      </>
    );
  }
  if (layout === "page" && isLoading) {
    return (
      <div
        className="flex h-full w-full flex-col items-center justify-center gap-3 text-muted-foreground animate-in fade-in-0 duration-200 motion-reduce:animate-none"
        data-slot="session-list-loading"
        role="status"
        aria-live="polite"
      >
        <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
        <p className="max-w-[min(24rem,calc(100%-2rem))] truncate text-sm">{loadingMessage}</p>
      </div>
    );
  }
  if (layout === "page" && !hasProxy) {
    return (
      <div className="flex flex-col h-full">
        <div className="flex-1">
          <EmptyState variant="no-proxy" />
        </div>
        <CreateSessionDialog open={createOpen} onOpenChange={setCreateOpen} />
        <SessionTerminationDialog
          open={pendingTermination !== null}
          session={pendingTermination}
          onOpenChange={(open) => {
            if (!open) setPendingTermination(null);
          }}
          onConfirm={handleTerminate}
        />
        <SessionRenameDialog
          open={pendingRename !== null}
          sessionId={pendingRename?.sessionId ?? null}
          initialName={pendingRename?.name}
          onOpenChange={(open) => {
            if (!open) setPendingRename(null);
          }}
          onRename={handleRename}
        />
      </div>
    );
  }

  const agents = sessions
    .filter((s) => s.kind === "agent" && s.state !== "terminated")
    .map(withDisplayState);
  const terminals = sessions.filter((session) => session.kind === "terminal");
  const sections = (
    <>
      <ActiveSessionList
        key={selectedProxyId}
        sessions={agents}
        activeSessionId={activeSessionId}
        now={now}
        onOpen={handleRowClick}
        onRename={setPendingRename}
        onTerminate={confirmTermination}
      />
      {terminals.length > 0 && (
        <section aria-label="终端">
          <SessionSectionHeading
            section="terminal"
            count={terminals.length}
            expanded={terminalExpanded}
            onToggle={() => toggleSection("terminal")}
          />
          <CollapsibleSection open={terminalExpanded}>
            <ul role="list" className="flex w-full min-w-0 flex-col">
              {terminals.map(renderSessionRow)}
            </ul>
          </CollapsibleSection>
        </section>
      )}
      <RemoteDesktopSection />
      <PreviewList />
      <HistoryList key={`history:${selectedProxyId}`} now={now} />
    </>
  );

  if (layout === "page") {
    return (
      <div className="flex flex-col h-full">
        {/* 用原生 overflow-y-auto 而不是 radix ScrollArea: 后者内部 `display:table` wrapper */}
        {/* 会把 history 行按内容宽度撑到 800+px, 使 `truncate` 完全失效 */}
        <div
          ref={scrollRef}
          data-slot="session-list-scroll"
          onScroll={handleScroll}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain"
        >
          {sections}
        </div>
        <div className="px-4 pt-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] border-t border-border">
          <Button
            className="min-h-11 w-full md:min-h-0"
            data-slot="create-session-mobile-trigger"
            onClick={() => setCreateTypeOpen(true)}
          >
            <PlusCircle aria-hidden="true" />
            新建
          </Button>
        </div>
        <CreateSessionTypeSheet
          open={createTypeOpen}
          creatingTerminal={creatingTerminal}
          onOpenChange={setCreateTypeOpen}
          onCreateAgent={() => {
            setCreateTypeOpen(false);
            setCreateOpen(true);
          }}
          onCreateTerminal={() => {
            if (shouldChooseTerminalShell()) {
              setCreateTypeOpen(false);
              setCreateShellOpen(true);
            } else {
              void createTerminal(undefined, () => setCreateTypeOpen(false));
            }
          }}
          onCreatePreview={() => {
            setCreateTypeOpen(false);
            setCreatePreviewOpen(true);
          }}
          onOpenRemoteDesktop={() => {
            if (!canOpenNewDesktop(selectedProxyId)) return;
            setCreateTypeOpen(false);
            if (selectedProxyId) {
              useRemoteDesktopStore.getState().open(selectedProxyId);
              navigate("/remote-desktop");
            }
          }}
        />
        <CreateTerminalShellDialog
          layout="mobile"
          open={createShellOpen}
          creatingTerminal={creatingTerminal}
          creatingShell={creatingShell}
          onOpenChange={setCreateShellOpen}
          onBack={() => {
            setCreateShellOpen(false);
            setCreateTypeOpen(true);
          }}
          onCreate={(shell) => void createTerminal(shell, () => setCreateShellOpen(false))}
        />
        <CreateSessionDialog open={createOpen} onOpenChange={setCreateOpen} />
        <CreateFrontendPreviewDialog open={createPreviewOpen} onOpenChange={setCreatePreviewOpen} />
        <SessionTerminationDialog
          open={pendingTermination !== null}
          session={pendingTermination}
          onOpenChange={(open) => {
            if (!open) setPendingTermination(null);
          }}
          onConfirm={handleTerminate}
        />
        <SessionRenameDialog
          open={pendingRename !== null}
          sessionId={pendingRename?.sessionId ?? null}
          initialName={pendingRename?.name}
          onOpenChange={(open) => {
            if (!open) setPendingRename(null);
          }}
          onRename={handleRename}
        />
      </div>
    );
  }

  // layout === "sidebar": 列表占据 Sidebar 中段；底部 CTA 由 CreateSessionButton 承载
  // "活跃会话" section 标签必须和行列表 / HistoryList 同属一个滚动容器, 否则滚动历史时标题会误导当前分区。
  // 直接用 overflow-y-auto 而非 ScrollArea，避免 radix ScrollArea 内部 table-wrapper 打破 truncate 链路
  return (
    <>
      <div
        ref={scrollRef}
        data-slot="session-list-scroll"
        onScroll={handleScroll}
        className="dev-sidebar-scroll h-full overflow-y-auto overscroll-contain"
      >
        {sections}
      </div>
      <CreateSessionDialog open={createOpen} onOpenChange={setCreateOpen} />
      <SessionTerminationDialog
        open={pendingTermination !== null}
        session={pendingTermination}
        onOpenChange={(open) => {
          if (!open) setPendingTermination(null);
        }}
        onConfirm={handleTerminate}
      />
      <SessionRenameDialog
        open={pendingRename !== null}
        sessionId={pendingRename?.sessionId ?? null}
        initialName={pendingRename?.name}
        onOpenChange={(open) => {
          if (!open) setPendingRename(null);
        }}
        onRename={handleRename}
      />
    </>
  );
}

function useTerminalCreator() {
  const navigate = useNavigate();
  const [creatingShell, setCreatingShell] = useState<TerminalShell | "default" | null>(null);
  const creatingTerminal = creatingShell !== null;

  async function createTerminal(shell?: TerminalShell, onCreated?: () => void): Promise<void> {
    const app = useAppStore.getState();
    if (
      creatingTerminal ||
      !app.connected ||
      !app.proxyOnline ||
      !app.selectedProxyId ||
      app.proxySwitchTarget
    )
      return;
    if (needsWindowsShellDetection(app)) return;
    if (shell && !app.terminalShells?.some((option) => option.id === shell)) return;
    setCreatingShell(shell ?? "default");
    try {
      const relay = relayClientRef;
      const sessions = useSessionStore.forScope();
      const result = await submitTerminalCreate({ relay, shell, proxyId: app.selectedProxyId });
      if (result.type === "success") sessions.getState().addSession(result.session);
      if (
        relay !== relayClientRef ||
        app.selectedProxyId !== useAppStore.getState().selectedProxyId
      )
        return;
      if (result.type !== "success") {
        toast.error(result.message);
        return;
      }
      onCreated?.();
      navigate(result.route);
    } finally {
      setCreatingShell(null);
    }
  }

  return { creatingTerminal, creatingShell, createTerminal };
}

function needsWindowsShellDetection(state: ReturnType<typeof useAppStore.getState>): boolean {
  return (
    !state.terminalShellsLoaded &&
    state.proxies.find((proxy) => proxy.proxyId === state.selectedProxyId)?.osName === "Windows"
  );
}

function useTerminalShellChoices(open: boolean) {
  const terminalShells = useAppStore((state) => state.terminalShells);
  const needsDetection = useAppStore(needsWindowsShellDetection);
  const proxyId = useAppStore((state) => state.selectedProxyId);
  const [failed, setFailed] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);

  useEffect(() => {
    if (!open || !needsDetection) return;
    let cancelled = false;
    const relay = relayClientRef;
    const scope = relay?.getPreviewScope();
    setFailed(false);
    if (!relay || !scope || scope.proxyId !== proxyId) {
      setFailed(true);
      return;
    }
    void relay.requestProxyInfo().then(
      (info) => {
        const app = useAppStore.getState();
        const currentScope = relay.getPreviewScope();
        if (
          cancelled ||
          !app.connected ||
          !app.proxyOnline ||
          app.selectedProxyId !== proxyId ||
          !currentScope ||
          !samePreviewScope(scope, currentScope)
        )
          return;
        proxyContext(relay).connection.getState().setTerminalShells(info.terminalShells);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, needsDetection, proxyId, retryAttempt]);

  return {
    terminalShells,
    needsDetection,
    failed,
    retry: () => setRetryAttempt((attempt) => attempt + 1),
  };
}

const DEFAULT_TERMINAL_OPTIONS: Array<{ id?: TerminalShell; label: string }> = [
  { label: "启动 Shell" },
];

function terminalCreateOptions(shells: TerminalShellOption[] | null) {
  return shells?.length ? shells : DEFAULT_TERMINAL_OPTIONS;
}

function shouldChooseTerminalShell(): boolean {
  const app = useAppStore.getState();
  return needsWindowsShellDetection(app) || !!app.terminalShells?.length;
}

// 未绑定 proxy 时: 视觉置灰 (aria-disabled + 手动 class), 但点击触发 Tooltip 解释原因
export function CreateSessionButton() {
  const navigate = useNavigate();
  const [typeMenuOpen, setTypeMenuOpen] = useState(false);
  const [shellOpen, setShellOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [tipOpen, setTipOpen] = useState(false);
  const suppressMenuRestoreFocusRef = useRef(false);
  const selectedProxyId = useAppStore((s) => s.selectedProxyId);
  const hasProxy = !!selectedProxyId;
  const switchingProxy = useAppStore((s) => s.proxySwitchTarget !== null);
  const canCreate = hasProxy && !switchingProxy;
  const hasRemoteDesktop = useRemoteDesktopStore(
    (s) => selectRemoteDesktopSession(s, selectedProxyId) !== null,
  );
  const { creatingTerminal, creatingShell, createTerminal } = useTerminalCreator();

  function showBlockedTip() {
    setTipOpen(true);
    window.setTimeout(() => setTipOpen(false), 2000);
  }

  function handleCreateAgent() {
    if (!canCreate) {
      showBlockedTip();
      return;
    }
    suppressMenuRestoreFocusRef.current = true;
    setOpen(true);
  }

  function handleCreateTerminal() {
    if (!canCreate) {
      showBlockedTip();
      return;
    }
    suppressMenuRestoreFocusRef.current = true;
    if (shouldChooseTerminalShell()) {
      setShellOpen(true);
    } else {
      void createTerminal();
    }
  }

  function handleCreatePreview() {
    if (!canCreate) {
      showBlockedTip();
      return;
    }
    suppressMenuRestoreFocusRef.current = true;
    setPreviewOpen(true);
  }

  function handleOpenRemoteDesktop() {
    if (!canCreate || !selectedProxyId) {
      showBlockedTip();
      return;
    }
    if (!canOpenNewDesktop(selectedProxyId)) return;
    suppressMenuRestoreFocusRef.current = true;
    useRemoteDesktopStore.getState().open(selectedProxyId);
    navigate("/remote-desktop");
  }

  function handleBlockedTrigger(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    showBlockedTip();
  }

  const triggerButton = (
    <Button
      variant="outline"
      data-slot="create-session-trigger"
      className={cn(
        "h-[46px] w-full justify-center gap-2 rounded-[12px] border-border/80 bg-background/85 px-3 transition-[color,background-color,border-color,transform] duration-[var(--duration-press)] ease-[var(--ease-out)] active:not-disabled:scale-[0.97] pointer-fine:hover:border-foreground/15 pointer-fine:hover:bg-accent",
        !canCreate && "opacity-50 pointer-fine:hover:bg-background/85",
      )}
      aria-label="新建"
      aria-disabled={!canCreate}
      onClick={!canCreate ? handleBlockedTrigger : undefined}
    >
      <PlusCircle className="size-4 text-muted-foreground" aria-hidden="true" />
      <span className="truncate">新建</span>
    </Button>
  );

  const menuButton = canCreate ? (
    <DropdownMenu open={typeMenuOpen} onOpenChange={setTypeMenuOpen}>
      <DropdownMenuTrigger asChild>{triggerButton}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-72 p-1.5"
        data-slot="create-session-type-menu"
        onCloseAutoFocus={(event) => {
          if (!suppressMenuRestoreFocusRef.current) return;
          suppressMenuRestoreFocusRef.current = false;
          event.preventDefault();
        }}
      >
        <CreateMenuOption
          slot="create-agent-session-item"
          icon={<Bot className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
          title="Agent 会话"
          description="启动 Claude、Codex 等 AI 助手"
          onSelect={handleCreateAgent}
        />
        <CreateMenuOption
          slot="create-terminal-session-item"
          icon={
            <Terminal className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          }
          title={creatingTerminal ? "正在创建 Shell 会话..." : "Shell 会话"}
          description="在开发机打开交互式终端"
          disabled={creatingTerminal}
          onSelect={handleCreateTerminal}
        />
        <DropdownMenuSeparator className="my-1.5" />
        <CreateMenuOption
          slot="create-frontend-preview-item"
          icon={
            <MonitorSmartphone
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          }
          title="预览"
          description="在浏览器中预览网页或设备模拟器"
          onSelect={handleCreatePreview}
        />
        <CreateMenuOption
          slot="create-remote-desktop-item"
          icon={
            <ScreenShare
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          }
          title="远程桌面"
          disabled={hasRemoteDesktop}
          description={hasRemoteDesktop ? "远程桌面已连接" : "查看和操控当前开发机桌面"}
          onSelect={handleOpenRemoteDesktop}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  ) : (
    triggerButton
  );

  return (
    <>
      {canCreate ? (
        menuButton
      ) : (
        <Tooltip
          open={!canCreate ? tipOpen : undefined}
          onOpenChange={!canCreate ? setTipOpen : undefined}
        >
          <TooltipTrigger asChild>{menuButton}</TooltipTrigger>
          <TooltipContent side="top">
            {switchingProxy ? "正在切换开发机" : "请先连接开发机"}
          </TooltipContent>
        </Tooltip>
      )}
      <CreateTerminalShellDialog
        layout="desktop"
        open={shellOpen}
        creatingTerminal={creatingTerminal}
        creatingShell={creatingShell}
        onOpenChange={setShellOpen}
        onBack={() => {
          setShellOpen(false);
          setTypeMenuOpen(true);
        }}
        onCreate={(shell) => void createTerminal(shell, () => setShellOpen(false))}
      />
      <CreateSessionDialog open={open} onOpenChange={setOpen} />
      <CreateFrontendPreviewDialog open={previewOpen} onOpenChange={setPreviewOpen} />
    </>
  );
}

function CreateSessionTypeSheet({
  open,
  creatingTerminal,
  onOpenChange,
  onCreateAgent,
  onCreateTerminal,
  onCreatePreview,
  onOpenRemoteDesktop,
}: {
  open: boolean;
  creatingTerminal: boolean;
  onOpenChange: (open: boolean) => void;
  onCreateAgent: () => void;
  onCreateTerminal: () => void;
  onCreatePreview: () => void;
  onOpenRemoteDesktop: () => void;
}) {
  const suppressRestoreFocusRef = useRef(false);
  const selectedProxyId = useAppStore((s) => s.selectedProxyId);
  const hasRemoteDesktop = useRemoteDesktopStore(
    (s) => selectRemoteDesktopSession(s, selectedProxyId) !== null,
  );
  function chooseSessionType(create: () => void) {
    suppressRestoreFocusRef.current = true;
    create();
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        overlayClassName="bg-black/10 dark:bg-black/30"
        className="inset-x-2 w-auto rounded-t-xl border border-border/80 bg-background px-3 pb-[max(theme(spacing.4),env(safe-area-inset-bottom))] pt-3 shadow-2xl"
        data-slot="create-session-type-sheet"
        focusSurfaceOnOpen
        onCloseAutoFocus={(event) => {
          if (!suppressRestoreFocusRef.current) return;
          suppressRestoreFocusRef.current = false;
          event.preventDefault();
        }}
      >
        <SheetHeader className="px-1 pb-1 pt-0 text-left">
          <SheetTitle>新建</SheetTitle>
        </SheetHeader>
        <div className="grid gap-1 pb-1" data-slot="create-session-type-options">
          <CreateSheetOption
            slot="create-agent-session-sheet-item"
            icon={
              <Bot className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            }
            title="Agent 会话"
            description="启动 Claude、Codex 等 AI 助手"
            onClick={() => chooseSessionType(onCreateAgent)}
          />
          <CreateSheetOption
            slot="create-terminal-session-sheet-item"
            icon={
              <Terminal
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            }
            title={creatingTerminal ? "正在创建 Shell 会话..." : "Shell 会话"}
            description="在开发机打开交互式终端"
            disabled={creatingTerminal}
            onClick={() => chooseSessionType(onCreateTerminal)}
          />
          <div className="mx-1 my-1 h-px bg-border" aria-hidden="true" />
          <CreateSheetOption
            slot="create-frontend-preview-sheet-item"
            icon={
              <MonitorSmartphone
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            }
            title="预览"
            description="在浏览器中预览网页或设备模拟器"
            onClick={() => chooseSessionType(onCreatePreview)}
          />
          <CreateSheetOption
            slot="create-remote-desktop-sheet-item"
            icon={
              <ScreenShare
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            }
            title="远程桌面"
            disabled={hasRemoteDesktop}
            description={hasRemoteDesktop ? "远程桌面已连接" : "查看和操控当前开发机桌面"}
            onClick={() => chooseSessionType(onOpenRemoteDesktop)}
          />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function CreateTerminalShellDialog({
  layout,
  open,
  creatingTerminal,
  creatingShell,
  onOpenChange,
  onBack,
  onCreate,
}: {
  layout: "desktop" | "mobile";
  open: boolean;
  creatingTerminal: boolean;
  creatingShell: TerminalShell | "default" | null;
  onOpenChange: (open: boolean) => void;
  onBack: () => void;
  onCreate: (shell?: TerminalShell) => void;
}) {
  const { terminalShells, needsDetection, failed, retry } = useTerminalShellChoices(open);
  const suppressRestoreFocusRef = useRef(false);
  const canCreate = useAppStore(
    (state) =>
      state.connected && state.proxyOnline && !!state.selectedProxyId && !state.proxySwitchTarget,
  );
  const content = (
    <div className="grid gap-2" data-slot="terminal-shell-options">
      {needsDetection ? (
        <Button
          type="button"
          variant="ghost"
          className="min-h-12 justify-start gap-3 rounded-md px-3 text-left"
          data-slot="terminal-shell-detection"
          disabled={!failed}
          onClick={retry}
        >
          <Terminal className="size-4 text-muted-foreground" aria-hidden="true" />
          {failed ? "终端检测失败，点击重试" : "正在检测终端..."}
        </Button>
      ) : (
        terminalCreateOptions(terminalShells).map((option) => (
          <Button
            key={option.id ?? "default"}
            type="button"
            variant="ghost"
            className="min-h-12 justify-start gap-3 rounded-md px-3 text-left"
            data-slot="terminal-shell-option"
            data-shell={option.id}
            disabled={creatingTerminal || !canCreate}
            onClick={() => onCreate(option.id)}
          >
            <TerminalShellIcon shell={option.id} label={option.label} />
            {creatingShell === (option.id ?? "default") ? "正在创建 Shell 会话..." : option.label}
          </Button>
        ))
      )}
      <div className="mx-1 h-px bg-border" aria-hidden="true" />
      <Button
        type="button"
        variant="ghost"
        className="min-h-11 justify-start gap-3 px-3 text-muted-foreground"
        disabled={creatingTerminal}
        onClick={() => {
          suppressRestoreFocusRef.current = true;
          onBack();
        }}
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
        返回
      </Button>
    </div>
  );
  function handleCloseAutoFocus(event: Event) {
    if (!suppressRestoreFocusRef.current) return;
    suppressRestoreFocusRef.current = false;
    event.preventDefault();
  }

  if (layout === "mobile") {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          overlayClassName="bg-black/10 dark:bg-black/30"
          className="inset-x-2 w-auto rounded-t-xl border border-border/80 bg-background px-3 pb-[max(theme(spacing.4),env(safe-area-inset-bottom))] pt-3 shadow-2xl"
          data-slot="create-terminal-shell-dialog"
          focusSurfaceOnOpen
          onCloseAutoFocus={handleCloseAutoFocus}
        >
          <SheetHeader className="px-1 pb-1 pt-0 text-left">
            <SheetTitle>Shell 会话</SheetTitle>
          </SheetHeader>
          {content}
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-sm"
        data-slot="create-terminal-shell-dialog"
        focusSurfaceOnOpen
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Shell 会话</DialogTitle>
        </DialogHeader>
        {content}
      </DialogContent>
    </Dialog>
  );
}

function canOpenNewDesktop(proxyId: string | null) {
  return (
    proxyId &&
    proxyId === useAppStore.getState().selectedProxyId &&
    !selectRemoteDesktopSession(useRemoteDesktopStore.getState(), proxyId)
  );
}

function CreateMenuOption({
  slot,
  icon,
  title,
  description,
  disabled,
  onSelect,
}: {
  slot: string;
  icon: ReactNode;
  title: string;
  description: string;
  disabled?: boolean;
  onSelect: () => void;
}) {
  const titleId = useId();
  const descId = useId();
  return (
    <DropdownMenuItem
      className="items-start gap-2.5 rounded-md px-2.5 py-2"
      data-slot={slot}
      disabled={disabled}
      aria-labelledby={titleId}
      aria-describedby={descId}
      onSelect={onSelect}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2 leading-5">
          <span id={titleId} className="font-medium text-foreground">
            {title}
          </span>
        </span>
        <span id={descId} className="mt-0.5 block text-xs leading-4 text-muted-foreground">
          {description}
        </span>
      </span>
    </DropdownMenuItem>
  );
}

function CreateSheetOption({
  slot,
  icon,
  title,
  description,
  disabled,
  onClick,
}: {
  slot: string;
  icon: ReactNode;
  title: string;
  description: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  const titleId = useId();
  const descId = useId();
  return (
    <Button
      type="button"
      variant="ghost"
      className="h-auto items-start justify-start gap-3 rounded-md px-3 py-2.5 text-left"
      data-slot={slot}
      disabled={disabled}
      aria-labelledby={titleId}
      aria-describedby={descId}
      onClick={onClick}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2 leading-5">
          <span id={titleId} className="font-medium text-foreground">
            {title}
          </span>
        </span>
        <span
          id={descId}
          className="mt-0.5 block whitespace-normal text-xs leading-4 text-muted-foreground"
        >
          {description}
        </span>
      </span>
    </Button>
  );
}
