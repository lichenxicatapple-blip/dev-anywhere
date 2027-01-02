// 左侧槽位在桌面侧栏收起时提供展开入口，移动端只显示返回按钮。
import {
  ArrowLeft,
  Columns3,
  Cpu,
  GitBranch,
  Shrink,
  Headphones,
  ImageIcon,
  Keyboard,
  Lightbulb,
  Maximize,
  Minus,
  MoreVertical,
  Pencil,
  Plus,
  RotateCcw,
  Rows3,
  Search,
  Type,
  Upload,
  Zap,
} from "lucide-react";
import { useRef, useState, type ChangeEvent, type ReactNode } from "react";
import {
  PTY_INITIAL_MAX_COLS,
  PTY_INITIAL_MAX_ROWS,
  type SessionControlsState,
} from "@dev-anywhere/shared";
import { useNavigate } from "react-router";
import { SidebarToggle } from "@/components/shell/sidebar-toggle";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuPortal,
} from "@/components/ui/dropdown-menu";
import { supportsVoiceAutoStart, useVoicePilotControls } from "@/voice/voice-pilot-context";
import { sessionPreferenceKey, useSessionStore } from "@/stores/session-store";
import {
  getEffectiveChatContentFontSize,
  MAX_CHAT_FONT_SIZE,
  MIN_CHAT_FONT_SIZE,
  MOBILE_CHAT_CONTENT_FONT_SIZE_MIN,
} from "@/lib/chat-font-size";
import { useAppStore } from "@/stores/app-store";
import { sendRemoteInputRaw } from "@/lib/ansi-keys";
import { getPtyShortcutPreset } from "@/lib/pty-shortcuts";
import { PTY_MIN_COLS, PTY_MIN_ROWS, type PtyResizeAction } from "@/lib/pty-fit-geometry";
import { formatUnlockedTerminalPathName } from "@/lib/format-session-name";
import { useFileStore } from "@/stores/file-store";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useScreenWakeLockScope } from "@/hooks/use-screen-wake-lock";
import { toast } from "@/components/toast";
import { uploadFilesAndShowToast } from "@/lib/file-upload-payload";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { useSessionControlsStore } from "@/stores/session-controls-store";
import { useChatStore } from "@/stores/chat-store";
import { useSourceControlStore } from "@/stores/source-control-store";
import { effortLabel } from "@/lib/session-model";
import { showCompactStartToast } from "@/lib/compact-toast";
import { SubagentLink } from "./subagent-link";
import { SessionModelPicker } from "./session-model-picker";
import { SessionRenameDialog } from "@/components/session/session-rename-dialog";
import { TerminalDimensionInput } from "./terminal-dimension-input";
import { cn } from "@/lib/utils";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import { getUploadPickerPolicy } from "@/lib/upload-picker-policy";

interface ChatHeaderProps {
  sessionId: string;
  mode?: "json" | "pty";
  onFind: () => void;
  sessionEnded?: boolean;
  onResizeTerminal?: (action: PtyResizeAction) => void;
}

function modelSummary(controls: SessionControlsState): string {
  const model = controls.models.find((entry) => entry.id === controls.currentModelId);
  const effort = model?.reasoningEfforts?.find(
    (entry) => entry.value === controls.currentReasoningEffort,
  );
  const label = model?.label ?? controls.currentModelId ?? "默认";
  const detail = controls.currentReasoningEffort
    ? effortLabel(controls.currentReasoningEffort, effort?.label)
    : controls.resolvedModelLabel;
  return detail && detail !== label ? [label, detail].join(" · ") : label;
}

function splitPtyTitle(title: string): { indicator?: string; label: string } {
  const [indicator, space, ...rest] = Array.from(title);
  if (indicator && space === " " && rest.length > 0) {
    return { indicator, label: rest.join("") };
  }
  return { label: title };
}

function ChatSessionTitle({ title, isPtyTitle }: { title: string; isPtyTitle: boolean }) {
  if (!isPtyTitle) {
    return <>{title}</>;
  }

  const { indicator, label } = splitPtyTitle(title);
  return (
    <span className="inline-flex items-center justify-center max-w-full min-w-0 font-mono font-normal">
      {indicator && (
        <span className="inline-block w-[1.25ch] shrink-0 text-center" aria-hidden="true">
          {indicator}
        </span>
      )}
      <span className="truncate">{indicator ? ` ${label}` : label}</span>
    </span>
  );
}

