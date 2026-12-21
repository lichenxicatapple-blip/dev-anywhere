import { useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ClipboardPaste,
  Command,
  Maximize2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  Pin,
  PinOff,
  Power,
  Scan,
  Send,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { SidebarToggle } from "@/components/shell/sidebar-toggle";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { RemoteDesktopQuality, RemoteDesktopSession } from "@/stores/remote-desktop-store";

export interface DesktopShortcutAction {
  id: string;
  label: string;
  keys: string;
  group: "navigation" | "editing" | "system";
}

export const DESKTOP_SHORTCUTS: readonly DesktopShortcutAction[] = [
  { id: "cmd-tab", label: "切换应用", keys: "⌘ Tab", group: "navigation" },
  { id: "cmd-space", label: "聚焦搜索", keys: "⌘ Space", group: "navigation" },
  { id: "ctrl-up", label: "调度中心", keys: "⌃ ↑", group: "navigation" },
  { id: "escape", label: "取消 / 退出弹窗", keys: "Esc", group: "navigation" },
  { id: "cmd-c", label: "复制", keys: "⌘ C", group: "editing" },
  { id: "cmd-v", label: "粘贴", keys: "⌘ V", group: "editing" },
  { id: "cmd-a", label: "全选", keys: "⌘ A", group: "editing" },
  { id: "cmd-w", label: "关闭窗口", keys: "⌘ W", group: "editing" },
  { id: "ctrl-cmd-q", label: "锁定屏幕", keys: "⌃ ⌘ Q", group: "system" },
  { id: "cmd-opt-esc", label: "强制退出应用", keys: "⌘ ⌥ Esc", group: "system" },
];

const SHORTCUT_GROUPS: ReadonlyArray<{ id: DesktopShortcutAction["group"]; label: string }> = [
  { id: "navigation", label: "窗口与切换" },
  { id: "editing", label: "常用编辑" },
  { id: "system", label: "系统操作" },
];

export const QUALITY_OPTIONS: ReadonlyArray<{
  value: RemoteDesktopQuality;
  label: string;
  description: string;
}> = [
  { value: "auto", label: "自动", description: "按网络动态调节" },
  { value: "hd", label: "高清", description: "1080p · 60 fps" },
  { value: "smooth", label: "流畅", description: "720p · 45 fps" },
];

interface RemoteDesktopToolbarProps {
  proxyName: string;
  session: RemoteDesktopSession;
  fullscreen: boolean;
  onBack: () => void;
  onSendShortcut: (shortcut: DesktopShortcutAction) => void;
  onSendText: (text: string) => void;
  onQualityChange: (quality: RemoteDesktopQuality) => void;
  onScaleModeToggle: () => void;
  onToggleFullscreen: () => void;
  onDisconnect: () => void;
  onOpenMobileMore?: () => void;
}

export function RemoteDesktopHeader({
  proxyName,
  session,
  fullscreen,
  onBack,
  onSendShortcut,
  onSendText,
  onQualityChange,
  onScaleModeToggle,
  onToggleFullscreen,
  onDisconnect,
  onOpenMobileMore,
}: RemoteDesktopToolbarProps) {
  const isLiveStage =
    session.status === "streaming" ||
    session.status === "reconnecting" ||
    session.status === "error";
  const canControl = session.status === "streaming" && session.controlMode === "controlling";

  const statusDotClass =
    session.status === "streaming"
      ? session.transport === "p2p"
        ? "bg-[var(--color-status-success)]"
        : "bg-[var(--color-status-working)]"
      : session.status === "reconnecting"
        ? "bg-[var(--color-status-warning)] animate-pulse"
        : session.status === "error"
          ? "bg-[var(--color-status-error)]"
          : "bg-muted-foreground/60";

  const transportText =
    session.status === "streaming"
      ? session.transport === "p2p"
        ? "局域网直连"
        : "Relay 中继"
      : session.status === "reconnecting"
        ? "正在重连"
        : session.status === "error"
          ? "连接已中断"
          : null;

  return (
    <header
      className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border bg-background px-3 md:min-h-12 md:px-4"
      data-slot="remote-desktop-header"
    >
      <SidebarToggle placement="header" />
      <Button variant="ghost" size="icon" className="md:hidden" aria-label="返回" onClick={onBack}>
        <ArrowLeft aria-hidden="true" />
      </Button>

      <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <p className="truncate text-sm font-medium leading-tight text-foreground">远程桌面</p>
          {transportText ? (
            <Tooltip delayDuration={300}>
              <TooltipTrigger asChild>
                <span
                  className="hidden shrink-0 items-center gap-1.5 rounded-full border border-border/80 bg-muted/60 px-2 py-0.5 text-[11px] leading-4 text-muted-foreground sm:inline-flex"
                  data-slot="remote-desktop-transport-pill"
                >
                  <span
                    className={cn("size-1.5 rounded-full", statusDotClass)}
                    aria-hidden="true"
                  />
                  <span className="text-foreground/85">{transportText}</span>
                  {session.status === "streaming" ? (
                    <span className="tabular-nums text-muted-foreground">{session.rttMs} ms</span>
                  ) : null}
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs">
                <span className="tabular-nums">
                  H.264 硬编 · {session.resolution.width}×{session.resolution.height} ·{" "}
                  {session.fps} fps · {(session.bitrateKbps / 1000).toFixed(1)} Mbps
                </span>
              </TooltipContent>
            </Tooltip>
          ) : null}
        </div>
        <p className="flex items-center gap-1.5 truncate text-xs leading-tight text-muted-foreground">
          <span className="truncate">{proxyName}</span>
          {session.status === "streaming" ? (
            <>
              <span className="inline-flex shrink-0 items-center gap-1 tabular-nums sm:hidden">
                <span className={cn("size-1.5 rounded-full", statusDotClass)} aria-hidden="true" />
                <span>{session.transport === "p2p" ? "直连" : "中继"}</span>
                <span>{session.rttMs} ms</span>
              </span>
              <span className="hidden shrink-0 tabular-nums lg:inline">
                · {session.resolution.height}p · {session.fps} fps
                {session.controlMode === "view_only" ? " · 仅查看" : ""}
              </span>
            </>
          ) : null}
        </p>
      </div>

      {isLiveStage ? (
        <>
          {/* Mobile compact overflow trigger -> Bottom Sheet for Quality, Guide & Disconnect */}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-10 shrink-0 md:hidden"
            aria-label="更多"
            onClick={onOpenMobileMore}
            data-slot="remote-desktop-mobile-more-trigger"
          >
            <MoreHorizontal className="size-5" aria-hidden="true" />
          </Button>

          {/* Desktop toolbar actions */}
          <div className="hidden shrink-0 items-center gap-1 md:flex">
            <RemoteDesktopShortcutsPopover disabled={!canControl} onSendShortcut={onSendShortcut} />
            <RemoteDesktopTextPopover disabled={!canControl} onSendText={onSendText} />

            <Tooltip delayDuration={400}>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="hidden h-8 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground xl:inline-flex"
                  onClick={onScaleModeToggle}
                  data-slot="remote-desktop-scale-toggle"
                >
                  <Scan className="size-3.5" aria-hidden="true" />
                  <span className="tabular-nums">
                    {session.scaleMode === "fit" ? "适应窗口" : "1:1 原始"}
                  </span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {session.scaleMode === "fit" ? "切换为 1:1 原始像素" : "切换为适应窗口"}
              </TooltipContent>
            </Tooltip>

            <Select
              value={session.quality}
              onValueChange={(value) => onQualityChange(value as RemoteDesktopQuality)}
            >
              <SelectTrigger
                size="sm"
                aria-label="画质"
                data-slot="remote-desktop-quality-select"
                className="h-8 shrink-0 gap-1 px-2 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="end" className="min-w-52">
                {QUALITY_OPTIONS.map((opt) => (
                  <SelectItem
                    key={opt.value}
                    value={opt.value}
                    description={opt.description}
                    className="text-xs"
                  >
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />

            <Tooltip delayDuration={400}>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={fullscreen ? "退出全屏" : "全屏显示"}
                  onClick={onToggleFullscreen}
                  data-slot="remote-desktop-fullscreen-trigger"
                >
                  {fullscreen ? (
                    <Minimize2 className="size-4" aria-hidden="true" />
                  ) : (
                    <Maximize2 className="size-4" aria-hidden="true" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{fullscreen ? "退出全屏" : "沉浸全屏"}</TooltipContent>
            </Tooltip>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onDisconnect}
              data-slot="remote-desktop-disconnect"
              className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            >
              <Power className="size-3.5" aria-hidden="true" />
              <span>断开</span>
            </Button>
          </div>
        </>
      ) : null}
    </header>
  );
}

export function RemoteDesktopFullscreenBar({
  session,
  visible,
  pinned,
  onPinnedChange,
  onPopoverOpenChange,
  onSendShortcut,
  onSendText,
  onQualityChange,
  onScaleModeToggle,
  onExitFullscreen,
  onDisconnect,
}: {
  session: RemoteDesktopSession;
  visible: boolean;
  pinned: boolean;
  onPinnedChange: (pinned: boolean) => void;
  onPopoverOpenChange: (open: boolean) => void;
  onSendShortcut: (shortcut: DesktopShortcutAction) => void;
  onSendText: (text: string) => void;
  onQualityChange: (quality: RemoteDesktopQuality) => void;
  onScaleModeToggle: () => void;
  onExitFullscreen: () => void;
  onDisconnect: () => void;
}) {
  const canControl = session.status === "streaming" && session.controlMode === "controlling";
  const dotColor =
    session.status === "streaming"
      ? session.transport === "p2p"
        ? "bg-[var(--color-status-success)]"
        : "bg-[var(--color-status-working)]"
      : "bg-[var(--color-status-warning)] animate-pulse";

  return (
    <div
      className={cn(
        "flex items-center gap-1 rounded-full border border-border/75 bg-card/88 px-2.5 py-1.5 text-foreground shadow-xl ring-1 ring-black/10 backdrop-blur-xl transition-all duration-200 ease-[var(--ease-out)] motion-reduce:transition-none",
        visible
          ? "pointer-events-auto translate-y-1.5 opacity-100"
          : "pointer-events-none -translate-y-full opacity-0",
      )}
      data-slot="remote-desktop-fullscreen-bar"
      data-visible={visible ? "true" : "false"}
      role="toolbar"
      aria-label="全屏远程桌面工具栏"
    >
      <span className="inline-flex items-center gap-1.5 px-2 text-xs">
        <span className={cn("size-2 rounded-full", dotColor)} aria-hidden="true" />
        <span className="font-medium">{session.transport === "p2p" ? "直连" : "中继"}</span>
        <span className="tabular-nums text-muted-foreground">{session.rttMs} ms</span>
      </span>

      <span className="mx-0.5 h-4 w-px bg-border/80" aria-hidden="true" />

      <RemoteDesktopShortcutsPopover
        disabled={!canControl}
        compact
        onOpenChange={onPopoverOpenChange}
        onSendShortcut={onSendShortcut}
      />
      <RemoteDesktopTextPopover
        disabled={!canControl}
        compact
        onOpenChange={onPopoverOpenChange}
        onSendText={onSendText}
      />

      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
        onClick={onScaleModeToggle}
      >
        <span className="tabular-nums">{session.scaleMode === "fit" ? "适应" : "1:1"}</span>
      </Button>

      <Select
        value={session.quality}
        onValueChange={(value) => onQualityChange(value as RemoteDesktopQuality)}
        onOpenChange={onPopoverOpenChange}
      >
        <SelectTrigger
          size="sm"
          aria-label="全屏画质"
          className="h-7 gap-1 border-transparent bg-transparent px-2 text-xs shadow-none hover:bg-accent"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" align="center" className="min-w-52">
          {QUALITY_OPTIONS.map((opt) => (
            <SelectItem
              key={opt.value}
              value={opt.value}
              description={opt.description}
              className="text-xs"
            >
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <span className="mx-0.5 h-4 w-px bg-border/80" aria-hidden="true" />

      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className={cn("size-7 rounded-full", pinned && "bg-accent text-foreground")}
            aria-label={pinned ? "取消固定工具栏" : "固定工具栏"}
            aria-pressed={pinned}
            onClick={() => onPinnedChange(!pinned)}
            data-slot="remote-desktop-fullscreen-pin"
          >
            {pinned ? (
              <PinOff className="size-3.5" aria-hidden="true" />
            ) : (
              <Pin className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{pinned ? "取消固定" : "固定工具栏"}</TooltipContent>
      </Tooltip>

      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-7 gap-1 rounded-full px-2.5 text-xs"
            onClick={onExitFullscreen}
            data-slot="remote-desktop-exit-fullscreen"
          >
            <Minimize2 className="size-3.5" aria-hidden="true" />
            <span>退出全屏</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">退出全屏</TooltipContent>
      </Tooltip>

      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="size-7 rounded-full text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
            aria-label="断开连接"
            onClick={onDisconnect}
          >
            <Power className="size-3.5" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">断开连接</TooltipContent>
      </Tooltip>
    </div>
  );
}

function RemoteDesktopShortcutsPopover({
  disabled,
  compact = false,
  onOpenChange,
  onSendShortcut,
}: {
  disabled: boolean;
  compact?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSendShortcut: (shortcut: DesktopShortcutAction) => void;
}) {
  const [open, setOpen] = useState(false);

  function handleOpenChange(next: boolean) {
    setOpen(next);
    onOpenChange?.(next);
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={compact ? "xs" : "sm"}
          disabled={disabled}
          className={cn(
            compact
              ? "h-7 gap-1 rounded-full px-2.5 text-xs"
              : "h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground",
          )}
          data-slot="remote-desktop-shortcuts-trigger"
        >
          <Command className="size-3.5" aria-hidden="true" />
          <span>快捷键</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-72 p-2"
        data-slot="remote-desktop-shortcuts-popover"
      >
        <div className="space-y-2">
          {SHORTCUT_GROUPS.map((group, groupIndex) => (
            <div key={group.id}>
              {groupIndex > 0 ? <div className="my-1.5 h-px bg-border/80" /> : null}
              <p className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                {group.label}
              </p>
              <div className="grid gap-0.5">
                {DESKTOP_SHORTCUTS.filter((item) => item.group === group.id).map((shortcut) => (
                  <button
                    key={shortcut.id}
                    type="button"
                    data-slot={`remote-desktop-shortcut-${shortcut.id}`}
                    onClick={() => {
                      onSendShortcut(shortcut);
                      handleOpenChange(false);
                    }}
                    className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                  >
                    <span>{shortcut.label}</span>
                    <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {shortcut.keys}
                    </kbd>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function RemoteDesktopTextPopover({
  disabled,
  compact = false,
  onOpenChange,
  onSendText,
}: {
  disabled: boolean;
  compact?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSendText: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  function handleOpenChange(next: boolean) {
    setOpen(next);
    onOpenChange?.(next);
    if (next) {
      window.setTimeout(() => textareaRef.current?.focus(), 20);
    }
  }

  function submitText(event?: FormEvent) {
    event?.preventDefault();
    const value = text;
    if (!value) return;
    onSendText(value);
    setText("");
    handleOpenChange(false);
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={compact ? "xs" : "sm"}
          disabled={disabled}
          className={cn(
            compact
              ? "h-7 gap-1 rounded-full px-2.5 text-xs"
              : "h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground",
          )}
          data-slot="remote-desktop-text-trigger"
        >
          <ClipboardPaste className="size-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">发送文本</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-80 p-3"
        data-slot="remote-desktop-text-popover"
      >
        <form onSubmit={submitText} className="space-y-2.5">
          <div className="space-y-0.5">
            <p className="text-xs font-medium text-foreground">发送文本到远程焦点</p>
            <p className="text-[11px] text-muted-foreground">支持中文、长命令或剪贴板内容</p>
          </div>
          <Textarea
            ref={textareaRef}
            rows={3}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                submitText();
              }
            }}
            placeholder="输入或粘贴文本..."
            className="min-h-[76px] resize-none text-xs"
            data-slot="remote-desktop-text-input"
          />
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-muted-foreground">⌘ / Ctrl + Enter 发送</span>
            <Button
              type="submit"
              size="xs"
              disabled={!text.trim()}
              data-slot="remote-desktop-text-submit"
            >
              <Send className="size-3" aria-hidden="true" />
              发送
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
