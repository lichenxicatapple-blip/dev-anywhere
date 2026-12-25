import { useState } from "react";
import {
  ArrowLeft,
  Clipboard,
  ClipboardCheck,
  Command,
  Maximize2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  Pin,
  PinOff,
  Power,
  Scan,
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
import { useRemoteDesktopClient } from "./remote-desktop-binding";
import { desktopModifiers } from "@/services/remote-desktop-input";
import { cn } from "@/lib/utils";
import type { RemoteDesktopQuality, RemoteDesktopSession } from "@/stores/remote-desktop-store";

export interface DesktopShortcutAction {
  id: string;
  label: string;
  keys: string;
  chord: number[];
  group: "navigation" | "editing" | "system";
}

const { Meta, Control, Shift, Alt } = desktopModifiers;
const macShortcuts: readonly DesktopShortcutAction[] = [
  { id: "cmd-tab", label: "切换应用", keys: "⌘ Tab", chord: [Meta, 0xff09], group: "navigation" },
  { id: "cmd-space", label: "聚焦搜索", keys: "⌘ Space", chord: [Meta, 32], group: "navigation" },
  { id: "ctrl-up", label: "调度中心", keys: "⌃ ↑", chord: [Control, 0xff52], group: "navigation" },
  { id: "escape", label: "取消 / 退出弹窗", keys: "Esc", chord: [0xff1b], group: "navigation" },
  { id: "cmd-c", label: "复制", keys: "⌘ C", chord: [Meta, 99], group: "editing" },
  { id: "cmd-v", label: "粘贴", keys: "⌘ V", chord: [Meta, 118], group: "editing" },
  { id: "cmd-a", label: "全选", keys: "⌘ A", chord: [Meta, 97], group: "editing" },
  { id: "cmd-w", label: "关闭窗口", keys: "⌘ W", chord: [Meta, 119], group: "navigation" },
  {
    id: "ctrl-cmd-q",
    label: "锁定屏幕",
    keys: "⌃ ⌘ Q",
    chord: [Control, Meta, 113],
    group: "system",
  },
];
const windowsShortcuts: readonly DesktopShortcutAction[] = [
  { id: "alt-tab", label: "切换应用", keys: "Alt Tab", chord: [Alt, 0xff09], group: "navigation" },
  { id: "win-s", label: "搜索", keys: "Win S", chord: [Meta, 115], group: "navigation" },
  { id: "win-tab", label: "任务视图", keys: "Win Tab", chord: [Meta, 0xff09], group: "navigation" },
  { id: "escape", label: "取消 / 退出弹窗", keys: "Esc", chord: [0xff1b], group: "navigation" },
  { id: "ctrl-c", label: "复制", keys: "Ctrl C", chord: [Control, 99], group: "editing" },
  { id: "ctrl-v", label: "粘贴", keys: "Ctrl V", chord: [Control, 118], group: "editing" },
  { id: "ctrl-a", label: "全选", keys: "Ctrl A", chord: [Control, 97], group: "editing" },
  { id: "ctrl-w", label: "关闭标签页", keys: "Ctrl W", chord: [Control, 119], group: "navigation" },
  {
    id: "ctrl-shift-esc",
    label: "任务管理器",
    keys: "Ctrl Shift Esc",
    chord: [Control, Shift, 0xff1b],
    group: "system",
  },
  { id: "win-l", label: "锁定屏幕", keys: "Win L", chord: [Meta, 108], group: "system" },
];
export function desktopShortcuts(platform: RemoteDesktopSession["platform"]) {
  return platform === "win32" ? windowsShortcuts : macShortcuts;
}

const SHORTCUT_GROUPS: ReadonlyArray<{ id: DesktopShortcutAction["group"]; label: string }> = [
  { id: "navigation", label: "窗口与切换" },
  { id: "system", label: "系统操作" },
];

export const DESKTOP_QUALITY_OPTIONS: ReadonlyArray<{
  value: RemoteDesktopQuality;
  label: string;
  description: string;
}> = [
  { value: "auto", label: "自动", description: "随网络调节" },
  { value: "hd", label: "高清", description: "画面最清晰" },
  { value: "balanced", label: "均衡", description: "画质与流畅平衡" },
  { value: "smooth", label: "流畅", description: "更省流量" },
];

function toolbarActionClass(compact = false) {
  return cn(
    "px-2.5 text-xs font-normal text-muted-foreground hover:bg-accent hover:text-foreground dark:hover:bg-accent/50",
    compact ? "h-7 gap-1 rounded-full" : "h-8 gap-1.5 rounded-md",
  );
}

const qualityTriggerClass =
  "gap-1 border-transparent bg-transparent px-2 text-xs font-normal text-muted-foreground shadow-none hover:bg-accent hover:text-foreground dark:bg-transparent dark:hover:bg-accent/50";

export function DesktopDisplaySelector({
  session,
  compact = false,
  onRestoreKeyboard,
  onOpenChange,
  onMobileSelect,
}: {
  session: RemoteDesktopSession;
  compact?: boolean;
  onRestoreKeyboard?: (event?: Event) => void;
  onOpenChange?: (open: boolean) => void;
  onMobileSelect?: () => void;
}) {
  const client = useRemoteDesktopClient();
  if (session.displays.length < 2) return null;
  const choices = session.displays;
  const activeValue = choices.some((d) => d.id === session.activeDisplayId)
    ? session.activeDisplayId
    : choices[0]?.id;
  const disabled =
    session.locked || session.status !== "streaming" || session.controlMode !== "controlling";
  const select = (id: string) => {
    void client?.selectDisplay(id);
    onMobileSelect?.();
  };
  if (onMobileSelect)
    return (
      <fieldset className="min-w-0" disabled={disabled}>
        <legend className="mb-1.5 text-xs font-medium text-muted-foreground">显示器</legend>
        <div
          data-slot="remote-desktop-mobile-displays"
          className="flex gap-1 overflow-x-auto rounded-lg bg-muted p-1"
        >
          {choices.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={session.activeDisplayId === id}
              className="min-h-11 shrink-0 grow rounded-md px-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
              onClick={() => select(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </fieldset>
    );
  return (
    <Select
      value={activeValue}
      onValueChange={select}
      disabled={disabled}
      onOpenChange={onOpenChange}
    >
      <SelectTrigger
        size="sm"
        aria-label="切换显示器"
        data-slot="remote-desktop-display-select"
        className={cn(
          qualityTriggerClass,
          compact ? "rounded-full data-[size=sm]:h-7" : "h-8 shrink-0",
        )}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent
        position="popper"
        align={compact ? "center" : "end"}
        onCloseAutoFocus={onRestoreKeyboard}
        portalContainer={compact ? document.fullscreenElement : undefined}
      >
        {choices.map(({ id, label }) => (
          <SelectItem key={id} value={id} className="text-xs">
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function DesktopClipboardSwitch({
  session,
  mobile = false,
  compact = false,
  onRestoreKeyboard,
}: {
  session: RemoteDesktopSession;
  mobile?: boolean;
  compact?: boolean;
  onRestoreKeyboard?: (event?: Event) => void;
}) {
  const client = useRemoteDesktopClient();
  const Icon = session.clipboardSync ? ClipboardCheck : Clipboard;
  return (
    <button
      type="button"
      role="switch"
      aria-label="剪贴板同步"
      aria-checked={session.clipboardSync}
      aria-busy={session.clipboardStarting}
      data-slot="remote-desktop-clipboard-sync"
      disabled={
        session.status !== "streaming" ||
        session.locked ||
        session.controlMode !== "controlling" ||
        session.clipboardStarting
      }
      onClick={() => {
        void client?.setClipboardSync(!session.clipboardSync);
        onRestoreKeyboard?.();
      }}
      className={cn(
        "inline-flex shrink-0 items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
        mobile
          ? "min-h-12 w-full justify-between gap-2 rounded-lg border border-border bg-card px-3.5 py-2.5 text-sm font-medium hover:bg-accent"
          : toolbarActionClass(compact),
        !mobile && session.clipboardSync && "bg-accent text-foreground",
      )}
    >
      {!mobile && (
        <Icon
          className={cn("size-3.5", session.clipboardSync && "text-primary")}
          aria-hidden="true"
        />
      )}
      剪贴板同步
      {mobile && (
        <span
          aria-hidden="true"
          className={cn(
            "flex h-4 w-7 rounded-full p-0.5 transition-colors",
            session.clipboardSync ? "bg-primary" : "bg-muted-foreground/35",
          )}
        >
          <span
            className={cn(
              "size-3 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none",
              session.clipboardSync && "translate-x-3",
            )}
          />
        </span>
      )}
    </button>
  );
}

interface RemoteDesktopToolbarProps {
  proxyName: string;
  session: RemoteDesktopSession;
  fullscreen: boolean;
  onBack: () => void;
  onSendShortcut: (shortcut: DesktopShortcutAction) => void;

  onQualityChange: (quality: RemoteDesktopQuality) => void;
  onRestoreKeyboard: (event?: Event) => void;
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

  onQualityChange,
  onRestoreKeyboard,
  onScaleModeToggle,
  onToggleFullscreen,
  onDisconnect,
  onOpenMobileMore,
}: RemoteDesktopToolbarProps) {
  const isLiveStage =
    session.status === "streaming" ||
    (session.status === "reconnecting" && session.reconnectAttempt > 0) ||
    session.status === "error";
  const canControl = session.status === "streaming" && session.controlMode === "controlling";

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
        <p className="truncate text-sm font-medium leading-tight text-foreground">远程桌面</p>
        <p className="truncate text-xs leading-tight text-muted-foreground">{proxyName}</p>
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
            <RemoteDesktopShortcutsPopover
              platform={session.platform}
              onRestoreKeyboard={onRestoreKeyboard}
              disabled={!canControl}
              onSendShortcut={onSendShortcut}
            />
            <DesktopClipboardSwitch onRestoreKeyboard={onRestoreKeyboard} session={session} />

            <Tooltip delayDuration={400}>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={cn(toolbarActionClass(), "hidden xl:inline-flex")}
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

            <DesktopDisplaySelector session={session} onRestoreKeyboard={onRestoreKeyboard} />
            <Select
              value={session.quality}
              onValueChange={(value) => onQualityChange(value as RemoteDesktopQuality)}
            >
              <SelectTrigger
                size="sm"
                aria-label="画质"
                data-slot="remote-desktop-quality-select"
                className={cn(qualityTriggerClass, "h-8 shrink-0")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent
                onCloseAutoFocus={onRestoreKeyboard}
                position="popper"
                align="end"
                className="min-w-52"
              >
                {DESKTOP_QUALITY_OPTIONS.map((opt) => (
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
                  className="text-muted-foreground hover:text-foreground"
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

  onQualityChange,
  onRestoreKeyboard,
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

  onQualityChange: (quality: RemoteDesktopQuality) => void;
  onRestoreKeyboard: (event?: Event) => void;
  onScaleModeToggle: () => void;
  onExitFullscreen: () => void;
  onDisconnect: () => void;
}) {
  const canControl = session.status === "streaming" && session.controlMode === "controlling";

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
      <RemoteDesktopShortcutsPopover
        platform={session.platform}
        onRestoreKeyboard={onRestoreKeyboard}
        disabled={!canControl}
        compact
        onOpenChange={onPopoverOpenChange}
        onSendShortcut={onSendShortcut}
      />
      <DesktopClipboardSwitch onRestoreKeyboard={onRestoreKeyboard} session={session} compact />

      <Button
        type="button"
        variant="ghost"
        size="xs"
        className={toolbarActionClass(true)}
        onClick={onScaleModeToggle}
      >
        <span className="tabular-nums">{session.scaleMode === "fit" ? "适应" : "1:1"}</span>
      </Button>

      <DesktopDisplaySelector
        session={session}
        compact
        onRestoreKeyboard={onRestoreKeyboard}
        onOpenChange={onPopoverOpenChange}
      />
      <Select
        value={session.quality}
        onValueChange={(value) => onQualityChange(value as RemoteDesktopQuality)}
        onOpenChange={onPopoverOpenChange}
      >
        <SelectTrigger
          size="sm"
          aria-label="全屏画质"
          className={cn(qualityTriggerClass, "rounded-full data-[size=sm]:h-7")}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent
          onCloseAutoFocus={onRestoreKeyboard}
          portalContainer={document.fullscreenElement}
          position="popper"
          align="center"
          className="min-w-52"
        >
          {DESKTOP_QUALITY_OPTIONS.map((opt) => (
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
            className={cn(
              "size-7 rounded-full text-muted-foreground hover:text-foreground",
              pinned && "bg-accent text-foreground",
            )}
            aria-label={pinned ? "取消固定工具栏" : "固定工具栏"}
            aria-pressed={pinned}
            onClick={() => {
              onPinnedChange(!pinned);
              onRestoreKeyboard();
            }}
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
            size="sm"
            className={toolbarActionClass(true)}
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
  platform,
  disabled,
  compact = false,
  onRestoreKeyboard,
  onOpenChange,
  onSendShortcut,
}: {
  platform: RemoteDesktopSession["platform"];
  disabled: boolean;
  compact?: boolean;
  onRestoreKeyboard?: (event?: Event) => void;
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
          size="sm"
          disabled={disabled}
          className={toolbarActionClass(compact)}
          data-slot="remote-desktop-shortcuts-trigger"
        >
          <Command className="size-3.5" aria-hidden="true" />
          <span>快捷键</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        onCloseAutoFocus={onRestoreKeyboard}
        portalContainer={compact ? document.fullscreenElement : undefined}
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
                {desktopShortcuts(platform)
                  .filter((item) => item.group === group.id)
                  .map((shortcut) => (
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
