// 新建会话入口：选择工作目录、交互方式和开发机上的 Agent CLI。
// 终端模式由开发机 proxy 托管真实 CLI；聊天模式保留结构化消息流。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { useSessionStore } from "@/stores/session-store";
import { useFileStore } from "@/stores/file-store";
import { useAppStore } from "@/stores/app-store";
import { toast } from "@/components/toast";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RemotePathSelector } from "@/components/path/remote-path-selector";
import { useMediaQuery } from "@/hooks/use-media-query";
import { AgentCliPicker } from "./agent-cli-picker";
import { BypassPermissionWarning } from "./bypass-permission-warning";
import {
  CODEX_PERMISSION_MODE_OPTIONS,
  CURSOR_CHAT_PERMISSION_MODE_OPTIONS,
  GROK_PERMISSION_MODE_OPTIONS,
  CURSOR_PERMISSION_MODE_OPTIONS,
  KIMI_PERMISSION_MODE_OPTIONS,
  normalizePermissionModeForProvider,
  PERMISSION_MODE_OPTIONS,
  type PermissionMode,
  type ProviderId,
  PROVIDER_LABEL,
  providerStatus,
  antigravityPermissionOptions,
  providerSupportsChatMode,
  type SessionMode,
  submitSessionCreate,
} from "./create-session-submit";

interface CreateSessionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CreateSessionDialog(props: CreateSessionDialogProps) {
  const proxyId = useAppStore((s) => s.selectedProxyId);
  const relayUrl = useAppStore((s) => s.relayUrl);
  const machine = JSON.stringify([relayUrl, proxyId]);
  const [createdOn, setCreatedOn] = useState<string | null>(null);
  const [previousOpen, setPreviousOpen] = useState(props.open);
  const [resetEpoch, setResetEpoch] = useState(0);

  // Radix keeps the closing form mounted. Replace it (including path pickers) only
  // when reopening after success. Unsubmitted drafts stay local to their machine.
  if (createdOn !== null && createdOn !== machine) setCreatedOn(null);
  if (previousOpen !== props.open) {
    setPreviousOpen(props.open);
    if (props.open && createdOn === machine) {
      setResetEpoch(resetEpoch + 1);
      setCreatedOn(null);
    }
  }

  return (
    <CreateSessionForm
      key={`${machine}:${resetEpoch}`}
      {...props}
      proxyId={proxyId}
      relayUrl={relayUrl}
      onCreated={() => setCreatedOn(machine)}
    />
  );
}

