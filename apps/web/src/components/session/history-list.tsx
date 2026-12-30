// 历史会话区: 读 useSessionStore.historySessions, 按 projectDir 分组, 双层折叠
// 外层: section 整体默认折叠, 点 "历史会话" header 整体展开; 活跃会话优先占主视野
// 内层: 展开后每个 projectDir group 默认再折叠, 点 chevron 才看到 HistoryRow
// 点击行 → session_create + resumeSessionId; 同一时刻只允许 1 个 resume 在飞。
// 刷新按钮: 通过 RelayClient 请求历史会话，proxy 会重新扫描各 Provider 的原生历史记录。
// group 顺序沿用 historySessions 的 updatedAt 降序 (proxy 保证), 最近活跃的 project 在最上
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { chatRoute } from "@/lib/chat-route";
import {
  Check,
  ChevronRight,
  ListChecks,
  Loader2,
  MessageSquare,
  RefreshCw,
  TerminalSquare,
} from "lucide-react";
import { ControlErrorCode, type HistorySession, type SessionInfo } from "@dev-anywhere/shared";
import { Button } from "@/components/ui/button";
import { CollapsibleSection } from "@/components/ui/collapsible-section";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useSessionStore } from "@/stores/session-store";
import { useHistoryListViewState } from "@/stores/session-list-view-state";
import { useAppStore } from "@/stores/app-store";
import { useFileStore } from "@/stores/file-store";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { toast } from "@/components/toast";
import { cn } from "@/lib/utils";
import { formatRemotePath } from "@/lib/format-remote-path";
import {
  compareProvider,
  historySessionProvider,
  providerLabel,
  type SessionProvider,
} from "@/lib/session-provider";
import { useMediaQuery } from "@/hooks/use-media-query";
import { AgentProviderIcon } from "./agent-provider-icon";
import { SessionSectionHeading } from "./session-section-heading";
import { HistoryRow } from "./history-row";
import { BypassPermissionWarning } from "./bypass-permission-warning";
import { loadSessionHistory } from "@/services/session-history-loader";
import { samePreviewScope, type PreviewScope } from "@/services/preview-scope";

interface HistoryListProps {
  now?: number;
}

type RestoreMode = "pty" | "json";
type RestorePermissionMode = "default" | "auto" | "acceptEdits" | "plan" | "bypassPermissions";

const historyKey = (session: Pick<HistorySession, "id" | "provider">) =>
  `${session.provider}:${session.id}`;

// Closing clears the action target immediately. Keep the last open view for Radix's
// exit animation, including the busy button if the operation just succeeded.
function useDialogSnapshot<T>(target: T | null, busy: boolean) {
  const [snapshot, setSnapshot] = useState({ target, busy });
  if (target !== null && (target !== snapshot.target || busy !== snapshot.busy)) {
    setSnapshot({ target, busy });
  }
  return snapshot;
}

