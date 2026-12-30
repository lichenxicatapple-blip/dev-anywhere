import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Activity,
  ArrowLeft,
  AudioLines,
  BellRing,
  ChevronRight,
  Keyboard,
  Monitor,
  MonitorSmartphone,
  Server,
  SunMoon,
  Terminal,
} from "lucide-react";
import packageInfo from "../../../package.json" with { type: "json" };
import { useAppStore, type InputModePreference } from "@/stores/app-store";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/toast";
import { AuthorizedDevicesPanel } from "@/components/shell/authorized-devices-panel";
import { VoiceSettingsPanel } from "@/components/shell/voice-settings-panel";
import { describeCurrentClientDevice } from "@/lib/client-device";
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

type SettingsView = "menu" | "version" | "voice" | "devices";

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
  if (view === "devices") return "已授权设备";
  return "设置 Voice Pilot";
}

function settingsViewDescription(view: SettingsView): string {
  if (view === "version") return "Web 与 Relay 服务器版本";
  if (view === "devices") return "管理开发机和浏览器的访问权限";
  return "设置豆包实时语音和音色";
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
  const [view, setView] = useState<SettingsView>("menu");
  const [previousOpen, setPreviousOpen] = useState(open);
  const [relayHealth, setRelayHealth] = useState<RelayHealthState>({ kind: "idle" });
  const dialogSurfaceRef = useRef<HTMLDivElement>(null);
  const voiceScrollRef = useRef<HTMLDivElement>(null);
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
                <div
                  className={cn(
                    "min-w-0 space-y-1.5 pt-0.5 text-left",
                    (view === "voice" || view === "devices") && "self-center",
                  )}
                >
                  <DialogTitle>{settingsViewTitle(view)}</DialogTitle>
                  <DialogDescription
                    className={cn(
                      "max-w-[28rem] leading-5",
                      (view === "voice" || view === "devices") && "sr-only",
                    )}
                  >
                    {settingsViewDescription(view)}
                  </DialogDescription>
                </div>
              </div>
              {view === "voice" ? (
                <div
                  className="mr-4 mt-2 border-t border-border/70"
                  data-slot="voice-settings-header-divider"
                />
              ) : null}
            </>
          ) : (
            <>
              <DialogTitle>设置</DialogTitle>
              <DialogDescription>连接、外观、通知和高级诊断选项</DialogDescription>
            </>
          )}
        </DialogHeader>

        {view === "version" ? (
          <SettingsVersionView
            relayVersion={relayVersion}
            relayDetail={relayDetail}
            relayMuted={relayHealth.kind === "error"}
          />
        ) : view === "devices" ? (
          <div className={SETTINGS_SUBVIEW_BODY_CLASS} data-slot="settings-dialog-body">
            <AuthorizedDevicesPanel />
          </div>
        ) : view === "voice" ? (
          <VoiceSettingsPanel scrollRef={voiceScrollRef} />
        ) : (
          <SettingsMainView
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
            onOpenDevices={() => setView("devices")}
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
  onOpenDevices,
  onOpenVersion,
}: {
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
  onOpenDevices: () => void;
  onOpenVersion: () => void;
}) {
  return (
    <div
      className="dev-render-scroll min-h-0 space-y-4 overflow-y-auto overscroll-contain pr-4 sm:pr-1"
      data-slot="settings-dialog-body"
    >
      <SettingsSection title="服务">
        <SettingsMenuItem
          icon={<MonitorSmartphone className="size-4" aria-hidden="true" />}
          label="已授权设备"
          onClick={onOpenDevices}
        />
        <SettingsMenuItem
          icon={<AudioLines className="size-4" aria-hidden="true" />}
          label="Voice Pilot"
          detail="用语音输入、听取回复和处理审批"
          onClick={onOpenVoice}
        />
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
  const inline = !detail;

  const radioGroup = (
    <div
      role="radiogroup"
      aria-labelledby={labelId}
      aria-describedby={detail ? detailId : undefined}
      className={cn(
        "rounded-md border border-border bg-muted/70",
        inline
          ? "inline-flex shrink-0 items-center gap-0.5 p-0.5"
          : "mt-3 grid grid-cols-3 gap-1 p-1",
      )}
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
              "min-w-0 whitespace-nowrap rounded text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              inline ? "px-2.5 py-1" : "px-2 py-1.5",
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
  );

  return (
    <div
      className={cn(
        "flex w-full gap-3 px-3 text-left",
        inline ? "items-center py-2.5" : "items-start py-3",
      )}
      data-slot="settings-choice-item"
    >
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background/55 text-muted-foreground">
        {icon}
      </div>
      {inline ? (
        <>
          <div id={labelId} className="min-w-0 flex-1 text-sm font-medium text-foreground">
            {label}
          </div>
          {radioGroup}
        </>
      ) : (
        <div className="min-w-0 flex-1">
          <div id={labelId} className="text-sm font-medium text-foreground">
            {label}
          </div>
          <div id={detailId} className="mt-1 text-xs text-muted-foreground">
            {detail}
          </div>
          {radioGroup}
        </div>
      )}
    </div>
  );
}

function SettingsToggleItem({
  icon,
  label,
  detail,
  checked,
  onCheckedChange,
}: {
  icon: ReactNode;
  label: string;
  detail?: string;
  checked: boolean;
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
        <div id={labelId} className="text-sm font-medium text-foreground">
          {label}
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