function CreateSessionForm({
  open,
  onOpenChange,
  proxyId,
  relayUrl,
  onCreated,
}: CreateSessionDialogProps & { proxyId: string | null; relayUrl: string; onCreated: () => void }) {
  const homePath = useFileStore((s) => s.homePath);
  const [name, setName] = useState("");
  const [cwd, setCwd] = useState(open ? homePath : "");
  const [provider, setProvider] = useState<ProviderId>("claude");
  const [mode, setMode] = useState<SessionMode>("pty");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("default");
  const [confirmingBypass, setConfirmingBypass] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [missingCwd, setMissingCwd] = useState<string | null>(null);
  const [cliPathDraftProvider, setCliPathDraftProvider] = useState<ProviderId | null>(null);
  const [cliPathDraft, setCliPathDraft] = useState("");
  const [savingCliPath, setSavingCliPath] = useState(false);
  const latestOpen = useRef(open);
  useLayoutEffect(() => {
    // Preserve the confirmation on exit, but always reopen a cancelled draft for editing.
    if (open && !latestOpen.current) setConfirmingBypass(false);
    latestOpen.current = open;
  }, [open]);
  const navigate = useNavigate();
  const agentCli = useFileStore((s) => s.agentCli);
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isCurrentMachine = useCallback(() => {
    const app = useAppStore.getState();
    return mounted.current && app.selectedProxyId === proxyId && app.relayUrl === relayUrl;
  }, [proxyId, relayUrl]);

  // 打开对话框时, 若 CWD 还没被用户改过, 用 homePath 作为默认起点
  useEffect(() => {
    if (open && !cwd && homePath) {
      setCwd(homePath);
    }
  }, [open, homePath, cwd]);

  useEffect(() => {
    if (!open) return;
    if (homePath && agentCli) return;
    const request = relayClientRef?.requestProxyInfo();
    if (!request) return;
    let active = true;
    void request
      .then((info) => {
        if (!active || !isCurrentMachine()) return;
        const store = useFileStore.getState();
        store.setHomePath(info.homePath);
        store.setAgentCli(info.agentCli);
      })
      .catch((err: unknown) => {
        if (!active || !isCurrentMachine()) return;
        console.error("[create-session-dialog] requestProxyInfo failed", err);
      });
    return () => {
      active = false;
    };
  }, [open, homePath, agentCli, isCurrentMachine]);

  function handleSubmit() {
    if (permissionMode === "bypassPermissions") {
      setConfirmingBypass(true);
      return;
    }
    void handleSubmitSessionCreate();
  }

  async function handleConfirmBypass() {
    const created = await handleSubmitSessionCreate();
    if (!created && isCurrentMachine() && latestOpen.current) setConfirmingBypass(false);
  }

  const permissionOptions =
    provider === "codex"
      ? CODEX_PERMISSION_MODE_OPTIONS
      : provider === "kimi"
        ? KIMI_PERMISSION_MODE_OPTIONS
        : provider === "cursor"
          ? // 聊天模式不含“智能自动”（ACP 无 auto-review），原因见 CURSOR_CHAT_PERMISSION_MODE_OPTIONS
            mode === "json"
            ? CURSOR_CHAT_PERMISSION_MODE_OPTIONS
            : CURSOR_PERMISSION_MODE_OPTIONS
          : provider === "antigravity"
            ? antigravityPermissionOptions(mode)
            : provider === "grok"
              ? GROK_PERMISSION_MODE_OPTIONS
              : PERMISSION_MODE_OPTIONS;
  const chatModeSupported = providerSupportsChatMode(provider);
  const selectedStatus = providerStatus(provider, agentCli);
  const cliPathChanged =
    cliPathDraftProvider === provider &&
    cliPathDraft.trim() !== (agentCli?.[provider]?.command ?? "");
  const createDisabled = submitting || savingCliPath || selectedStatus.disabled || cliPathChanged;

  function normalizePermissionMode(nextProvider: ProviderId, nextMode: SessionMode = mode) {
    const normalized = normalizePermissionModeForProvider(nextProvider, permissionMode, nextMode);
    if (normalized !== permissionMode) setPermissionMode(normalized);
  }

  async function handleSubmitSessionCreate(cwdOverride?: string): Promise<boolean> {
    let created = false;
    setMissingCwd(null);
    setSubmitting(true);
    try {
      const result = await submitSessionCreate({
        relay: relayClientRef,
        proxyId,
        agentCli,
        form: {
          cwd: cwdOverride ?? cwd,
          name,
          provider,
          permissionMode,
          mode,
        },
      });
      created = result.type === "success";
      if (!isCurrentMachine()) return created;
      if (result.type === "success") {
        useSessionStore.getState().addSession(result.session);
        onCreated();
        // A late success still clears the draft on reopen, without forcing navigation.
        if (!latestOpen.current) return true;
        onOpenChange(false);
        navigate(result.route);
        return true;
      }

      if (result.type === "missing_cwd") {
        setMissingCwd(result.path);
      }
      toast.error(result.message);
      return false;
    } finally {
      if (!created && isCurrentMachine()) setSubmitting(false);
    }
  }

  async function handleCreateDirectory(path: string): Promise<string | null> {
    const relay = relayClientRef;
    if (!relay) {
      toast.error("请先连接开发机");
      return null;
    }
    try {
      const result = await relay.createDirectory(path);
      if (!isCurrentMachine()) return null;
      if (!result.success) {
        toast.error(`目录创建失败：${result.error ?? "未知错误"}`);
        return null;
      }
      setMissingCwd(null);
      toast.success("目录已创建");
      return result.path;
    } catch (err) {
      if (!isCurrentMachine()) return null;
      toast.error(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  function changeCliPath(targetProvider: ProviderId, path: string) {
    setCliPathDraftProvider(targetProvider);
    setCliPathDraft(path);
  }

  async function saveCliPath() {
    if (!cliPathDraftProvider) return;
    const targetProvider = cliPathDraftProvider;
    const path = cliPathDraft.trim();
    if (!path) {
      toast.error("请选择 Agent CLI 可执行文件");
      return;
    }
    const relay = relayClientRef;
    if (!relay) {
      toast.error("请先连接开发机");
      return;
    }
    setSavingCliPath(true);
    try {
      const result = await relay.updateAgentCliPath(targetProvider, path);
      if (!isCurrentMachine()) return;
      if (result.error || !result.agentCli) {
        toast.error(`路径保存失败：${result.error ?? "未知错误"}`);
        return;
      }
      useFileStore.getState().setAgentCli(result.agentCli);
      toast.success(`${PROVIDER_LABEL[targetProvider]} 路径已保存`);
      setCliPathDraftProvider(null);
      setCliPathDraft("");
    } catch (err) {
      if (!isCurrentMachine()) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentMachine()) setSavingCliPath(false);
    }
  }

  function handleModeChange(nextMode: SessionMode) {
    if (nextMode === "json" && !providerSupportsChatMode(provider)) return;
    setMode(nextMode);
    normalizePermissionMode(provider, nextMode);
  }

  const bypassTitle = provider === "grok" ? "自动批准工具？" : "跳过全部审批？";
  const form = confirmingBypass ? (
    <div className="grid min-w-0 gap-5" data-slot="bypass-permission-confirmation">
      <BypassPermissionWarning provider={provider} />
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 md:min-h-0"
          onClick={() => setConfirmingBypass(false)}
          disabled={submitting}
        >
          返回
        </Button>
        <Button
          type="button"
          variant="destructive"
          className="min-h-11 md:min-h-0"
          onClick={() => void handleConfirmBypass()}
          disabled={submitting}
          data-slot="bypass-permission-confirm"
        >
          {submitting ? "创建中..." : "确认"}
        </Button>
      </DialogFooter>
    </div>
  ) : (
    <form
      className="flex min-w-0 flex-col gap-4"
      data-slot="create-session-form"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        handleSubmit();
      }}
    >
      <label className="flex min-w-0 flex-col gap-1">
        <span className="text-sm">名称（可选）</span>
        <input
          type="text"
          name="dev-anywhere-session-name"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="min-h-11 min-w-0 rounded-md border border-border bg-input px-3 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9 md:min-h-0 md:text-sm"
          placeholder="自动生成"
        />
      </label>
      <RemotePathSelector
        id="create-session-cwd"
        name="dev-anywhere-session-cwd"
        data-slot="create-session-cwd"
        label="工作目录"
        value={cwd}
        selectionKind="directory"
        placeholder="选择工作目录"
        onCreateDirectory={handleCreateDirectory}
        onValueChange={(path) => {
          setCwd(path);
          setMissingCwd(null);
        }}
      />
      {missingCwd ? (
        <section
          role="status"
          aria-live="polite"
          className="rounded-md border border-primary/50 bg-primary/10 p-3"
        >
          <p className="text-sm font-medium">工作目录不存在</p>
          <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{missingCwd}</p>
        </section>
      ) : null}
      <section aria-label="交互方式" className="flex min-w-0 flex-col gap-2">
        <span className="text-sm">交互方式</span>
        <div
          className={cn(
            "grid min-w-0 gap-2",
            chatModeSupported ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1",
          )}
        >
          <button
            type="button"
            aria-pressed={mode === "pty"}
            onClick={() => handleModeChange("pty")}
            className={cn(
              "flex min-h-14 min-w-0 flex-col items-start justify-center gap-1 rounded-md border px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
              mode === "pty" ? "border-primary/70 bg-primary/10" : "border-border bg-muted/20",
            )}
          >
            <span className="text-sm font-medium">终端模式</span>
            <span className="text-xs text-muted-foreground">像本地终端一样操作</span>
          </button>
          {chatModeSupported ? (
            <button
              type="button"
              aria-pressed={mode === "json"}
              onClick={() => handleModeChange("json")}
              className={cn(
                "flex min-h-14 min-w-0 flex-col items-start justify-center gap-1 rounded-md border px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
                mode === "json" ? "border-primary/70 bg-primary/10" : "border-border bg-muted/20",
              )}
            >
              <span className="text-sm font-medium">聊天模式</span>
              <span className="text-xs text-muted-foreground">气泡式对话，支持 Voice Pilot</span>
            </button>
          ) : null}
        </div>
      </section>
      <AgentCliPicker
        agentCli={agentCli}
        provider={provider}
        cliPathDraftProvider={cliPathDraftProvider}
        cliPathDraft={cliPathDraft}
        savingCliPath={savingCliPath}
        onProviderChange={(nextProvider) => {
          setProvider(nextProvider);
          if (!providerSupportsChatMode(nextProvider)) setMode("pty");
          normalizePermissionMode(nextProvider);
          setCliPathDraftProvider(null);
          setCliPathDraft("");
        }}
        onCliPathDraftChange={changeCliPath}
        onDiscardCliPathDraft={() => {
          setCliPathDraftProvider(null);
          setCliPathDraft("");
        }}
        onSaveCliPath={() => void saveCliPath()}
      />
      <label className="flex min-w-0 flex-col gap-2">
        <span className="text-sm">权限模式</span>
        <Select
          value={permissionMode}
          onValueChange={(value) => setPermissionMode(value as PermissionMode)}
        >
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {permissionOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 md:min-h-0"
          onClick={() => onOpenChange(false)}
          disabled={submitting}
        >
          取消
        </Button>
        <Button type="submit" className="min-h-11 md:min-h-0" disabled={createDisabled}>
          {submitting ? "创建中..." : "创建"}
        </Button>
      </DialogFooter>
    </form>
  );

  if (!isDesktop) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          aria-describedby={undefined}
          className="inset-x-2 max-h-[calc(100dvh-0.75rem)] w-auto overflow-x-hidden overflow-y-auto rounded-t-xl border bg-background px-4 pb-[max(theme(spacing.4),env(safe-area-inset-bottom))] pt-3"
          data-slot="create-session-dialog"
          focusSurfaceOnOpen
        >
          <SheetHeader className="px-0 pb-1 pt-0 text-left">
            <SheetTitle>{confirmingBypass ? bypassTitle : "新建会话"}</SheetTitle>
          </SheetHeader>
          {form}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className="!w-[calc(100vw-2rem)] !max-w-none max-h-[calc(100dvh-2rem)] overflow-y-auto sm:!w-[44rem]"
        data-slot="create-session-dialog"
        focusSurfaceOnOpen
      >
        <DialogHeader>
          <DialogTitle>{confirmingBypass ? bypassTitle : "新建会话"}</DialogTitle>
        </DialogHeader>
        {form}
      </DialogContent>
    </Dialog>
  );
}
