import { SpeakerOptions } from "../chat/speaker-options";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Activity,
  ArrowLeft,
  AudioLines,
  BellRing,
  ChevronRight,
  Cloud,
  Info,
  Keyboard,
  KeyRound,
  LogOut,
  Monitor,
  Fingerprint,
  RefreshCw,
  Server,
  SunMoon,
  Terminal,
  Users,
} from "lucide-react";
import type { RelayClientInfo } from "@dev-anywhere/shared";
import packageInfo from "../../../package.json" with { type: "json" };
import { BYTES_PER_MB, useAppStore, type InputModePreference } from "@/stores/app-store";
import { Button } from "@/components/ui/button";
import { ExpandablePanel } from "@/components/ui/expandable-panel";
import { Popover, PopoverArrow, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { toast } from "@/components/toast";
import { ClearCredentialDialog } from "@/components/shell/clear-credential-dialog";
import { VoiceSettingsPanel } from "@/components/shell/voice-settings-panel";
import { reconnectRelayClient, relayClientRef } from "@/hooks/use-relay-setup";
import {
  clearRelayClientToken,
  hasStoredRelayClientToken,
  persistRelayClientToken,
} from "@/lib/relay-client-token";
import { describeCurrentClientDevice, formatClientDeviceLabel } from "@/lib/client-device";
import { requestBrowserNotificationPermission } from "@/lib/browser-notifications";
import type { ThemePreference } from "@/lib/theme-preference";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type RelayHealthState =
  | { kind: "idle" | "loading" }
  | { kind: "ready"; version: string; uptime: number }
  | { kind: "error"; message: string };

type SettingsView = "menu" | "version" | "voice" | "relay-token" | "clients";

const themePreferenceOptions: Array<{ value: ThemePreference; label: string }> = [
  { value: "auto", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const inputModePreferenceOptions: Array<{ value: InputModePreference; label: string }> = [
  { value: "auto", label: "自动" },
  { value: "touch", label: "触控优先" },
  { value: "hardware", label: "实体键盘优先" },
];

const SETTINGS_SUBVIEW_BODY_CLASS =
  "dev-render-scroll min-h-0 space-y-3 overflow-y-auto overscroll-contain pr-4 sm:pr-1";

interface RelayHealthResponse {
  status?: string;
  version?: string;
  uptime?: number;
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "未知";
  if (seconds < 60) return `${Math.floor(seconds)} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes > 0 ? `${hours} 小时 ${restMinutes} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? `${days} 天 ${restHours} 小时` : `${days} 天`;
}

function healthUrl(relayUrl: string): string {
  const base = relayUrl || window.location.origin;
  return new URL("/health", base).toString();
}

function settingsViewTitle(view: SettingsView): string {
  if (view === "version") return "版本";
  if (view === "relay-token") return "Relay Token";
  if (view === "clients") return "客户端管理";
  return "设置 Voice Pilot";
}

function settingsViewDescription(view: SettingsView): string {
  if (view === "version") return "Web 与 Relay 服务器版本。";
  if (view === "relay-token") return "连接受保护的 Relay 服务器，保存后立即重连。";
  if (view === "clients") return "管理当前连接的 Web 客户端。";
  return "连接语音服务后，即可以语音交互的形式驱动会话。";
}

export function SettingsDialog({ open, onOpenChange }: SettingsDialogProps) {
  const relayUrl = useAppStore((s) => s.relayUrl);
  const latencyMonitorEnabled = useAppStore((s) => s.latencyMonitorEnabled);
  const setLatencyMonitorEnabled = useAppStore((s) => s.setLatencyMonitorEnabled);
  const sessionIdleNotificationsEnabled = useAppStore((s) => s.sessionIdleNotificationsEnabled);
  const setSessionIdleNotificationsEnabled = useAppStore(
    (s) => s.setSessionIdleNotificationsEnabled,
  );
  const inputModePreference = useAppStore((s) => s.inputModePreference);
  const setInputModePreference = useAppStore((s) => s.setInputModePreference);
  const themePreference = useAppStore((s) => s.themePreference);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  const ptyScrollTraceEnabled = useAppStore((s) => s.ptyScrollTraceEnabled);
  const setPtyScrollTraceEnabled = useAppStore((s) => s.setPtyScrollTraceEnabled);
  const speakerLock = useAppStore((s) => s.voiceSpeakerLock);
  const setSpeakerLock = useAppStore((s) => s.setVoiceSpeakerLock);
  const [view, setView] = useState<SettingsView>("menu");
  const [previousOpen, setPreviousOpen] = useState(open);
  const [relayHealth, setRelayHealth] = useState<RelayHealthState>({ kind: "idle" });
  const dialogSurfaceRef = useRef<HTMLDivElement>(null);
  const voiceScrollRef = useRef<HTMLDivElement>(null);
  const relayTokenSaved = hasStoredRelayClientToken();
  const showInputModeSetting = useMemo(() => describeCurrentClientDevice().osName === "iPad", []);

  // Keep the active page stable throughout Radix's exit animation, then reset before the next open
  // commits so neither the closing page nor the newly opened dialog flashes the wrong content.
  if (open !== previousOpen) {
    setPreviousOpen(open);
    if (open) setView("menu");
  }

  const handleSessionIdleNotificationsChange = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (!enabled) {
        setSessionIdleNotificationsEnabled(false);
        return;
      }

      const permission = await requestBrowserNotificationPermission();
      if (permission === "granted") {
        setSessionIdleNotificationsEnabled(true);
        return;
      }
      if (permission === "denied") {
        toast.error("浏览器未授予通知权限，请在浏览器设置中允许通知");
        return;
      }
      if (permission === "default") {
        toast.info("未授予通知权限，会话通知保持关闭");
        return;
      }
      toast.error("当前浏览器不支持系统通知");
    },
    [setSessionIdleNotificationsEnabled],
  );

  const loadRelayHealth = useCallback(
    async (signal?: AbortSignal) => {
      setRelayHealth({ kind: "loading" });
      try {
        const res = await fetch(healthUrl(relayUrl), {
          cache: "no-store",
          signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const body = (await res.json()) as RelayHealthResponse;
        if (body.status !== "ok") {
          throw new Error("状态异常");
        }
        setRelayHealth({
          kind: "ready",
          version: body.version ?? "未知",
          uptime: body.uptime ?? 0,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setRelayHealth({
          kind: "error",
          message: err instanceof Error ? "当前 Relay 服务器无法读取版本" : "读取失败",
        });
      }
    },
    [relayUrl],
  );

  useEffect(() => {
    if (!open || view !== "version") return;
    const ctrl = new AbortController();
    void loadRelayHealth(ctrl.signal);
    return () => ctrl.abort();
  }, [loadRelayHealth, open, view]);

  useEffect(() => {
    if (!open || view !== "voice") return;
    const frame = window.requestAnimationFrame(() => {
      dialogSurfaceRef.current?.focus({ preventScroll: true });
      if (voiceScrollRef.current) voiceScrollRef.current.scrollTop = 0;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, view]);

  const relayVersion =
    relayHealth.kind === "ready"
      ? relayHealth.version
      : relayHealth.kind === "loading"
        ? "读取中..."
        : relayHealth.kind === "error"
          ? "读取失败"
          : "未读取";
  const relayDetail =
    relayHealth.kind === "ready"
      ? `运行 ${formatUptime(relayHealth.uptime)}`
      : relayHealth.kind === "error"
        ? relayHealth.message
        : "从当前 Relay 服务器 /health 读取";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          "grid max-h-[calc(100dvh-1rem)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden p-4 sm:max-w-[440px] sm:p-6",
          view === "voice" && "max-h-[min(760px,calc(100dvh-1rem))] !gap-0 !p-0 sm:max-w-[480px]",
          view === "voice" &&
            "max-sm:top-auto max-sm:bottom-0 max-sm:left-2 max-sm:right-2 max-sm:h-[calc(100dvh-1rem)] max-sm:w-auto max-sm:max-h-none max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:rounded-t-2xl max-sm:border-x max-sm:border-b-0",
        )}
        data-slot="settings-dialog"
        data-view={view}
        focusSurfaceOnOpen
        ref={dialogSurfaceRef}
        showCloseButton={view === "menu"}
      >
        <DialogHeader
          className={cn(
            view === "menu" && "pr-12 text-left",
            view !== "menu" && "text-left",
            view === "voice" && "gap-0 px-4 pb-0 pt-3.5 text-left sm:px-5 sm:pt-4",
          )}
        >
          {view !== "menu" ? (
            <>
              <div className="flex items-start gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="-ml-2 mt-0.5 size-11 sm:size-9"
                  aria-label="返回设置"
                  data-slot="voice-settings-back"
                  onClick={() => setView("menu")}
                >
                  <ArrowLeft className="size-4" aria-hidden="true" />
                </Button>
                <div className="min-w-0 space-y-1.5 pt-0.5 text-left">
                  <DialogTitle>{settingsViewTitle(view)}</DialogTitle>
                  <DialogDescription className="max-w-[28rem] leading-5">
                    {settingsViewDescription(view)}
                  </DialogDescription>
                </div>
              </div>
              {view === "voice" ? (
                <div
                  className="mr-4 mt-3.5 border-t border-border/70"
                  data-slot="voice-settings-header-divider"
                />
              ) : null}
            </>
          ) : (
            <>
              <DialogTitle>设置</DialogTitle>
              <DialogDescription>连接、外观、通知和高级诊断选项。</DialogDescription>
            </>
          )}
        </DialogHeader>

        {view === "version" ? (
          <SettingsVersionView
            relayVersion={relayVersion}
            relayDetail={relayDetail}
            relayMuted={relayHealth.kind === "error"}
          />
        ) : view === "relay-token" ? (
          <RelayTokenPanel />
        ) : view === "clients" ? (
          <RelayClientsPanel />
        ) : view === "voice" ? (
          <VoiceSettingsPanel scrollRef={voiceScrollRef}>
            <SettingsToggleItem
              icon={<Fingerprint className="size-4" />}
              label="声纹锁定"
              detail="下次开启 Voice Pilot 时使用百炼实时说话人增强。"
              checked={speakerLock}
              onCheckedChange={setSpeakerLock}
            />
            <SpeakerOptions settings enabled={speakerLock} />
          </VoiceSettingsPanel>
        ) : (
          <SettingsMainView
            relayTokenSaved={relayTokenSaved}
            themePreference={themePreference}
            onThemePreferenceChange={setThemePreference}
            inputModePreference={inputModePreference}
            onInputModePreferenceChange={setInputModePreference}
            showInputModeSetting={showInputModeSetting}
            sessionIdleNotificationsEnabled={sessionIdleNotificationsEnabled}
            onSessionIdleNotificationsEnabledChange={handleSessionIdleNotificationsChange}
            ptyScrollTraceEnabled={ptyScrollTraceEnabled}
            onPtyScrollTraceEnabledChange={setPtyScrollTraceEnabled}
            latencyMonitorEnabled={latencyMonitorEnabled}
            onLatencyMonitorEnabledChange={setLatencyMonitorEnabled}
            onOpenVoice={() => setView("voice")}
            onOpenRelayToken={() => setView("relay-token")}
            onOpenClients={() => setView("clients")}
            onOpenVersion={() => setView("version")}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SettingsVersionView({
  relayVersion,
  relayDetail,
  relayMuted,
}: {
  relayVersion: string;
  relayDetail: string;
  relayMuted: boolean;
}) {
  return (
    <div className={SETTINGS_SUBVIEW_BODY_CLASS} data-slot="settings-dialog-body">
      <VersionRow
        icon={<Monitor className="size-4" aria-hidden="true" />}
        label="Web"
        value={packageInfo.version}
        detail="当前浏览器加载的版本"
      />
      <VersionRow
        icon={<Server className="size-4" aria-hidden="true" />}
        label="Relay 服务器"
        value={relayVersion}
        detail={relayDetail}
        muted={relayMuted}
      />
    </div>
  );
}

function SettingsMainView({
  relayTokenSaved,
  themePreference,
  onThemePreferenceChange,
  inputModePreference,
  onInputModePreferenceChange,
  showInputModeSetting,
  sessionIdleNotificationsEnabled,
  onSessionIdleNotificationsEnabledChange,
  ptyScrollTraceEnabled,
  onPtyScrollTraceEnabledChange,
  latencyMonitorEnabled,
  onLatencyMonitorEnabledChange,
  onOpenVoice,
  onOpenRelayToken,
  onOpenClients,
  onOpenVersion,
}: {
  relayTokenSaved: boolean;
  themePreference: ThemePreference;
  onThemePreferenceChange: (value: ThemePreference) => void;
  inputModePreference: InputModePreference;
  onInputModePreferenceChange: (value: InputModePreference) => void;
  showInputModeSetting: boolean;
  sessionIdleNotificationsEnabled: boolean;
  onSessionIdleNotificationsEnabledChange: (checked: boolean) => void;
  ptyScrollTraceEnabled: boolean;
  onPtyScrollTraceEnabledChange: (checked: boolean) => void;
  latencyMonitorEnabled: boolean;
  onLatencyMonitorEnabledChange: (checked: boolean) => void;
  onOpenVoice: () => void;
  onOpenRelayToken: () => void;
  onOpenClients: () => void;
  onOpenVersion: () => void;
}) {
  return (
    <div
      className="dev-render-scroll min-h-0 space-y-4 overflow-y-auto overscroll-contain pr-4 sm:pr-1"
      data-slot="settings-dialog-body"
    >
      <SettingsSection title="服务">
        <SettingsMenuItem
          icon={<AudioLines className="size-4" aria-hidden="true" />}
          label="Voice Pilot"
          detail="用语音输入、听取回复和处理审批"
          onClick={onOpenVoice}
        />
        <SettingsMenuItem
          icon={<KeyRound className="size-4" aria-hidden="true" />}
          label="Relay Token"
          detail={`${relayTokenSaved ? "已保存" : "未设置"} · 受保护的 Relay 服务器`}
          onClick={onOpenRelayToken}
        />
        <SettingsMenuItem
          icon={<Users className="size-4" aria-hidden="true" />}
          label="客户端管理"
          detail="已连接的浏览器页面和设备"
          onClick={onOpenClients}
        />
        <CloudflareFileTransferSetting />
      </SettingsSection>
      <SettingsSection title="外观">
        <SettingsSegmentedItem
          icon={<SunMoon className="size-4" aria-hidden="true" />}
          label="主题"
          value={themePreference}
          options={themePreferenceOptions}
          onValueChange={onThemePreferenceChange}
        />
      </SettingsSection>
      <SettingsSection title="通知">
        <SettingsToggleItem
          icon={<BellRing className="size-4" aria-hidden="true" />}
          label="会话空闲通知"
          detail="会话从工作中转为空闲时发送浏览器通知"
          checked={sessionIdleNotificationsEnabled}
          onCheckedChange={onSessionIdleNotificationsEnabledChange}
        />
      </SettingsSection>
      {showInputModeSetting ? (
        <SettingsSection title="交互">
          <SettingsSegmentedItem
            icon={<Keyboard className="size-4" aria-hidden="true" />}
            label="输入方式"
            detail="默认自动识别软键盘和实体键盘；必要时可强制一种方式"
            value={inputModePreference}
            options={inputModePreferenceOptions}
            onValueChange={onInputModePreferenceChange}
          />
        </SettingsSection>
      ) : null}
      <SettingsSection title="高级诊断">
        <SettingsToggleItem
          icon={<Terminal className="size-4" aria-hidden="true" />}
          label="PTY 滚动追踪"
          detail="记录终端滚动和视口同步现场，方便复制诊断报告"
          checked={ptyScrollTraceEnabled}
          onCheckedChange={onPtyScrollTraceEnabledChange}
        />
        <SettingsToggleItem
          icon={<Activity className="size-4" aria-hidden="true" />}
          label="延迟监控"
          detail="显示可拖动的连接延迟浮窗"
          checked={latencyMonitorEnabled}
          onCheckedChange={onLatencyMonitorEnabledChange}
        />
      </SettingsSection>
      <SettingsSection title="关于">
        <SettingsMenuItem
          icon={<Server className="size-4" aria-hidden="true" />}
          label="版本"
          onClick={onOpenVersion}
        />
      </SettingsSection>
    </div>
  );
}

function CloudflareFileTransferSetting() {
  const enabled = useAppStore((s) => s.cloudflareFileTransferEnabled);
  const setEnabled = useAppStore((s) => s.setCloudflareFileTransferEnabled);
  const threshold = useAppStore((s) => s.fileTransferThresholdBytes);
  const setThreshold = useAppStore((s) => s.setFileTransferThresholdBytes);
  const thresholdId = useId();
  const thresholdPanelId = useId();

  return (
    <div>
      <SettingsToggleItem
        icon={<Cloud className="size-4" aria-hidden="true" />}
        label="基于 Cloudflare 的大文件传输优化"
        checked={enabled}
        controls={thresholdPanelId}
        onCheckedChange={setEnabled}
        labelAction={
          <SettingsHelp buttonLabel="了解 Cloudflare 文件传输优化" title="Cloudflare 文件传输说明">
            <p>
              在预览、上传或下载文件时可使用 Cloudflare Quick Tunnel 进行数据传输，能够节省 Relay
              服务器带宽并在某些时候提升传输速度。
            </p>
            <p>
              需要开发机上已预装 cloudflared 并能通过 HTTP/2 连接 Cloudflare，浏览器需能访问
              *.trycloudflare.com。
            </p>
          </SettingsHelp>
        }
      />
      <ExpandablePanel
        id={thresholdPanelId}
        open={enabled}
        className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 border-t border-border/70 py-3 pl-2 pr-3"
      >
        <div className="min-w-0 text-sm font-medium text-foreground">
          <label htmlFor={thresholdId}>传输优化阈值</label>
          <SettingsHelp buttonLabel="了解传输优化阈值" title="传输优化阈值说明">
            文件大小超过此阈值时启用优化。
          </SettingsHelp>
        </div>
        <div className="flex shrink-0 items-center gap-1 text-sm">
          <input
            id={thresholdId}
            type="number"
            min="0"
            step="any"
            inputMode="decimal"
            aria-label="传输优化阈值（MB）"
            defaultValue={threshold / BYTES_PER_MB}
            onChange={({ currentTarget }) => {
              if (currentTarget.validity.valid && currentTarget.value !== "") {
                setThreshold(Math.round(currentTarget.valueAsNumber * BYTES_PER_MB));
              }
            }}
            onBlur={({ currentTarget }) => {
              currentTarget.value = String(
                useAppStore.getState().fileTransferThresholdBytes / BYTES_PER_MB,
              );
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            className="h-9 w-14 rounded-md border border-border bg-background px-2 text-right tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-16"
          />
          <span aria-hidden="true" className="text-muted-foreground">
            MB
          </span>
        </div>
      </ExpandablePanel>
    </div>
  );
}

function SettingsHelp({
  buttonLabel,
  title,
  children,
}: {
  buttonLabel: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger
        aria-label={buttonLabel}
        className="group relative z-10 -mx-2 -my-3 inline-flex size-11 items-center justify-center align-middle text-muted-foreground transition-colors [-webkit-tap-highlight-color:transparent] hover:text-foreground focus-visible:outline-none data-[state=open]:text-foreground"
      >
        <Info
          aria-hidden="true"
          className="size-4 rounded-full group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-ring"
        />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        collisionPadding={12}
        aria-label={title}
        className="w-max max-w-[min(18rem,calc(100vw-1.5rem))] border-0 bg-foreground p-0 text-xs leading-relaxed text-background"
      >
        <div className="max-h-[var(--radix-popover-content-available-height)] space-y-2 overflow-y-auto px-2.5 py-1.5">
          {children}
        </div>
        <PopoverArrow className="fill-foreground" />
      </PopoverContent>
    </Popover>
  );
}

function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2" data-slot="settings-section">
      <h3 className="px-1 text-xs font-medium text-muted-foreground">{title}</h3>
      <div className="overflow-hidden rounded-lg border border-border bg-card/55 divide-y divide-border/70">
        {children}
      </div>
    </section>
  );
}

function SettingsSegmentedItem<TValue extends string>({
  icon,
  label,
  detail,
  value,
  options,
  onValueChange,
}: {
  icon: ReactNode;
  label: string;
  detail?: string;
  value: TValue;
  options: Array<{ value: TValue; label: string }>;
  onValueChange: (value: TValue) => void;
}) {
  const labelId = useId();
  const detailId = useId();

  return (
    <div
      className="flex w-full items-start gap-3 px-3 py-3 text-left"
      data-slot="settings-choice-item"
    >
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background/55 text-muted-foreground">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <div id={labelId} className="text-sm font-medium text-foreground">
          {label}
        </div>
        {detail ? (
          <div id={detailId} className="mt-1 text-xs text-muted-foreground">
            {detail}
          </div>
        ) : null}
        <div
          role="radiogroup"
          aria-labelledby={labelId}
          aria-describedby={detail ? detailId : undefined}
          className="mt-3 grid grid-cols-3 gap-1 rounded-md border border-border bg-muted/70 p-1"
          data-slot="settings-segmented-choice"
        >
          {options.map((option) => {
            const selected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                className={cn(
                  "min-w-0 whitespace-nowrap rounded px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:bg-background/55 hover:text-foreground",
                )}
                onClick={() => onValueChange(option.value)}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function RelayTokenPanel() {
  const inputId = useId();
  const errorId = useId();
  const [saved, setSaved] = useState(hasStoredRelayClientToken);
  const [tokenInput, setTokenInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const reconnect = () => {
    void reconnectRelayClient().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : "Relay 重连失败。");
    });
  };

  const saveToken = () => {
    const token = tokenInput.trim();
    if (!token) {
      setError("请输入 token。");
      return;
    }
    if (!persistRelayClientToken(token)) {
      const message = "Relay Token 保存失败，请检查浏览器存储权限。";
      setError(message);
      toast.error(message);
      return;
    }
    setTokenInput("");
    setSaved(true);
    setError(null);
    toast.success("Relay Token 已保存，正在重新连接");
    reconnect();
  };

  const clearToken = () => {
    clearRelayClientToken();
    if (hasStoredRelayClientToken()) {
      setError("Relay Token 清空失败，请检查浏览器存储权限。");
      return;
    }
    setTokenInput("");
    setSaved(false);
    setError(null);
    toast.success("Relay Token 已清空，正在重新连接");
    reconnect();
  };

  return (
    <form
      className={SETTINGS_SUBVIEW_BODY_CLASS}
      data-slot="settings-dialog-body"
      onSubmit={(event) => {
        event.preventDefault();
        saveToken();
      }}
    >
      <div className="rounded-md border border-border bg-card/70 p-3" data-slot="relay-token-card">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={inputId} className="text-sm font-medium text-foreground">
            Token
          </label>
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {tokenInput.trim() ? "待保存" : saved ? "已保存在此浏览器" : "未设置"}
          </span>
        </div>
        <input
          id={inputId}
          type="password"
          value={tokenInput}
          onChange={(event) => {
            setTokenInput(event.currentTarget.value);
            if (error) setError(null);
          }}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={error ? errorId : undefined}
          className="mt-2 h-10 w-full rounded-md border border-border bg-background px-3 font-mono text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/75"
        />
        {error ? (
          <p id={errorId} className="mt-2 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        {saved ? (
          <ClearCredentialDialog
            title="清空 Relay Token？"
            description="将删除此浏览器保存的 Token 并立即重连。如果服务器需要认证，你需要重新输入 Token。"
            onConfirm={clearToken}
          >
            <Button type="button" variant="outline">
              清空
            </Button>
          </ClearCredentialDialog>
        ) : null}
        <Button type="submit" disabled={!tokenInput.trim()}>
          保存
        </Button>
      </div>
    </form>
  );
}

function formatClientId(clientId: string): string {
  if (clientId.length <= 16) return clientId;
  return `${clientId.slice(0, 8)}...${clientId.slice(-4)}`;
}

function formatProxyName(proxyId: string, proxyNameById: Map<string, string>): string {
  const name = proxyNameById.get(proxyId)?.trim();
  return name || formatClientId(proxyId);
}

function summarizeRelayClient(client: RelayClientInfo): string {
  return formatClientDeviceLabel(client);
}

function connectedFor(connectedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - connectedAt) / 1000));
  return formatUptime(seconds);
}

function RelayClientDetailRow({
  label,
  value,
  title,
}: {
  label: string;
  value: string;
  title?: string;
}) {
  return (
    <div className="grid grid-cols-[3.75rem_minmax(0,1fr)] items-baseline gap-2 text-xs leading-5">
      <span className="shrink-0 text-muted-foreground/80">{label}</span>
      <span className="min-w-0 truncate text-muted-foreground" title={title ?? value}>
        {value}
      </span>
    </div>
  );
}

function RelayClientsPanel() {
  const proxies = useAppStore((s) => s.proxies);
  const [clients, setClients] = useState<RelayClientInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [kickingClientId, setKickingClientId] = useState<string | null>(null);
  const proxyNameById = useMemo(() => {
    return new Map(
      proxies
        .map((proxy) => [proxy.proxyId, proxy.name] as const)
        .filter((entry): entry is readonly [string, string] => typeof entry[1] === "string"),
    );
  }, [proxies]);

  const loadClients = useCallback(async () => {
    const relay = relayClientRef;
    if (!relay) {
      setClients([]);
      setError("Relay 未连接。");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setClients(await relay.requestRelayClients());
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取客户端列表失败。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadClients();
  }, [loadClients]);

  const kickClient = useCallback(async (clientId: string) => {
    const relay = relayClientRef;
    if (!relay) {
      setError("Relay 未连接。");
      return;
    }
    setKickingClientId(clientId);
    setError(null);
    try {
      const result = await relay.kickRelayClient(clientId);
      if (!result.success) {
        setError(result.error ?? "断开客户端失败。");
        return;
      }
      setClients((items) => items.filter((item) => item.clientId !== clientId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "断开客户端失败。");
    } finally {
      setKickingClientId(null);
    }
  }, []);

  return (
    <div className={SETTINGS_SUBVIEW_BODY_CLASS} data-slot="settings-dialog-body">
      <div className="flex min-h-9 items-center gap-2" data-slot="relay-clients-toolbar">
        <div className="text-sm font-medium text-foreground">
          {loading ? "正在读取客户端" : `${clients.length} 个在线客户端`}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="刷新客户端列表"
          title="刷新"
          onClick={() => void loadClients()}
          disabled={loading}
          data-slot="relay-clients-refresh"
        >
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" />
        </Button>
      </div>

      {error ? (
        <div className="rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      ) : null}

      {!loading && clients.length === 0 ? (
        <div className="rounded-md border border-border bg-card/70 px-3 py-6 text-center text-sm text-muted-foreground">
          当前没有在线客户端
        </div>
      ) : null}

      {clients.map((client) => {
        const isCurrent = client.current === true;
        const isKicking = kickingClientId === client.clientId;
        return (
          <div
            key={client.clientId}
            className="rounded-md border border-border bg-card/70 p-3"
            data-slot="relay-client-row"
            data-client-id={client.clientId}
            title={`客户端 ${client.clientId}`}
          >
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7.5rem] sm:items-start">
              <div className="min-w-0 space-y-1.5">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium leading-5 text-foreground">
                    {summarizeRelayClient(client)}
                  </div>
                </div>
                <div className="space-y-1">
                  <RelayClientDetailRow label="已连接" value={connectedFor(client.connectedAt)} />
                  {client.proxyId ? (
                    <RelayClientDetailRow
                      label="连接到"
                      value={formatProxyName(client.proxyId, proxyNameById)}
                      title={client.proxyId}
                    />
                  ) : null}
                  {client.remoteAddress ? (
                    <RelayClientDetailRow label="来源 IP" value={client.remoteAddress} />
                  ) : null}
                </div>
              </div>
              {isCurrent ? (
                <div
                  className="inline-flex h-9 w-full items-center justify-center rounded-md border border-primary/30 bg-primary/10 px-3 text-sm font-normal text-primary"
                  aria-label="当前设备"
                  data-slot="relay-client-current-indicator"
                >
                  当前设备
                </div>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-9 w-full justify-center"
                  disabled={isKicking}
                  onClick={() => void kickClient(client.clientId)}
                  data-slot="relay-client-action"
                >
                  <LogOut className="size-3.5" aria-hidden="true" />
                  {isKicking ? "断开中..." : "断开"}
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function SettingsToggleItem({
  icon,
  label,
  detail,
  labelAction,
  checked,
  controls,
  onCheckedChange,
}: {
  icon: ReactNode;
  label: string;
  detail?: string;
  labelAction?: ReactNode;
  checked: boolean;
  controls?: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  const labelId = useId();
  const detailId = useId();

  return (
    <div
      className="relative isolate flex w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-accent/55"
      data-slot="settings-toggle-item"
    >
      <div
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-md bg-background/55 transition-colors",
          checked ? "text-primary" : "text-muted-foreground",
        )}
      >
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-foreground">
          <span id={labelId}>{label}</span>
          {labelAction}
        </div>
        {detail && (
          <div id={detailId} className="mt-1 text-xs text-muted-foreground">
            {detail}
          </div>
        )}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-controls={controls}
        aria-labelledby={labelId}
        aria-describedby={detail ? detailId : undefined}
        onClick={() => onCheckedChange(!checked)}
        className="shrink-0 rounded-full after:absolute after:inset-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          className={cn(
            "relative block h-6 w-11 rounded-full border transition-colors",
            checked ? "border-primary/65 bg-primary/70" : "border-border bg-muted/50",
          )}
          aria-hidden="true"
          data-slot="settings-toggle-switch"
        >
          <span
            className={cn(
              "absolute left-[3px] top-1/2 size-4 -translate-y-1/2 rounded-full shadow-sm transition-transform",
              checked ? "translate-x-5 bg-primary-foreground" : "translate-x-0 bg-muted-foreground",
            )}
          />
        </span>
      </button>
    </div>
  );
}

function SettingsMenuItem({
  icon,
  label,
  detail,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  detail?: string;
  onClick: () => void;
}) {
  const labelId = useId();
  const detailId = useId();

  return (
    <button
      type="button"
      className="group flex w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onClick={onClick}
      aria-labelledby={labelId}
      aria-describedby={detail ? detailId : undefined}
      data-slot="settings-menu-item"
    >
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background/55 text-muted-foreground transition-colors group-hover:text-foreground">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <div id={labelId} className="text-sm font-medium text-foreground">
          {label}
        </div>
        {detail ? (
          <div id={detailId} className="mt-1 text-xs text-muted-foreground">
            {detail}
          </div>
        ) : null}
      </div>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  );
}

function VersionRow({
  icon,
  label,
  value,
  detail,
  muted = false,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  detail: string;
  muted?: boolean;
}) {
  return (
    <div className="flex gap-3 rounded-md border border-border bg-card/70 p-3">
      <div
        className={cn(
          "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border",
          muted
            ? "border-border text-muted-foreground"
            : "border-primary/35 bg-primary/10 text-primary",
        )}
      >
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-3">
          <div className="text-sm text-muted-foreground">{label}</div>
          <div className="min-w-0 truncate font-mono text-sm text-foreground">{value}</div>
        </div>
        <div className="mt-1 text-xs text-muted-foreground">{detail}</div>
      </div>
    </div>
  );
}