export function HistoryList({ now }: HistoryListProps) {
  const homePath = useFileStore((s) => s.homePath);
  const historySessions = useSessionStore((s) => s.historySessions);
  const historyLoadStatus = useSessionStore((s) => s.historyLoadStatus);
  const proxyId = useAppStore((s) => s.selectedProxyId);
  const [resumingId, setResumingId] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<HistorySession | null>(null);
  const [restoreMode, setRestoreMode] = useState<RestoreMode>("json");
  const [restorePermissionMode, setRestorePermissionMode] =
    useState<RestorePermissionMode>("default");
  // 整个历史会话区默认折叠, 让活跃会话占据主视野; 点 header 整体展开后再点 group chevron 看行
  // 展开态仅保存在内存中（按开发机隔离），移动端返回列表时保留上次状态，整页刷新仍默认折叠。
  const {
    sectionExpanded,
    collapsedProviders,
    expandedGroups,
    setSectionExpanded,
    toggleSectionExpanded,
    toggleProviderCollapsed,
    toggleGroupExpanded,
  } = useHistoryListViewState(proxyId);
  const [selection, setSelection] = useState<{ scope: PreviewScope; keys: Set<string> } | null>(
    null,
  );
  const [trashTarget, setTrashTarget] = useState<{
    scope: PreviewScope;
    sessions: HistorySession[];
    errors?: Map<string, string>;
  } | null>(null);
  const [trashing, setTrashing] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    setSelection(null);
    setTrashTarget(null);
  }, [proxyId]);

  const providerGroups = useMemo(() => {
    const providerMap = new Map<
      SessionProvider,
      Map<string, { dir: string; sessions: HistorySession[] }>
    >();
    for (const h of historySessions) {
      const provider = historySessionProvider(h);
      let projectMap = providerMap.get(provider);
      if (!projectMap) {
        projectMap = new Map<string, { dir: string; sessions: HistorySession[] }>();
        providerMap.set(provider, projectMap);
      }
      const groupDir = normalizeHistoryProjectDir(h.projectDir);
      const bucket = projectMap.get(groupDir);
      if (bucket) bucket.sessions.push(h);
      else projectMap.set(groupDir, { dir: groupDir, sessions: [h] });
    }
    return Array.from(providerMap.entries())
      .sort(([a], [b]) => compareProvider(a, b))
      .map(([provider, projectMap]) => ({
        provider,
        sessions: Array.from(projectMap.values()).flatMap((group) => group.sessions),
        projects: Array.from(projectMap.values()).map((group) => ({
          dir: group.dir,
          shortDir: formatRemotePath(group.dir, homePath, { compact: true }),
          sessions: group.sessions,
        })),
      }));
  }, [historySessions, homePath]);

  function openRestoreDialog(h: HistorySession) {
    setRestoreTarget(h);
    setRestoreMode(defaultRestoreMode(h));
    setRestorePermissionMode(defaultRestorePermissionMode(h));
  }

  async function handleResume(
    h: HistorySession,
    mode: RestoreMode,
    permissionMode?: RestorePermissionMode,
  ) {
    if (resumingId) return;
    const relay = relayClientRef;
    if (!relay) {
      toast.error("请先连接开发机");
      return;
    }
    const sessions = useSessionStore.forScope();
    const current = () =>
      relay === relayClientRef && proxyId === useAppStore.getState().selectedProxyId;
    setResumingId(h.id);
    const provider = historySessionProvider(h);
    try {
      const ctrl = await relay.createSession({
        kind: "agent",
        cwd: h.projectDir,
        mode,
        provider,
        resumeSessionId: h.id,
        ...(permissionMode ? { permissionMode } : {}),
      });
      if (!ctrl.success) {
        if (!current()) return;
        if (ctrl.errorCode === ControlErrorCode.SESSION_ALREADY_ACTIVE) {
          useSessionStore.getState().setCodexActiveWriterConflict({
            ...(ctrl.activeWriterPid ? { activeWriterPid: ctrl.activeWriterPid } : {}),
          });
          setRestoreTarget(null);
          return;
        }
        toast.error(`恢复失败：${ctrl.error}`);
        return;
      }
      if (ctrl.kind !== "agent") {
        toast.error("恢复失败：开发机返回了错误的会话类型");
        return;
      }
      const common = {
        sessionId: ctrl.sessionId,
        kind: "agent" as const,
        ...(ctrl.name !== undefined ? { name: ctrl.name } : {}),
        ...(ctrl.nameLocked !== undefined ? { nameLocked: ctrl.nameLocked } : {}),
        state: "idle" as const,
        cwd: ctrl.cwd,
        lastActive: ctrl.lastActive,
        provider: ctrl.provider,
      };
      const newSession: SessionInfo =
        ctrl.mode === "pty"
          ? { ...common, mode: "pty", ptyOwner: ctrl.ptyOwner }
          : { ...common, mode: "json" };
      sessions.getState().addSession(newSession);
      if (!current()) return;
      navigate(chatRoute(ctrl.sessionId, ctrl.mode, proxyId));
      setRestoreTarget(null);
    } catch (err) {
      if (current()) toast.error(`恢复失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setResumingId(null);
    }
  }

  function handleRefresh() {
    const relay = relayClientRef;
    // 两套响应式列表会同时挂载；以 store 的同步值做最后一道门禁，避免快速双击/跨布局重复扫描。
    if (!relay || useSessionStore.getState().historyLoadStatus === "loading") return;
    void loadSessionHistory(relay).then((result) => {
      if (relay === relayClientRef && result.status === "failed") {
        toast.error(result.error instanceof Error ? result.error.message : String(result.error));
      }
    });
  }

  function toggleSelection(h: HistorySession) {
    setSelection((current) => {
      if (!current) return null;
      const keys = new Set(current.keys);
      const key = historyKey(h);
      if (keys.has(key)) keys.delete(key);
      else keys.add(key);
      return { ...current, keys };
    });
  }

  function toggleSelectionMode() {
    if (selection) {
      setSelection(null);
      return;
    }
    const scope = relayClientRef?.getPreviewScope();
    if (!scope) {
      toast.error("请先连接开发机");
      return;
    }
    setSectionExpanded(true);
    setSelection({ scope, keys: new Set() });
  }

  function openTrashDialog(sessions: HistorySession[], scope = relayClientRef?.getPreviewScope()) {
    if (!scope) {
      toast.error("请先连接开发机");
      return;
    }
    setTrashTarget({ scope, sessions });
  }

  async function handleTrash() {
    if (!trashTarget || trashing) return;
    const relay = relayClientRef;
    if (!relay) {
      toast.error("请先连接开发机");
      return;
    }
    const { scope, sessions } = trashTarget;
    const isCurrent = () => {
      const current = relay.getPreviewScope();
      return (
        relay === relayClientRef &&
        current !== null &&
        samePreviewScope(current, scope) &&
        useAppStore.getState().selectedProxyId === scope.proxyId
      );
    };
    setTrashing(true);
    try {
      const results = await relay.trashSessionHistory(
        scope,
        sessions.map(({ id, provider }) => ({ id, provider })),
      );
      if (!isCurrent()) return;
      const byKey = new Map(results.map((result) => [historyKey(result), result]));
      const errors = new Map<string, string>();
      const deleted = new Set<string>();
      for (const session of sessions) {
        const key = historyKey(session);
        const result = byKey.get(key);
        if (result && !result.error) deleted.add(key);
        else errors.set(key, result?.error ?? "未收到删除结果，请刷新会话列表确认");
      }
      if (deleted.size > 0) {
        const store = useSessionStore.getState();
        store.setHistorySessions(
          store.historySessions.filter((session) => !deleted.has(historyKey(session))),
        );
        setSelection(
          (current) =>
            current && {
              ...current,
              keys: new Set([...current.keys].filter((key) => !deleted.has(key))),
            },
        );
        toast.success(
          sessions.length === 1 ? "已移入回收站" : `已将 ${deleted.size} 条会话移入回收站`,
        );
      }
      if (errors.size > 0) {
        setTrashTarget({
          scope,
          sessions: sessions.filter((session) => errors.has(historyKey(session))),
          errors,
        });
      } else {
        setTrashTarget(null);
        setSelection(null);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setTrashing(false);
    }
  }

  function toggleGroup(provider: SessionProvider, dir: string) {
    toggleGroupExpanded(historyProjectGroupKey(provider, dir));
  }

  function toggleProvider(provider: SessionProvider) {
    toggleProviderCollapsed(provider);
  }

  const hasHistory = historySessions.length > 0;
  const selected = selection
    ? historySessions.filter((session) => selection.keys.has(historyKey(session)))
    : [];
  const historyLoading = historyLoadStatus === "loading";
  const { target: trash, busy: deleting } = useDialogSnapshot(trashTarget, trashing);

  return (
    <div data-slot="history-list" className="flex flex-col">
      <SessionSectionHeading
        section="history"
        count={historySessions.length}
        expanded={sectionExpanded}
        onToggle={toggleSectionExpanded}
        action={
          <div className="flex items-center">
            {hasHistory && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={selection ? "取消批量删除" : "批量删除"}
                aria-pressed={selection !== null}
                title={selection ? "取消批量删除" : "批量删除"}
                onClick={toggleSelectionMode}
                disabled={trashing || historyLoading || resumingId !== null}
                data-slot="history-select"
                className="size-11 md:size-8"
              >
                <ListChecks aria-hidden="true" />
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="刷新全部会话"
              aria-busy={historyLoading}
              title={historyLoading ? "正在加载" : "刷新"}
              onClick={handleRefresh}
              disabled={historyLoading || trashing}
              data-slot="history-refresh"
              className="size-11 md:size-8"
            >
              <RefreshCw
                className={cn(
                  "size-3.5",
                  historyLoading && "animate-spin motion-reduce:animate-none",
                )}
                aria-hidden="true"
              />
            </Button>
          </div>
        }
      />
      {!hasHistory && historyLoading && (
        <div
          className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground/80"
          data-slot="history-loading"
          role="status"
          aria-live="polite"
        >
          <Loader2
            className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span>正在加载会话记录...</span>
        </div>
      )}
      {!hasHistory && historyLoadStatus === "idle" && (
        <div
          className="px-4 py-3 text-sm text-muted-foreground/80"
          data-slot="history-idle"
          role="status"
        >
          会话记录尚未加载
        </div>
      )}
      {!hasHistory && historyLoadStatus === "error" && (
        <div
          className="px-4 py-3 text-sm text-muted-foreground/80"
          data-slot="history-error"
          role="status"
        >
          会话记录加载失败，请点击刷新重试
        </div>
      )}
      {hasHistory && historyLoadStatus === "error" && (
        <div
          className="px-4 pb-2 text-xs text-muted-foreground/80"
          data-slot="history-stale"
          role="status"
        >
          刷新失败，当前显示上次加载的结果
        </div>
      )}
      {!hasHistory && historyLoadStatus === "loaded" && (
        <div className="px-4 py-3 text-sm text-muted-foreground/70" data-slot="history-empty">
          暂无会话记录
        </div>
      )}
      {hasHistory && (
        <CollapsibleSection open={sectionExpanded}>
          {selection && (
            <div className="flex items-center justify-between gap-2 px-4 py-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={trashing}
                onClick={() =>
                  setSelection({
                    scope: selection.scope,
                    keys: new Set(
                      selected.length === historySessions.length
                        ? []
                        : historySessions.map(historyKey),
                    ),
                  })
                }
              >
                {selected.length === historySessions.length ? "取消全选" : "全选"}
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={!selected.length || trashing}
                onClick={() => openTrashDialog(selected, selection.scope)}
                data-slot="history-trash-selected"
              >
                {selected.length ? `删除所选（${selected.length}）` : "删除所选"}
              </Button>
            </div>
          )}
          <ul role="list" className="flex flex-col">
            {providerGroups.map((providerGroup) => {
              const providerCollapsed = collapsedProviders.includes(providerGroup.provider);
              return (
                <li key={providerGroup.provider}>
                  <button
                    type="button"
                    onClick={() => toggleProvider(providerGroup.provider)}
                    aria-expanded={!providerCollapsed}
                    data-slot="history-provider-header"
                    data-expanded={!providerCollapsed}
                    className={cn(
                      "w-full flex items-center gap-2 px-4 pt-2 pb-1 min-h-[32px]",
                      "text-xs text-muted-foreground text-left transition-colors outline-none",
                      "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                    )}
                  >
                    <AgentProviderIcon provider={providerGroup.provider} />
                    <span className="font-mono">{providerLabel(providerGroup.provider)}</span>
                    <span className="h-px flex-1 bg-border/70" aria-hidden="true" />
                    <span className="tabular-nums">{providerGroup.sessions.length}</span>
                    <ChevronRight
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground/80 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                        !providerCollapsed && "rotate-90",
                      )}
                      aria-hidden="true"
                    />
                  </button>
                  <CollapsibleSection open={!providerCollapsed}>
                    <ul role="list" className="flex flex-col">
                      {providerGroup.projects.map((g) => {
                        const groupKey = historyProjectGroupKey(providerGroup.provider, g.dir);
                        const expanded = expandedGroups.includes(groupKey);
                        return (
                          <li key={groupKey}>
                            <button
                              type="button"
                              onClick={() => toggleGroup(providerGroup.provider, g.dir)}
                              aria-expanded={expanded}
                              data-slot="history-group-header"
                              data-expanded={expanded}
                              className={cn(
                                "w-full flex items-center gap-1.5 pl-6 pr-4 py-2 min-h-[36px]",
                                "text-left transition-colors outline-none",
                                "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                              )}
                            >
                              <span
                                className="text-sm font-mono truncate flex-1 min-w-0"
                                title={g.dir}
                              >
                                {g.shortDir}
                              </span>
                              <span className="text-xs text-muted-foreground/80 tabular-nums shrink-0">
                                {g.sessions.length}
                              </span>
                              <ChevronRight
                                className={cn(
                                  "size-3.5 shrink-0 text-muted-foreground/80 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                                  expanded && "rotate-90",
                                )}
                                aria-hidden="true"
                              />
                            </button>
                            <CollapsibleSection open={expanded}>
                              <ul role="list" className="flex flex-col">
                                {g.sessions.map((h) => (
                                  <HistoryRow
                                    key={historyKey(h)}
                                    session={h}
                                    now={now}
                                    disabled={resumingId !== null || trashing}
                                    loading={resumingId === h.id}
                                    onClick={() => openRestoreDialog(h)}
                                    onDelete={() => openTrashDialog([h])}
                                    selected={selection?.keys.has(historyKey(h))}
                                    onSelectionChange={
                                      selection ? () => toggleSelection(h) : undefined
                                    }
                                    modeTag={h.preferredMode}
                                  />
                                ))}
                              </ul>
                            </CollapsibleSection>
                          </li>
                        );
                      })}
                    </ul>
                  </CollapsibleSection>
                </li>
              );
            })}
          </ul>
        </CollapsibleSection>
      )}
      <Dialog
        open={trashTarget !== null}
        onOpenChange={(open) => {
          if (!open && !trashing) setTrashTarget(null);
        }}
      >
        <DialogContent data-slot="history-trash-dialog">
          <DialogHeader>
            <DialogTitle>
              {trash?.errors
                ? "未能删除以下会话"
                : trash?.sessions.length === 1
                  ? "删除会话？"
                  : `删除 ${trash?.sessions.length ?? 0} 条会话？`}
            </DialogTitle>
            <DialogDescription>删除会将 Agent 的本机历史移入开发机的系统回收站</DialogDescription>
          </DialogHeader>
          {trash?.errors ? (
            <ul className="max-h-48 space-y-2 overflow-y-auto text-sm" role="list">
              {trash.sessions.map((session) => (
                <li key={historyKey(session)}>
                  <span className="block truncate">{session.title}</span>
                  <span className="text-muted-foreground">
                    {trash.errors?.get(historyKey(session))}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            trash?.sessions.length === 1 && (
              <p className="truncate text-sm">{trash.sessions[0]?.title}</p>
            )
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={deleting}
              onClick={() => setTrashTarget(null)}
            >
              {trash?.errors ? "关闭" : "取消"}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleTrash()}
            >
              {deleting ? "正在删除..." : trash?.errors ? "重试" : "移入回收站"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <HistoryRestoreDialog
        session={restoreTarget}
        mode={restoreMode}
        permissionMode={restorePermissionMode}
        submitting={resumingId !== null}
        onOpenChange={(open) => {
          if (!open) setRestoreTarget(null);
        }}
        onModeChange={(nextMode) => {
          setRestoreMode(nextMode);
          // Cursor 聊天模式（ACP）没有 `--auto-review` 对应的智能自动，选项已隐藏；
          // 从终端模式切过来时若已选“智能自动”，回落到命令审批，避免提交 Proxy 会拒绝的值。
          if (
            nextMode === "json" &&
            restoreTarget &&
            historySessionProvider(restoreTarget) === "cursor" &&
            restorePermissionMode === "auto"
          ) {
            setRestorePermissionMode("default");
          }
        }}
        onPermissionModeChange={setRestorePermissionMode}
        onConfirm={() => {
          if (!restoreTarget) return;
          void handleResume(restoreTarget, restoreMode, restorePermissionMode);
        }}
      />
    </div>
  );
}

function historyProjectGroupKey(provider: SessionProvider, dir: string): string {
  return `${provider}:${normalizeHistoryProjectDir(dir)}`;
}

function normalizeHistoryProjectDir(dir: string): string {
  const trimmed = dir.trim();
  if (!trimmed || trimmed === "/") return trimmed || "/";
  return trimmed.replace(/\/+$/, "") || "/";
}

function availableRestoreModes(_provider: SessionProvider): RestoreMode[] {
  return ["json", "pty"];
}

function defaultRestoreMode(session: HistorySession): RestoreMode {
  const modes = availableRestoreModes(historySessionProvider(session));
  if (session.preferredMode && modes.includes(session.preferredMode)) return session.preferredMode;
  return modes[0] ?? "pty";
}

function defaultRestorePermissionMode(session: HistorySession): RestorePermissionMode {
  // Codex maps the product-level `auto` policy to its current on-request behavior.
  return historySessionProvider(session) === "codex" ? "auto" : "default";
}

function HistoryRestoreDialog({
  session: target,
  mode,
  permissionMode,
  submitting: busy,
  onOpenChange,
  onModeChange,
  onPermissionModeChange,
  onConfirm,
}: {
  session: HistorySession | null;
  mode: RestoreMode;
  permissionMode: RestorePermissionMode;
  submitting: boolean;
  onOpenChange: (open: boolean) => void;
  onModeChange: (mode: RestoreMode) => void;
  onPermissionModeChange: (mode: RestorePermissionMode) => void;
  onConfirm: () => void;
}) {
  const open = target !== null;
  const { target: session, busy: submitting } = useDialogSnapshot(target, busy);
  const [previousTarget, setPreviousTarget] = useState(target);
  const [confirmingBypass, setConfirmingBypass] = useState(false);
  const destructiveConfirm = permissionMode === "bypassPermissions";
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const provider = session ? historySessionProvider(session) : null;
  const modes = provider ? availableRestoreModes(provider) : [];
  const isCodex = provider === "codex";
  const isKimi = provider === "kimi";
  const isCursor = provider === "cursor";
  const isAntigravity = provider === "antigravity";
  const isGrok = provider === "grok";
  const bypassTitle = isGrok ? "自动批准工具？" : "跳过全部审批？";

  if (target !== previousTarget) {
    setPreviousTarget(target);
    if (open) setConfirmingBypass(false);
  }

  const controls = confirmingBypass ? (
    <BypassPermissionWarning provider={provider} />
  ) : (
    <div className="grid min-w-0 gap-4">
      <div className="grid min-w-0 gap-2">
        <span className="text-sm font-medium">模式</span>
        <div role="radiogroup" aria-label="恢复模式" className="grid min-w-0 grid-cols-2 gap-2">
          {modes.includes("json") && (
            <RestoreChoiceButton
              checked={mode === "json"}
              label="聊天"
              icon={<MessageSquare className="size-4" aria-hidden="true" />}
              disabled={submitting}
              onClick={() => onModeChange("json")}
            />
          )}
          {modes.includes("pty") && (
            <RestoreChoiceButton
              checked={mode === "pty"}
              label="终端"
              icon={<TerminalSquare className="size-4" aria-hidden="true" />}
              disabled={submitting}
              onClick={() => onModeChange("pty")}
            />
          )}
        </div>
      </div>
      <div className="grid min-w-0 gap-2">
        <span className="text-sm font-medium">权限模式</span>
        <div role="radiogroup" aria-label="权限模式" className="grid min-w-0 gap-2">
          {!isCodex && (
            <PermissionChoiceButton
              checked={permissionMode === "default"}
              label={
                isKimi
                  ? "手工审批"
                  : isCursor
                    ? "命令审批"
                    : isAntigravity
                      ? mode === "pty"
                        ? "CLI 默认"
                        : "按需审批"
                      : isGrok
                        ? "按需审批"
                        : "严格审批"
              }
              description={
                isKimi
                  ? "工具调用会在 Web 中请求确认。"
                  : isCursor
                    ? "Cursor CLI 在执行命令前询问。"
                    : isAntigravity
                      ? mode === "pty"
                        ? "使用开发机上 Antigravity CLI 的审批设置。"
                        : "需要权限时在网页中请求确认。"
                      : isGrok
                        ? mode === "pty"
                          ? "Grok Build 在终端中请求必要的确认。"
                          : "需要权限时在网页中请求确认。"
                        : "所有需要权限的操作都要确认。"
              }
              disabled={submitting}
              onClick={() => onPermissionModeChange("default")}
            />
          )}
          {/* Cursor 聊天模式不提供“智能自动”，原因见 CURSOR_CHAT_PERMISSION_MODE_OPTIONS */}
          {!isGrok && !(isCursor && mode === "json") && (
            <PermissionChoiceButton
              checked={permissionMode === "auto"}
              label={
                isCodex ? "按需审批" : isKimi ? "自动审批" : isCursor ? "智能自动" : "自动判定"
              }
              description={
                isCodex
                  ? "Codex 在需要时请求确认。"
                  : isKimi
                    ? "Kimi Code 使用原生 yolo 模式自动审批。"
                    : isCursor
                      ? "Cursor CLI 自动执行判定为安全的工具，其余仍会询问。"
                      : "交给 Agent CLI 的原生策略判断。"
              }
              disabled={submitting}
              onClick={() => onPermissionModeChange("auto")}
            />
          )}
          {isAntigravity && (
            <PermissionChoiceButton
              checked={permissionMode === "acceptEdits"}
              label="自动接受编辑"
              description="自动接受工作区编辑，其他操作按需询问。"
              disabled={submitting}
              onClick={() => onPermissionModeChange("acceptEdits")}
            />
          )}
          {(isKimi || isCursor || isAntigravity || isGrok) && (
            <PermissionChoiceButton
              checked={permissionMode === "plan"}
              label={isGrok ? "计划模式" : "只读规划"}
              description={
                isGrok ? "Grok Build 先制定计划，并限制代码编辑。" : "Agent 以只读方式制定计划。"
              }
              disabled={submitting}
              onClick={() => onPermissionModeChange("plan")}
            />
          )}
          <PermissionChoiceButton
            checked={permissionMode === "bypassPermissions"}
            label={isKimi ? "全自动" : isGrok ? "自动批准工具" : "跳过全部审批"}
            description={
              isKimi
                ? "危险模式，Kimi Code 将全自动执行。"
                : isGrok
                  ? "Grok Build 将自动批准工具调用。"
                  : "危险模式，会跳过工具审批和部分沙箱保护。"
            }
            destructive
            disabled={submitting}
            onClick={() => onPermissionModeChange("bypassPermissions")}
          />
        </div>
      </div>
    </div>
  );
  const actions = (
    <>
      <Button
        type="button"
        variant="ghost"
        disabled={submitting}
        onClick={() => {
          if (confirmingBypass) setConfirmingBypass(false);
          else onOpenChange(false);
        }}
      >
        {confirmingBypass ? "返回" : "取消"}
      </Button>
      <Button
        type="button"
        variant={confirmingBypass ? "destructive" : "default"}
        disabled={submitting}
        onClick={() => {
          if (destructiveConfirm && !confirmingBypass) {
            setConfirmingBypass(true);
            return;
          }
          onConfirm();
        }}
        data-slot={confirmingBypass ? "bypass-permission-confirm" : undefined}
      >
        {submitting ? "恢复中..." : confirmingBypass ? "确认" : "恢复"}
      </Button>
    </>
  );

  if (!isDesktop) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          focusSurfaceOnOpen
          className="inset-x-2 w-auto max-h-[calc(100dvh-0.75rem)] min-w-0 overflow-hidden rounded-t-xl border bg-background p-0"
          data-slot="history-restore-dialog"
        >
          <SheetHeader className="min-w-0 shrink-0 px-4 pb-2 pt-4 text-left">
            <SheetTitle>{confirmingBypass ? bypassTitle : "恢复会话"}</SheetTitle>
            <SheetDescription className="min-w-0 truncate pr-10" title={session?.title}>
              {session?.title ?? ""}
            </SheetDescription>
          </SheetHeader>
          <div className="min-h-0 overflow-y-auto px-4 pb-3" data-slot="history-restore-body">
            {controls}
          </div>
          <div
            className="shrink-0 border-t border-border/70 bg-background px-4 pb-[max(theme(spacing.4),env(safe-area-inset-bottom))] pt-3"
            data-slot="history-restore-footer"
          >
            <div className="flex flex-col-reverse gap-2 [&_button]:min-h-11 [&_button]:w-full">
              {actions}
            </div>
          </div>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        focusSurfaceOnOpen
        className="min-w-0 sm:max-w-md"
        data-slot="history-restore-dialog"
      >
        <DialogHeader className="min-w-0">
          <DialogTitle>{confirmingBypass ? bypassTitle : "恢复会话"}</DialogTitle>
          <DialogDescription className="min-w-0 truncate pr-10 sm:pr-0" title={session?.title}>
            {session?.title ?? ""}
          </DialogDescription>
        </DialogHeader>
        {controls}
        <DialogFooter>{actions}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RestoreChoiceButton({
  checked,
  label,
  icon,
  disabled,
  onClick,
}: {
  checked: boolean;
  label: string;
  icon: ReactNode;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "grid min-h-11 w-full min-w-0 max-w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 rounded-md border px-3 text-sm outline-none transition-colors md:h-10 md:min-h-0",
        "focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60",
        checked
          ? "border-primary text-foreground"
          : "border-border text-muted-foreground hover:bg-accent/60 hover:text-foreground",
      )}
    >
      {icon}
      <span className="min-w-0 text-center">{label}</span>
      <Check
        className={cn(
          "size-3.5 justify-self-end transition-opacity",
          checked ? "opacity-100" : "opacity-0",
        )}
        aria-hidden="true"
      />
    </button>
  );
}

function PermissionChoiceButton({
  checked,
  label,
  description,
  destructive,
  disabled,
  onClick,
}: {
  checked: boolean;
  label: string;
  description: string;
  destructive?: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "grid w-full min-w-0 max-w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-3 rounded-md border p-3 text-left outline-none transition-colors",
        "focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60",
        checked
          ? destructive
            ? "border-destructive/70"
            : "border-primary"
          : "border-border hover:bg-accent/60",
      )}
    >
      <span
        className={cn(
          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
          checked
            ? destructive
              ? "border-destructive"
              : "border-primary"
            : "border-muted-foreground/50",
        )}
        aria-hidden="true"
      >
        {checked && (
          <span
            className={cn("size-2 rounded-full", destructive ? "bg-destructive" : "bg-primary")}
          />
        )}
      </span>
      <span className="grid min-w-0 gap-1">
        <span
          className={cn(
            "text-sm font-medium",
            destructive ? "text-destructive" : "text-foreground",
          )}
        >
          {label}
        </span>
        <span className="min-w-0 break-words text-xs leading-5 text-muted-foreground">
          {description}
        </span>
      </span>
      {checked && (
        <Check
          className={cn(
            "mt-0.5 size-4 shrink-0",
            destructive ? "text-destructive" : "text-primary",
          )}
          aria-hidden="true"
        />
      )}
    </button>
  );
}
