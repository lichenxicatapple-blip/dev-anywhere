// meta 行所有 pill (mode / 状态 / 相对时间) 统一 h-5 text-xs 对齐，避免 shadcn Badge rounded-full 跟裸 span 撞不齐的锯齿感
// 状态点走 --color-status-* tokens; 选中态走侧栏结构光带, 不复用状态色。
import { useRef, type ReactNode } from "react";
import { MessageSquare, MoreHorizontal, Pin, TerminalSquare } from "lucide-react";
import type { RemoteSubagent, SessionInfo } from "@dev-anywhere/shared";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { formatRelativeTime } from "@/utils/relative-time";
import { formatSessionName, formatUnlockedTerminalPathName } from "@/lib/format-session-name";
import { providerLabel } from "@/lib/session-provider";
import { useFileStore } from "@/stores/file-store";
import { copyText } from "@/lib/copy-text";
import { toast } from "@/components/toast";

interface SessionRowProps {
  session: SessionInfo | RemoteSubagent;
  branch?: "middle" | "last";
  expander?: ReactNode;
  selected: boolean;
  // 由父层每 60s 推进的参考 now，驱动相对时间自刷新；省略时 formatRelativeTime 回退到 Date.now()
  now?: number;
  onClick: () => void;
  onRename?: () => void;
  onTerminate?: () => void;
  organize?: { pinned: boolean; groupId?: string; groupPinned?: boolean; menu: ReactNode };
}

// state → { dot bg-class, text color-class, 中文文案 }
// idle 走 success token（绿, 与"正常空闲"语义一致），terminated 用静音灰
const STATE_STYLE: Record<SessionInfo["state"], { dot: string; text: string; label: string }> = {
  idle: {
    dot: "bg-[var(--color-status-success)]",
    text: "text-[var(--color-status-success)]",
    label: "空闲",
  },
  working: {
    dot: "bg-[var(--color-status-working)] animate-pulse",
    text: "text-[var(--color-status-working)]",
    label: "工作中",
  },
  compacting: {
    dot: "bg-[var(--color-status-compacting)] animate-pulse",
    text: "text-[var(--color-status-compacting)]",
    label: "压缩中",
  },
  waiting_approval: {
    dot: "bg-[var(--color-status-warning)]",
    text: "text-[var(--color-status-warning)]",
    label: "等待审批",
  },
  error: {
    dot: "bg-[var(--color-status-error)]",
    text: "text-[var(--color-status-error)]",
    label: "出错",
  },
  terminated: {
    dot: "bg-muted-foreground",
    text: "text-muted-foreground",
    label: "已终止",
  },
};

export function SessionStateDot({ state }: { state: SessionInfo["state"] }) {
  const style = STATE_STYLE[state];
  return (
    <span
      className={cn("inline-block size-2 rounded-full shrink-0", style.dot)}
      aria-label={`会话状态：${style.label}`}
      role="status"
    />
  );
}

function SessionModeIcon({ mode }: { mode: SessionInfo["mode"] }) {
  if (mode !== "pty" && mode !== "json") return null;

  const label = mode === "json" ? "聊天视图" : "终端视图";
  const Icon = mode === "json" ? MessageSquare : TerminalSquare;

  return (
    <span
      className="inline-flex h-5 w-3.5 shrink-0 items-center justify-center text-muted-foreground"
      role="img"
      aria-label={label}
      title={label}
      data-slot="session-mode-icon"
      data-mode={mode}
    >
      <Icon className="size-3.5" aria-hidden="true" />
    </span>
  );
}