const menuItemClass = "min-h-9 gap-2.5";
const menuLabelClass = "px-2 pb-1 pt-2 text-xs font-semibold text-muted-foreground";
const terminalSizeControls = [
  {
    axis: "cols",
    label: "列数",
    unit: "列",
    Icon: Columns3,
    min: PTY_MIN_COLS,
    max: PTY_INITIAL_MAX_COLS,
  },
  {
    axis: "rows",
    label: "行数",
    unit: "行",
    Icon: Rows3,
    min: PTY_MIN_ROWS,
    max: PTY_INITIAL_MAX_ROWS,
  },
] as const;

function ChatMenuIcon({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-slot="chat-menu-icon"
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4",
        className,
      )}
    >
      {children}
    </span>
  );
}

function ShortcutKeyIcon({ label }: { label: string }) {
  return (
    <ChatMenuIcon className="relative">
      <Keyboard className="size-4" aria-hidden="true" />
      <span className="absolute -right-1.5 -top-1 flex h-3 min-w-4 items-center justify-center rounded-[3px] border border-border bg-popover px-0.5 font-mono text-[7px] leading-none text-muted-foreground shadow-sm">
        {label}
      </span>
    </ChatMenuIcon>
  );
}

export function ChatHeader({
  sessionId,
  mode,
  onFind,
  onResizeTerminal,
  sessionEnded,
}: ChatHeaderProps) {
  const homePath = useFileStore((s) => s.homePath);
  const uploadPickerPolicy = getUploadPickerPolicy();
  const navigate = useNavigate();
  const session = useSessionStore((s) => s.sessions.find((x) => x.sessionId === sessionId));
  // PTY 模式 Claude CLI 运行时会通过 OSC 0 改终端标题 (Working/带工具名等),
  // proxy 转发为 terminal_title, dispatcher 写到 ptyTitles, 这里优先展示
  const ptyTitle = useSessionStore((s) => s.ptyTitles[sessionId]);
  const ptyGeometry = useSessionStore((s) => s.ptyGeometryBySessionId[sessionId]);
  const ptyFontSize = useAppStore((s) => s.ptyFontSize);
  const chatContentFontSize = useAppStore((s) => s.chatContentFontSize);
  const selectedProxyId = useAppStore((s) => s.selectedProxyId);
  const connected = useAppStore((s) => s.connected);
  const proxyOnline = useAppStore((s) => s.proxyOnline);
  const sourceAvailable = useSourceControlStore(
    (s) =>
      s.bySessionId[sessionId]?.defaultAvailable ?? s.bySessionId[sessionId]?.status?.available,
  );
  const changes = useSourceControlStore((s) => {
    const entry = s.bySessionId[sessionId];
    if (entry?.defaultChangedCount !== undefined) return entry.defaultChangedCount;
    return entry?.status?.available ? entry.status.totalChangedCount : 0;
  });
  const sourceOpen = useSourceControlStore((s) => s.bySessionId[sessionId]?.open ?? false);
  const setSourceOpen = useSourceControlStore((s) => s.setOpen);
  const showSource = !sessionEnded && relayClientRef?.e2eeActive && sourceAvailable !== false;
  const adjustPtyFontSize = useAppStore((s) => s.adjustPtyFontSize);
  const adjustChatContentFontSize = useAppStore((s) => s.adjustChatContentFontSize);
  const setChatContentFontSize = useAppStore((s) => s.setChatContentFontSize);
  const resetPtyFontSize = useAppStore((s) => s.resetPtyFontSize);
  const resetChatContentFontSize = useAppStore((s) => s.resetChatContentFontSize);
  const forceHardwareInput = useAppStore((s) => s.inputModePreference === "hardware");
  const renameSession = useSessionStore((s) => s.renameSession);
  const voice = useVoicePilotControls();
  const sessionKey = sessionPreferenceKey(selectedProxyId, sessionId);
  const voiceAutoStart = useSessionStore(
    (s) => !!sessionKey && !!s.voiceAutoStartBySessionKey[sessionKey],
  );
  const ptyAutoYesSupported = session?.provider !== "codex";
  const ptyAutoYesEnabled = useSessionStore((s) =>
    ptyAutoYesSupported && sessionKey ? Boolean(s.ptyAutoYesBySessionKey[sessionKey]) : false,
  );
  const setPtyAutoYes = useSessionStore((s) => s.setPtyAutoYes);
  const nativeTouchEditingSurface = useMediaQuery("(pointer: coarse), (hover: none)");
  const touchEditingSurface = nativeTouchEditingSurface && !forceHardwareInput;
  const isPty = mode === "pty" || session?.mode === "pty";
  const shortcutPreset = getPtyShortcutPreset(session ?? {});
  const [mobileKeysAtMenuOpen, setMobileKeysAtMenuOpen] = useState(false);
  const shortcuts = mobileKeysAtMenuOpen
    ? (shortcutPreset.menuWithMobileControls ?? shortcutPreset.menu)
    : shortcutPreset.menu;
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuContentRef = useRef<HTMLDivElement>(null);
  const menuPtyFocusRef = useRef<HTMLTextAreaElement | null>(null);
  const menuClosedByEscapeRef = useRef(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const isTerminalSession = session?.kind === "terminal";
  const screenWakeLock = useScreenWakeLockScope(sessionId);
  const voicePilotControlsWakeLock = useVoicePilotStore((s) => s.activeSessionId !== null);
  const hasLockedName = Boolean(session?.nameLocked && session?.name);
  const terminalPathTitle = formatUnlockedTerminalPathName(session, homePath);
  const title =
    (hasLockedName && session?.name) ||
    terminalPathTitle ||
    (isPty && ptyTitle) ||
    session?.name ||
    sessionId.slice(0, 8);
  const isLivePtyTitle = Boolean(isPty && !isTerminalSession && ptyTitle && !hasLockedName);
  const fontSize = isPty
    ? ptyFontSize
    : getEffectiveChatContentFontSize(chatContentFontSize, touchEditingSurface);
  const minFontSize =
    !isPty && touchEditingSurface ? MOBILE_CHAT_CONTENT_FONT_SIZE_MIN : MIN_CHAT_FONT_SIZE;
  const resetFontSize = isPty ? resetPtyFontSize : resetChatContentFontSize;
  const screenWakeLockChecked = screenWakeLock.active || voicePilotControlsWakeLock;
  const screenWakeLockDisabled =
    screenWakeLock.pending || !screenWakeLock.supported || voicePilotControlsWakeLock;

  function adjustFontSize(delta: number) {
    if (isPty) {
      adjustPtyFontSize(delta);
      return;
    }
    if (touchEditingSurface) {
      setChatContentFontSize(fontSize + delta);
      return;
    }
    adjustChatContentFontSize(delta);
  }

  function toggleScreenWakeLock() {
    void screenWakeLock.toggle().catch((err: unknown) => {
      toast.error(err instanceof Error ? err.message : String(err));
    });
  }

  // PTY 模式上传文件: 触发隐藏 input → 读字节 → relay.uploadFile → 把返回路径作为
  // "@<path> " 文本写到终端 stdin, 用户接着回车或自己拼到命令里 (与图片粘贴同形状)。
  // 媒体 / 文件分两个 input: "上传照片或视频" 用 image/*,video/* 进入系统相册；
  // 普通文件入口由 upload picker policy 处理 Safari 与 Android 的系统选择器差异。
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const controls = useSessionControlsStore((state) =>
    !isPty && !isTerminalSession ? state.bySessionId[sessionId] : undefined,
  );
  const [modelPicker, setModelPicker] = useState<{ sessionId: string; keyboard: boolean } | null>(
    null,
  );
  const modelPickerOpen = modelPicker?.sessionId === sessionId;
  const [compactPending, setCompactPending] = useState<string | null>(null);
  const controlsDisabled =
    !connected || !proxyOnline || session?.state !== "idle" || compactPending === sessionId;

  async function saveModel(modelId: string, reasoningEffort?: string) {
    const relay = relayClientRef;
    if (!relay || !controls || controlsDisabled) throw new Error("当前会话不可用");
    // Plain models close immediately. Keep the menu and a reopened picker in sync
    // without rolling back a newer selection or an authoritative provider push.
    const preview = {
      ...controls,
      currentModelId: modelId,
      currentReasoningEffort: reasoningEffort,
      resolvedModelLabel:
        modelId === controls.currentModelId ? controls.resolvedModelLabel : undefined,
    };
    const store = useSessionControlsStore.getState;
    const isCurrent = () =>
      relay === relayClientRef &&
      selectedProxyId === useAppStore.getState().selectedProxyId &&
      store().bySessionId[sessionId] === preview;
    store().setControls(sessionId, preview);
    try {
      const snapshot = await relay.updateSessionModel(sessionId, modelId, reasoningEffort);
      if (snapshot && isCurrent()) store().setControls(sessionId, snapshot);
    } catch (error) {
      if (isCurrent()) store().setControls(sessionId, controls);
      throw error;
    }
  }

  async function compactSession() {
    const relay = relayClientRef;
    if (!relay || controlsDisabled) return;
    const completionVersion = () =>
      useChatStore.getState().bySessionId[sessionId]?.turnCompletionVersion ?? 0;
    const before = completionVersion();
    setCompactPending(sessionId);
    try {
      await relay.compactSession(sessionId);
      // A short compaction can already have completed while the acknowledgement was in flight.
      if (
        relay !== relayClientRef ||
        selectedProxyId !== useAppStore.getState().selectedProxyId ||
        before !== completionVersion()
      )
        return;
      const store = useSessionStore.getState();
      const current = store.sessions.find((entry) => entry.sessionId === sessionId);
      if (current?.state === "idle") store.updateSessionState(sessionId, "compacting", Date.now());
      else if (current?.state !== "compacting") return;
      showCompactStartToast(sessionId);
    } catch (err) {
      if (
        before === completionVersion() &&
        selectedProxyId === useAppStore.getState().selectedProxyId
      )
        toast.error(err instanceof Error ? err.message : "压缩上下文失败");
    } finally {
      setCompactPending((pending) => (pending === sessionId ? null : pending));
    }
  }

  async function handleFilePicked(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length === 0) return;
    const relay = relayClientRef;
    if (!relay) {
      toast.error("请先连接开发机");
      return;
    }
    const uploaded = await uploadFilesAndShowToast({ relay, sessionId, files });
    if (
      uploaded.length > 0 &&
      relay === relayClientRef &&
      selectedProxyId === useAppStore.getState().selectedProxyId
    ) {
      sendRemoteInputRaw(sessionId, uploaded.map(({ path }) => `@${path} `).join(""));
    }
  }

  async function handleRename(targetSessionId: string, name: string): Promise<void> {
    const relay = relayClientRef;
    if (!relay) {
      throw new Error("请先连接开发机");
    }
    const result = await relay.renameSession(targetSessionId, name);
    if (!result.success) {
      throw new Error(result.error ?? "重命名失败");
    }
    renameSession(targetSessionId, result.name ?? name);
    toast.success("已重命名会话");
  }

  return (
    <div
      className="border-b border-border bg-background pt-[env(safe-area-inset-top)] shrink-0"
      data-slot="chat-header"
    >
      <div className="px-1 md:px-[var(--dev-chat-rail-inset)]" data-slot="chat-header-rail-inset">
        <div
          className={cn(
            "grid min-h-12 w-full items-center",
            showSource
              ? "grid-cols-[2.75rem_minmax(0,1fr)_2.75rem_2.75rem] md:grid-cols-[5.5rem_minmax(0,1fr)_2.75rem_2.75rem] md:pointer-fine:grid-cols-[4.5rem_minmax(0,1fr)_2.25rem_2.25rem]"
              : "grid-cols-[2.75rem_minmax(0,1fr)_2.75rem] md:pointer-fine:grid-cols-[2.25rem_minmax(0,1fr)_2.25rem]",
          )}
          data-slot="chat-header-rail"
        >
          <div className="flex justify-start">
            <SidebarToggle placement="header" />
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-11 touch-manipulation select-none active:bg-accent duration-100 md:hidden"
              onClick={() => navigate("/sessions")}
              aria-label="返回会话列表"
              data-slot="chat-back-button"
            >
              <ArrowLeft aria-hidden="true" />
            </Button>
          </div>
          <div
            className="flex min-w-0 flex-col items-start pl-1 pr-2 md:items-center md:px-2"
            data-slot="chat-session-title"
          >
            <span className="max-w-full text-sm font-semibold truncate text-left md:text-center">
              <ChatSessionTitle title={title} isPtyTitle={isLivePtyTitle} />
            </span>
            {session && <SubagentLink session={session} />}
          </div>
          {showSource && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="relative size-11 touch-manipulation select-none duration-100 active:bg-accent aria-expanded:bg-accent md:pointer-fine:size-9"
              data-slot="source-control-trigger"
              aria-label={changes > 0 ? `源代码管理，${changes} 个更改` : "源代码管理"}
              aria-expanded={sourceOpen}
              title="源代码管理"
              disabled={!connected || !proxyOnline}
              onClick={() => setSourceOpen(sessionId, !sourceOpen)}
            >
              <GitBranch aria-hidden="true" />
              {changes > 0 && (
                <span className="absolute left-1/2 top-1/2 min-w-3.5 translate-x-[4px] -translate-y-[15px] rounded-full bg-primary px-1 text-[10px] font-semibold leading-[14px] tabular-nums text-primary-foreground ring-1 ring-background">
                  {changes}
                </span>
              )}
            </Button>
          )}
          <DropdownMenu
            modal={false}
            onOpenChange={(open) => {
              if (open) {
                menuClosedByEscapeRef.current = false;
                // Opening the menu can blur the terminal and hide its mobile keyboard.
                const entry = menuPtyFocusRef.current?.closest('[data-slot="pty-keepalive-entry"]');
                setMobileKeysAtMenuOpen(
                  Boolean(entry?.querySelector('[data-slot="pty-mobile-controls"]')),
                );
              } else {
                setShortcutsOpen(false);
              }
            }}
          >
            <DropdownMenuTrigger asChild>
              <Button
                ref={menuTriggerRef}
                variant="ghost"
                size="icon-sm"
                className="size-11 touch-manipulation select-none justify-self-end active:bg-accent duration-100 md:pointer-fine:size-9"
                aria-label="会话操作"
                data-slot="chat-overflow-trigger"
                onPointerDownCapture={(event) => {
                  if (event.currentTarget.getAttribute("data-state") === "open") return;
                  const focused = document.activeElement;
                  const entry = focused?.closest('[data-slot="pty-keepalive-entry"]');
                  menuPtyFocusRef.current =
                    isPty &&
                    focused instanceof HTMLTextAreaElement &&
                    focused.matches('[data-slot="pty-host"] .xterm-helper-textarea') &&
                    entry?.getAttribute("data-session-id") === sessionId &&
                    entry.getAttribute("data-active") === "true"
                      ? focused
                      : null;
                }}
                onKeyDownCapture={(event) => {
                  if (["Enter", " ", "ArrowDown"].includes(event.key)) {
                    menuPtyFocusRef.current = null;
                  }
                }}
              >
                <MoreVertical aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              ref={menuContentRef}
              align="end"
              // A fading menu can take focus back on pointerleave and dismiss the new popover.
              inert={modelPickerOpen}
              className="w-max min-w-44 max-w-[calc(100vw-1rem)] data-[state=open]:animate-none"
              data-slot="chat-overflow-menu"
              onEscapeKeyDown={(event) => {
                if (
                  event.target instanceof HTMLElement &&
                  event.target.matches('[data-terminal-dimension-input][data-editing="true"]')
                ) {
                  event.preventDefault();
                  return;
                }
                menuClosedByEscapeRef.current = true;
              }}
              onInteractOutside={() => {
                // Radix can unmount the menu before the browser blurs its input.
                const focused = document.activeElement;
                if (
                  focused instanceof HTMLInputElement &&
                  focused.hasAttribute("data-terminal-dimension-input")
                ) {
                  focused.blur();
                }
              }}
              onCloseAutoFocus={(event) => {
                // Let the newly opened model panel take focus without the menu reclaiming it.
                if (modelPickerOpen) event.preventDefault();
                const previousInput = menuPtyFocusRef.current;
                const closedByEscape = menuClosedByEscapeRef.current;
                menuPtyFocusRef.current = null;
                menuClosedByEscapeRef.current = false;
                const entry = previousInput?.closest('[data-slot="pty-keepalive-entry"]');
                const focused = document.activeElement;
                // Search, a dialog, or an outside control can claim focus before Radix runs
                // its deferred close handler. Preserve that destination in either event order.
                if (
                  focused &&
                  focused !== document.body &&
                  focused !== document.documentElement &&
                  focused !== menuTriggerRef.current &&
                  focused !== previousInput &&
                  !focused.closest('[data-slot="chat-overflow-menu"]')
                ) {
                  event.preventDefault();
                  return;
                }
                if (
                  event.defaultPrevented ||
                  !closedByEscape ||
                  !isPty ||
                  !previousInput?.isConnected ||
                  entry?.getAttribute("data-session-id") !== sessionId ||
                  entry.getAttribute("data-active") !== "true"
                )
                  return;
                event.preventDefault();
                previousInput.focus({ preventScroll: true });
              }}
            >
              <DropdownMenuLabel className={menuLabelClass}>会话</DropdownMenuLabel>
              <DropdownMenuItem
                className={menuItemClass}
                data-slot="chat-menu-find"
                onSelect={onFind}
              >
                <ChatMenuIcon>
                  <Search aria-hidden="true" />
                </ChatMenuIcon>
                在会话中查找
              </DropdownMenuItem>
              <DropdownMenuItem
                className={menuItemClass}
                data-slot="chat-menu-rename"
                onSelect={() => setRenameOpen(true)}
              >
                <ChatMenuIcon>
                  <Pencil aria-hidden="true" />
                </ChatMenuIcon>
                重命名
              </DropdownMenuItem>
              {controls?.models.length ? (
                <DropdownMenuItem
                  className={cn(menuItemClass, "items-start py-2")}
                  data-slot="chat-menu-model"
                  disabled={controlsDisabled}
                  onClick={(event) => {
                    // Radix activates the item with .click() for Enter / Space.
                    if (!controlsDisabled)
                      setModelPicker({ sessionId, keyboard: event.detail === 0 });
                  }}
                >
                  <ChatMenuIcon className="mt-0.5">
                    <Cpu aria-hidden="true" />
                  </ChatMenuIcon>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span>模型</span>
                    <span className="truncate text-xs leading-tight text-muted-foreground">
                      {modelSummary(controls)}
                    </span>
                  </span>
                </DropdownMenuItem>
              ) : null}
              {controls?.canCompact && (
                <DropdownMenuItem
                  className={menuItemClass}
                  data-slot="chat-menu-compact"
                  disabled={controlsDisabled}
                  onSelect={() => void compactSession()}
                >
                  <ChatMenuIcon>
                    <Shrink aria-hidden="true" />
                  </ChatMenuIcon>
                  {session?.state === "compacting" ? "正在压缩上下文…" : "压缩上下文"}
                </DropdownMenuItem>
              )}
              <DropdownMenuCheckboxItem
                checked={screenWakeLockChecked}
                className={cn(
                  "min-h-9 justify-start gap-2.5 pl-2 pr-8 [&>span:first-child]:left-auto [&>span:first-child]:right-2",
                  !screenWakeLock.supported && !screenWakeLockChecked && "pr-2",
                )}
                disabled={screenWakeLockDisabled}
                data-slot="chat-menu-screen-wake-lock-item"
                onCheckedChange={toggleScreenWakeLock}
              >
                <ChatMenuIcon>
                  <Lightbulb aria-hidden="true" />
                </ChatMenuIcon>
                <span className="min-w-0 flex-1">
                  {!screenWakeLock.supported
                    ? screenWakeLock.unavailableReason === "insecure-context"
                      ? "屏幕常亮（需要 HTTPS）"
                      : "屏幕常亮（浏览器不支持）"
                    : voicePilotControlsWakeLock
                      ? "屏幕常亮（Voice Pilot 控制）"
                      : "屏幕常亮"}
                </span>
              </DropdownMenuCheckboxItem>
              {!isPty && supportsVoiceAutoStart(session) && (
                <DropdownMenuCheckboxItem
                  checked={voiceAutoStart}
                  className="min-h-9 justify-start gap-2.5 pl-2 pr-8 [&>span:first-child]:left-auto [&>span:first-child]:right-2"
                  disabled={!sessionKey}
                  data-slot="chat-menu-voice-auto-start-item"
                  onCheckedChange={(checked) => {
                    if (!sessionKey) return;
                    useSessionStore.getState().setVoiceAutoStart(sessionKey, checked === true);
                    if (checked === true) voice?.startOnEntry(sessionId, "menu");
                  }}
                >
                  <ChatMenuIcon>
                    <Headphones aria-hidden="true" />
                  </ChatMenuIcon>
                  <span className="min-w-0 flex-1">自动开启 Voice Pilot</span>
                </DropdownMenuCheckboxItem>
              )}
              {isPty && !isTerminalSession && ptyAutoYesSupported && (
                <DropdownMenuCheckboxItem
                  checked={ptyAutoYesEnabled}
                  className="min-h-9 justify-start gap-2.5 pl-2 pr-8 [&>span:first-child]:left-auto [&>span:first-child]:right-2"
                  disabled={!sessionKey}
                  data-slot="chat-menu-pty-auto-yes-item"
                  onCheckedChange={(checked) => {
                    if (sessionKey) {
                      setPtyAutoYes(sessionKey, checked === true);
                    }
                  }}
                >
                  <ChatMenuIcon>
                    <Zap aria-hidden="true" />
                  </ChatMenuIcon>
                  <span className="min-w-0 flex-1">Always yes</span>
                </DropdownMenuCheckboxItem>
              )}
              <DropdownMenuSeparator />
              {session?.mode === "pty" && session.ptyOwner === "local-terminal" && (
                <>
                  <DropdownMenuLabel className={menuLabelClass}>终端尺寸</DropdownMenuLabel>
                  <div
                    role="note"
                    data-slot="chat-menu-local-terminal-size-hint"
                    className="max-w-52 whitespace-normal px-2 pb-2 text-xs leading-relaxed text-muted-foreground"
                  >
                    本会话为本地终端会话，请在开发机上调整窗口大小。
                  </div>
                  <DropdownMenuSeparator />
                </>
              )}
              {session?.mode === "pty" &&
                session.ptyOwner === "proxy-hosted" &&
                onResizeTerminal && (
                  <>
                    <DropdownMenuLabel className={menuLabelClass}>终端尺寸</DropdownMenuLabel>
                    <DropdownMenuItem
                      className={menuItemClass}
                      data-slot="chat-menu-fit-terminal"
                      disabled={!connected || !proxyOnline || session.state === "error"}
                      onSelect={() => onResizeTerminal("fit")}
                    >
                      <ChatMenuIcon>
                        <Maximize aria-hidden="true" />
                      </ChatMenuIcon>
                      按窗口调整终端尺寸
                    </DropdownMenuItem>
                    {terminalSizeControls.map(({ axis, label, unit, Icon, min, max }) => {
                      const value = ptyGeometry?.[axis];
                      const disabled =
                        !connected ||
                        !proxyOnline ||
                        session.state === "error" ||
                        value === undefined;
                      return (
                        <div
                          key={axis}
                          role="group"
                          aria-label={label}
                          className="flex min-h-9 items-center gap-2.5 px-2 text-sm"
                          data-slot={`chat-menu-${axis}-control`}
                        >
                          <ChatMenuIcon>
                            <Icon aria-hidden="true" />
                          </ChatMenuIcon>
                          <span>{label}</span>
                          <div className="inline-flex shrink-0 items-center gap-2">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="size-[22px] rounded-[5px] bg-muted/45 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                              disabled={disabled || (value !== undefined && value <= min)}
                              aria-label={`减少${unit}`}
                              data-slot={`chat-menu-decrease-${axis}`}
                              onClick={(event) => {
                                event.stopPropagation();
                                onResizeTerminal(`decrease-${axis}`);
                              }}
                            >
                              <Minus aria-hidden="true" />
                            </Button>
                            <TerminalDimensionInput
                              key={`${sessionId}-${axis}`}
                              axis={axis}
                              label={label}
                              value={value}
                              min={min}
                              max={max}
                              disabled={disabled}
                              returnFocusRef={menuContentRef}
                              onCommit={(next) => onResizeTerminal({ axis, value: next })}
                            />
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="size-[22px] rounded-[5px] bg-muted/45 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                              disabled={disabled || (value !== undefined && value >= max)}
                              aria-label={`增加${unit}`}
                              data-slot={`chat-menu-increase-${axis}`}
                              onClick={(event) => {
                                event.stopPropagation();
                                onResizeTerminal(`increase-${axis}`);
                              }}
                            >
                              <Plus aria-hidden="true" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                    <DropdownMenuSeparator />
                  </>
                )}
              {isPty && (
                <>
                  <DropdownMenuSub open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
                    <DropdownMenuSubTrigger
                      className={cn(menuItemClass, "[&>svg:last-child]:ml-0")}
                      data-slot="chat-menu-shortcuts-trigger"
                      onClick={(event) => {
                        if (shortcutsOpen) {
                          event.preventDefault();
                          setShortcutsOpen(false);
                        }
                      }}
                    >
                      <ChatMenuIcon>
                        <Keyboard aria-hidden="true" />
                      </ChatMenuIcon>
                      发送快捷键
                    </DropdownMenuSubTrigger>
                    <DropdownMenuPortal>
                      <DropdownMenuSubContent
                        // Radix flips side menus but does not shift them horizontally.
                        // Move only the overflowing width back inside the viewport.
                        className={cn(
                          "min-w-44 max-w-[calc(100vw-1rem)] max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto",
                          session?.provider === "codex" && "max-sm:w-44",
                          "data-[side=left]:translate-x-[max(0px,calc(100%-var(--radix-dropdown-menu-content-available-width)))]",
                          "data-[side=right]:-translate-x-[max(0px,calc(100%-var(--radix-dropdown-menu-content-available-width)))]",
                        )}
                        sideOffset={4}
                        collisionPadding={8}
                        // Keep every item reachable if the keyboard clips the parent trigger.
                        sticky="always"
                        data-slot="chat-menu-shortcuts"
                      >
                        {shortcuts.map((shortcut) => (
                          <DropdownMenuItem
                            key={shortcut.id}
                            className={cn(
                              menuItemClass,
                              session?.provider === "codex" && "max-sm:gap-1.5",
                            )}
                            data-slot={`chat-menu-send-${shortcut.id}`}
                            disabled={
                              !connected ||
                              !proxyOnline ||
                              session?.mode !== "pty" ||
                              session.state === "error"
                            }
                            onSelect={() => sendRemoteInputRaw(sessionId, shortcut.data)}
                          >
                            <ShortcutKeyIcon label={shortcut.display} />
                            {shortcut.action ? (
                              <>
                                <span className="flex-1">{shortcut.action}</span>
                                <kbd className="font-mono text-xs text-muted-foreground">
                                  {shortcut.key}
                                </kbd>
                              </>
                            ) : (
                              <>发送 {shortcut.key}</>
                            )}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuSubContent>
                    </DropdownMenuPortal>
                  </DropdownMenuSub>
                  <DropdownMenuSeparator />
                </>
              )}
              {isPty && !isTerminalSession ? (
                <>
                  <DropdownMenuLabel className={menuLabelClass}>文件</DropdownMenuLabel>
                  <DropdownMenuItem
                    className={menuItemClass}
                    data-slot="chat-menu-upload-image"
                    onClick={() => imageInputRef.current?.click()}
                  >
                    <ChatMenuIcon>
                      <ImageIcon aria-hidden="true" />
                    </ChatMenuIcon>
                    上传照片或视频
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={menuItemClass}
                    data-slot="chat-menu-upload-file"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <ChatMenuIcon>
                      <Upload aria-hidden="true" />
                    </ChatMenuIcon>
                    上传文件
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              ) : null}
              <DropdownMenuLabel className={menuLabelClass}>字号</DropdownMenuLabel>
              <div className="px-2 pb-1" data-slot="chat-menu-font-control">
                <div
                  className="inline-grid min-h-9 grid-cols-[1.25rem_auto] items-center gap-x-2.5 py-1"
                  data-slot="chat-menu-font-row"
                >
                  <ChatMenuIcon>
                    <Type aria-hidden="true" />
                  </ChatMenuIcon>
                  <div
                    className="col-start-2 inline-flex w-fit shrink-0 items-center gap-2"
                    data-slot="chat-menu-font-stepper"
                  >
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-[22px] rounded-[5px] bg-muted/45 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                      disabled={fontSize <= minFontSize}
                      aria-label="字号变小"
                      data-slot="chat-menu-font-smaller"
                      onClick={(event) => {
                        event.stopPropagation();
                        adjustFontSize(-1);
                      }}
                    >
                      <Minus aria-hidden="true" />
                    </Button>
                    <span
                      className="flex h-[22px] min-w-11 items-center justify-center px-1 text-sm font-medium leading-none tabular-nums text-foreground"
                      data-slot="chat-menu-font-size"
                    >
                      {fontSize}px
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-[22px] rounded-[5px] bg-muted/45 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                      disabled={fontSize >= MAX_CHAT_FONT_SIZE}
                      aria-label="字号变大"
                      data-slot="chat-menu-font-larger"
                      onClick={(event) => {
                        event.stopPropagation();
                        adjustFontSize(1);
                      }}
                    >
                      <Plus aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              </div>
              <DropdownMenuItem
                className={menuItemClass}
                data-slot="chat-menu-font-reset"
                onClick={resetFontSize}
              >
                <ChatMenuIcon>
                  <RotateCcw aria-hidden="true" />
                </ChatMenuIcon>
                <span data-slot="chat-menu-font-reset-label">恢复默认</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {controls?.models.length ? (
        <SessionModelPicker
          key={sessionId}
          open={modelPickerOpen}
          keyboardOpen={modelPicker?.keyboard}
          anchorRef={menuTriggerRef}
          controls={controls}
          disabled={controlsDisabled}
          onOpenChange={(open) => {
            if (!open) setModelPicker(null);
          }}
          onSave={saveModel}
        />
      ) : null}
      <SessionRenameDialog
        open={renameOpen}
        sessionId={sessionId}
        initialName={session?.name}
        onOpenChange={setRenameOpen}
        onRename={handleRename}
      />
      {isPty ? (
        <>
          <input
            ref={imageInputRef}
            type="file"
            multiple
            accept={uploadPickerPolicy.mediaAccept}
            className="hidden"
            data-slot="chat-menu-upload-image-input"
            onChange={(event) => {
              void handleFilePicked(event);
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={uploadPickerPolicy.fileAccept}
            className="hidden"
            data-slot="chat-menu-upload-file-input"
            onChange={(event) => {
              void handleFilePicked(event);
            }}
          />
        </>
      ) : null}
    </div>
  );
}