export function SessionRow({
  session,
  selected,
  now,
  onClick,
  onRename,
  onTerminate,
  organize,
  branch,
  expander,
}: SessionRowProps) {
  const homePath = useFileStore((s) => s.homePath);
  const remote = "relationId" in session;
  const child = remote || (session.mode === "json" && !!session.parentSessionId);
  const terminal = !remote && session.kind === "terminal";
  const rawName = remote ? session.name : session.cwd;
  const formattedName = formatSessionName(session.name, remote ? undefined : homePath);
  const terminalPathName = remote ? null : formatUnlockedTerminalPathName(session, homePath);
  const displayName =
    (remote || session.nameLocked) && session.name
      ? session.name
      : terminalPathName
        ? terminalPathName
        : formattedName === "New Session"
          ? session.sessionId.slice(0, 8)
          : formattedName;
  const lastActiveLabel = remote ? null : formatRelativeTime(session.lastActive, now);
  const isLocalTerminalPty =
    !remote && session.mode === "pty" && session.ptyOwner === "local-terminal";
  const terminateLabel = terminal ? "终止终端" : isLocalTerminalPty ? "断开远程连接" : "终止会话";
  const hasMenu = Boolean(onRename || onTerminate || organize);
  const menuOpenedByPointerRef = useRef(false);
  return (
    <li
      className={cn(
        "relative flex items-center px-4 py-2 w-full min-w-0 transition-colors",
        "min-h-[44px]",
        "hover:bg-accent",
        organize?.groupId && "pl-3.5 pr-[7px]",
        branch && "pl-10",
        selected && "dev-sidebar-active-row",
      )}
      data-slot="session-row"
      data-subagent={child ? "child" : undefined}
      data-layout-row={
        organize
          ? organize.pinned
            ? "pinned"
            : organize.groupId
              ? "member"
              : "session"
          : undefined
      }
      data-layout-group={organize?.groupId}
      data-layout-pinned={organize?.groupPinned ? "true" : undefined}
      data-session-id={session.sessionId}
      data-selected={selected}
    >
      {branch && (
        <span
          aria-hidden="true"
          data-slot="subagent-branch"
          data-subagent={branch}
          className="absolute inset-y-0 left-5 w-4 text-border"
        >
          <span
            className={cn(
              "absolute inset-x-0 top-0 h-[calc(50%-12px)] border-b border-l border-current",
              branch === "last" && "rounded-bl-md",
            )}
          />
          {branch === "middle" && (
            <span className="absolute bottom-0 left-0 h-[calc(50%+12px)] border-l border-current" />
          )}
        </span>
      )}
      {selected && (
        <span
          className="dev-sidebar-active-indicator absolute left-0 top-0 bottom-0 w-[2px]"
          aria-hidden="true"
        />
      )}
      <button
        type="button"
        data-slot="session-row-select"
        onClick={onClick}
        disabled={remote && (!session.proxyOnline || session.closing)}
        className="flex disabled:opacity-60 min-h-11 flex-col justify-center gap-1 flex-1 min-w-0 overflow-hidden text-left outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm md:min-h-0"
        aria-pressed={selected}
      >
        <span className="flex w-full items-center gap-1.5 min-w-0">
          {!terminal && <SessionStateDot state={session.state} />}
          <span
            className="text-sm font-normal truncate flex-1 min-w-0"
            data-layout-label=""
            title={rawName}
          >
            {displayName}
          </span>
          {organize?.pinned && (
            <Pin className="size-3 shrink-0 text-muted-foreground" aria-label="已置顶" />
          )}
          {remote && (
            <span
              data-slot="subagent-proxy"
              className="max-w-[45%] truncate rounded-full bg-foreground/[0.06] px-1.5 text-[11px] leading-5 text-muted-foreground"
            >
              {session.proxyName}
            </span>
          )}
          {lastActiveLabel && !expander && (
            <span className="shrink-0 text-[11px] leading-4 text-muted-foreground/80 tabular-nums">
              {lastActiveLabel}
            </span>
          )}
        </span>
        <span
          className={cn(
            "flex w-full min-w-0 items-center gap-1 overflow-hidden text-xs leading-5 h-5",
            hasMenu && !expander && "pr-7",
          )}
        >
          <SessionModeIcon mode={remote ? "json" : session.mode} />
          {!terminal ? (
            <>
              <span className="min-w-0 truncate font-mono text-muted-foreground">
                {providerLabel(session.provider)}
              </span>
              {!child && (
                <span className="text-muted-foreground/60 shrink-0" aria-hidden="true">
                  ·
                </span>
              )}
              {remote && (session.closing || !session.proxyOnline) ? (
                <span className="text-muted-foreground">
                  {session.closing ? "正在终止" : "离线"}
                </span>
              ) : (
                <span className={cn("shrink-0", STATE_STYLE[session.state].text)}>
                  {STATE_STYLE[session.state].label}
                </span>
              )}
            </>
          ) : (
            <span className="min-w-0 truncate text-muted-foreground">终端</span>
          )}
        </span>
      </button>
      {expander}
      {hasMenu && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn(
                "group/menu absolute right-0 bottom-0 size-11 shrink-0 items-end justify-end pb-1.5 pr-2.5 text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:border-transparent focus-visible:ring-0 dark:hover:bg-transparent md:right-2.5 md:bottom-1.5 md:h-6 md:w-7 md:items-center md:justify-center md:p-0",
                organize?.groupId && "pr-px md:right-px",
              )}
              aria-label="会话操作"
              data-slot="session-row-menu-trigger"
              onPointerDown={() => {
                menuOpenedByPointerRef.current = true;
              }}
              onKeyDown={() => {
                menuOpenedByPointerRef.current = false;
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <span className="inline-flex h-6 w-7 items-center justify-center rounded-md transition-colors group-focus-visible/menu:ring-2 group-focus-visible/menu:ring-ring/75 md:group-hover/menu:bg-accent md:dark:group-hover/menu:bg-accent/50">
                <MoreHorizontal className="size-4" aria-hidden="true" />
              </span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            data-slot="session-row-menu"
            onCloseAutoFocus={(e) => {
              if (
                menuOpenedByPointerRef.current ||
                document.activeElement?.matches('[data-slot="session-group-name"]')
              ) {
                menuOpenedByPointerRef.current = false;
                e.preventDefault();
              }
            }}
          >
            {!remote && session.kind === "agent" && (
              <DropdownMenuItem
                data-slot="session-row-copy-id-item"
                onSelect={(event) => {
                  event.stopPropagation();
                  void copyText(session.sessionId, { allowUserGestureFallback: true }).then(
                    (result) => {
                      if (result === "failed") toast.error("复制会话 ID 失败");
                      else toast.success("已复制会话 ID");
                    },
                  );
                }}
              >
                复制会话 ID
              </DropdownMenuItem>
            )}
            {organize?.menu}
            {onRename && (
              <DropdownMenuItem
                data-slot="session-row-rename-item"
                onSelect={(event) => {
                  event.stopPropagation();
                  onRename();
                }}
              >
                重命名
              </DropdownMenuItem>
            )}
            {onTerminate && (
              <DropdownMenuItem
                variant="destructive"
                disabled={remote && session.closing}
                data-slot="session-row-terminate-item"
                onSelect={(event) => {
                  event.stopPropagation();
                  onTerminate();
                }}
              >
                {terminateLabel}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}
