import { useEffect, useId, useRef, useState, type Ref } from "react";
import { Check, ChevronDown, Play, RefreshCw, Save, Trash2 } from "lucide-react";
import {
  DOUBAO_DEFAULT_IDLE_TIMEOUT_MINUTES,
  DOUBAO_DEFAULT_SPEAKER,
  DOUBAO_DEFAULT_SPEECH_STYLE,
  getDoubaoSpeechStyles,
  resolveDoubaoSpeakerGender,
  voiceIdleTimeoutValues,
  voiceProviderValues,
  voiceSpeakerGenderValues,
  DOUBAO_OFFICIAL_VOICES,
  isDoubaoOfficialVoice,
  isValidDoubaoSpeaker,
  type VoiceConfigUpdate,
  type VoiceOption,
  type VoiceProviderConfig,
} from "@dev-anywhere/shared";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { ClearCredentialDialog } from "@/components/shell/clear-credential-dialog";
import { Button } from "@/components/ui/button";
import { ExpandablePanel } from "@/components/ui/expandable-panel";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { voiceAudioSession } from "@/voice/browser-audio-session";
import { PcmStreamPlayer } from "@/voice/pcm-stream-player";
import { voicePlaybackContext } from "@/voice/voice-playback-context";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";

const field =
  "min-h-11 w-full min-w-0 rounded-md border border-input bg-background px-3 text-base outline-none placeholder:text-foreground/80 placeholder:opacity-100 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 sm:min-h-10 sm:text-sm";
const selectTrigger =
  "min-h-11 w-full bg-background text-base shadow-none sm:min-h-10 sm:text-sm dark:bg-background dark:hover:bg-background";
const manualId = "manual/";
const unavailable = "暂时无法同步我的音色，仍可手动填写音色 ID。";
const providerLabels: Record<(typeof voiceProviderValues)[number], string> = {
  "volcengine-doubao": "火山引擎（豆包）",
};
const providerOptions = voiceProviderValues.map((value) => ({
  value,
  label: providerLabels[value],
}));
const idleTimeoutOptions = voiceIdleTimeoutValues.map((minutes) => ({
  minutes,
  label: minutes === 0 ? "关闭" : `${minutes} 分钟`,
  description:
    minutes === DOUBAO_DEFAULT_IDLE_TIMEOUT_MINUTES
      ? "默认"
      : minutes === 0
        ? "不自动退出"
        : undefined,
}));

type Mode = "loading" | "idle" | "saving" | "testing" | "playing";
type Feedback = { text: string; error?: boolean };

function CredentialField({
  label,
  value,
  placeholder,
  onChange,
  onClear,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange(value: string): void;
  onClear?: () => void;
}) {
  return (
    <div className="flex items-end gap-2">
      <label className="min-w-0 flex-1 text-sm font-medium">
        {label}
        <input
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          className={field + " mt-2"}
          value={value}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      {onClear && (
        <ClearCredentialDialog
          title={label === "Access Token" ? "清空语音凭证？" : "清空音色同步凭证？"}
          description={
            label === "Access Token"
              ? "保存后将移除已存的 AppID 和 Access Token。"
              : "保存后将移除已存的 AccessKey ID 和 SecretAccessKey。"
          }
          onConfirm={onClear}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={"清空 " + label}
            className="size-11 text-destructive sm:size-10"
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </ClearCredentialDialog>
      )}
    </div>
  );
}

export function VoiceSettingsPanel({ scrollRef }: { scrollRef?: Ref<HTMLDivElement> } = {}) {
  const [config, setConfig] = useState<VoiceProviderConfig>();
  const [draft, setDraft] = useState<VoiceConfigUpdate>({});
  const [mode, setMode] = useState<Mode>("loading");
  const [manual, setManual] = useState(false);
  const [custom, setCustom] = useState<VoiceOption[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [catalogNotice, setCatalogNotice] = useState("");
  const [testFeedback, setTestFeedback] = useState<Feedback>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [syncOpen, setSyncOpen] = useState(false);
  const syncPanelId = useId();
  const speakerLockLabelId = useId();
  const speakerLockEnabled = useVoicePilotStore((s) => s.speakerLockEnabled);
  const setSpeakerLockEnabled = useVoicePilotStore((s) => s.setSpeakerLockEnabled);
  const syncSectionRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const request = useRef(0);
  const stopPreview = useRef<(() => void) | null>(null);

  const appId = draft.appId ?? config?.appId ?? "";
  const ak = draft.openApiAccessKeyId ?? config?.openApiAccessKeyId ?? "";
  const speaker = draft.speaker ?? config?.speaker ?? DOUBAO_DEFAULT_SPEAKER;
  const speechStyle = draft.speechStyle ?? config?.speechStyle ?? DOUBAO_DEFAULT_SPEECH_STYLE;
  const idleTimeoutMinutes =
    draft.idleTimeoutMinutes ?? config?.idleTimeoutMinutes ?? DOUBAO_DEFAULT_IDLE_TIMEOUT_MINUTES;
  const speakerGender = draft.speakerGender ?? config?.speakerGender ?? "female";
  const effectiveGender = resolveDoubaoSpeakerGender(speaker.trim(), speakerGender);
  const speechStyles = getDoubaoSpeechStyles(effectiveGender);
  const selectedStyle = speechStyles.find((item) => item.value === speechStyle);
  const tokenSaved = config?.hasAccessToken && !draft.clearCredentials;
  const skSaved = config?.hasOpenApiSecretKey && !draft.clearOpenApiCredentials;
  const personal = [...custom];
  // Keep the current selection in sync with the submitted ID even if refreshing
  // fails, changes accounts or returns a list that no longer contains it.
  for (const id of [config?.speaker, manual ? undefined : speaker]) {
    if (id && !isDoubaoOfficialVoice(id) && !personal.some((v) => v.value === id)) {
      personal.push({ value: id, label: id, source: "custom" });
    }
  }
  const selectedVoice = manual
    ? undefined
    : [...personal, ...DOUBAO_OFFICIAL_VOICES].find((v) => v.value === speaker);
  const validSpeaker = isValidDoubaoSpeaker(speaker.trim());
  const busy = mode !== "idle";

  function edit(fields: VoiceConfigUpdate) {
    setFeedback(undefined);
    if (
      fields.appId !== undefined ||
      fields.accessToken !== undefined ||
      fields.speaker !== undefined ||
      fields.speechStyle !== undefined ||
      fields.speakerGender !== undefined ||
      fields.clearCredentials !== undefined
    ) {
      setTestFeedback(undefined);
    }
    setDraft((current) => ({ ...current, ...fields }));
  }

  function updateConfig(next: VoiceProviderConfig) {
    setConfig(next);
    useVoicePilotStore.getState().setConfigured(next.configured);
    setDraft({});
    setManual(false);
  }

  async function refresh(preview?: VoiceConfigUpdate) {
    const seq = ++request.current;
    setRefreshing(true);
    setCatalogNotice("");
    try {
      const result = await relayClientRef?.requestVoiceCapabilities(preview);
      if (!mounted.current || request.current !== seq) return;
      const list = result?.capabilities;
      const voices = list?.voices.filter((v) => v.source === "custom") ?? [];
      setCustom(voices);
      if (!list || list.customVoicesUnavailable) setCatalogNotice(unavailable);
      else if (preview)
        setCatalogNotice(
          voices.length ? `已同步 ${voices.length} 个自定义音色。` : "没有可用的复刻音色。",
        );
    } catch {
      if (mounted.current && request.current === seq) {
        setCustom([]);
        setCatalogNotice(unavailable);
      }
    } finally {
      if (mounted.current && request.current === seq) setRefreshing(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    let active = true;
    void (async () => {
      try {
        const result = await relayClientRef?.requestVoiceConfig();
        if (!active) return;
        if (!result?.config) throw new Error(result?.error || "未连接 Relay");
        updateConfig(result.config);
        if (
          result.config.openApiAccessKeyId &&
          result.config.hasOpenApiSecretKey &&
          result.config.appId
        ) {
          void refresh();
        }
      } catch {
        if (active) setFeedback({ error: true, text: "语音设置读取失败，请检查连接后重新打开。" });
      } finally {
        if (active) setMode("idle");
      }
    })();
    return () => {
      active = false;
      mounted.current = false;
      stopPreview.current?.();
    };
  }, []);

  function syncFields(): VoiceConfigUpdate {
    if (draft.clearOpenApiCredentials) return { clearOpenApiCredentials: true };
    return {
      ...(draft.openApiAccessKeyId !== undefined ? { openApiAccessKeyId: ak.trim() } : {}),
      ...(draft.openApiSecretKey?.trim()
        ? { openApiSecretKey: draft.openApiSecretKey.trim() }
        : {}),
    };
  }

  function voiceFields(): VoiceConfigUpdate {
    return {
      provider: "volcengine-doubao",
      speaker: speaker.trim(),
      speechStyle,
      speakerGender,
      ...(draft.clearCredentials
        ? { clearCredentials: true }
        : {
            ...(draft.appId !== undefined ? { appId: appId.trim() } : {}),
            ...(draft.accessToken?.trim() ? { accessToken: draft.accessToken.trim() } : {}),
          }),
    };
  }

  async function save() {
    if (busy || !config || !validSpeaker) return;
    setMode("saving");
    setFeedback(undefined);
    try {
      const result = await relayClientRef?.updateVoiceConfig({
        ...voiceFields(),
        ...syncFields(),
        ...(draft.idleTimeoutMinutes !== undefined ? { idleTimeoutMinutes } : {}),
      });
      if (!mounted.current) return;
      if (!result?.success || !result.config)
        throw new Error(result?.error || "保存失败，请检查连接");
      updateConfig(result.config);
      setFeedback({ text: "已保存" });
    } catch (error) {
      if (mounted.current)
        setFeedback({
          error: true,
          text: error instanceof Error ? error.message : "语音设置保存失败",
        });
    } finally {
      if (mounted.current) setMode("idle");
    }
  }

  async function test() {
    if (busy || !config || !validSpeaker) return;
    setMode("testing");
    setTestFeedback(undefined);
    try {
      const lease = voiceAudioSession.acquire("playback");
      stopPreview.current = () => {
        lease.release();
        stopPreview.current = null;
      };
      const [context, result] = await Promise.all([
        voicePlaybackContext.prepare(),
        relayClientRef?.testVoiceConfig(voiceFields()),
      ]);
      if (!mounted.current) return;
      if (!result?.success) throw new Error(result?.error || "语音测试失败，请检查配置");
      if (
        !result.audioBase64 ||
        result.audioSampleRate !== 24000 ||
        result.audioEncoding !== "pcm_s16le"
      ) {
        throw new Error("没有收到可播放的测试音频");
      }
      const audio = Uint8Array.from(atob(result.audioBase64), (char) => char.charCodeAt(0));
      if (!audio.length || audio.length % 2) throw new Error("测试音频格式无效");
      const player = new PcmStreamPlayer(context, result.audioSampleRate);
      const duration = player.enqueue(audio);
      setMode("playing");
      const timer = setTimeout(() => {
        stopPreview.current?.();
        setMode("idle");
        setTestFeedback({ text: "测试完成" });
      }, duration + 50);
      stopPreview.current = () => {
        clearTimeout(timer);
        player.stop();
        lease.release();
        stopPreview.current = null;
      };
    } catch (error) {
      if (!mounted.current) return;
      stopPreview.current?.();
      setMode("idle");
      setTestFeedback({
        error: true,
        text: error instanceof Error ? error.message : "播放测试音频失败",
      });
    }
  }

  function resetCatalog() {
    request.current++;
    setCustom([]);
    setCatalogNotice("");
    setRefreshing(false);
  }

  return (
    <form
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-slot="voice-settings-panel"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div
        className="flex min-h-0 flex-1 flex-col px-4 py-3 sm:px-5 sm:py-3.5"
        data-slot="voice-settings-body-frame"
      >
        <div
          ref={scrollRef}
          className="dev-render-scroll -my-1 -ml-1 min-h-0 flex-1 overflow-y-auto overscroll-contain py-1 pr-4 pl-1 sm:pr-1"
          data-slot="voice-settings-scroll"
        >
          <fieldset
            className="min-w-0 space-y-4"
            disabled={!config || busy}
            data-slot="voice-settings-fields"
          >
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="voice-provider" className="text-sm font-medium">
                  供应商
                </label>
                {config?.credentialsFromEnv && (
                  <span className="dev-voice-secondary text-xs">服务器已配置</span>
                )}
              </div>
              <Select
                value={config?.provider ?? voiceProviderValues[0]}
                disabled={!config || busy}
                onValueChange={(value) => {
                  const next = voiceProviderValues.find((item) => item === value);
                  if (next && next !== config?.provider) edit({ provider: next });
                }}
              >
                <SelectTrigger id="voice-provider" aria-label="供应商" className={selectTrigger}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {providerOptions.map(({ value, label }) => (
                    <SelectItem key={value} value={value} className="min-h-11 sm:min-h-9">
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <label className="block text-sm font-medium">
              AppID
              <input
                className={field + " mt-2"}
                value={appId}
                inputMode="numeric"
                autoCapitalize="off"
                spellCheck={false}
                onChange={(event) => {
                  resetCatalog();
                  edit({ appId: event.target.value, clearCredentials: false });
                }}
              />
            </label>
            <CredentialField
              label="Access Token"
              value={draft.accessToken ?? ""}
              placeholder={tokenSaved ? "••••••••" : ""}
              onChange={(value) => edit({ accessToken: value, clearCredentials: false })}
              onClear={
                tokenSaved || draft.accessToken
                  ? () => {
                      resetCatalog();
                      edit({ appId: "", accessToken: "", clearCredentials: true });
                    }
                  : undefined
              }
            />
            {draft.clearCredentials && (
              <p className="text-sm text-destructive">
                保存后清空语音凭证{config?.credentialsFromEnv && "，服务器环境变量仍会生效"}
              </p>
            )}
            <div data-slot="voice-settings-voice" className="space-y-2 pt-3">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="doubao-speaker" className="text-sm font-medium">
                  语音音色
                </label>
                <Button
                  variant="ghost"
                  type="button"
                  disabled={refreshing}
                  className="min-h-11 sm:min-h-9"
                  onClick={() => void refresh({ appId: appId.trim(), ...syncFields() })}
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={refreshing ? "motion-safe:animate-spin" : ""}
                  />
                  {refreshing ? "正在刷新" : "刷新音色"}
                </Button>
              </div>
              <Select
                value={manual ? manualId : speaker}
                disabled={!config || busy}
                onValueChange={(value) => {
                  if (!value) return;
                  setManual(value === manualId);
                  edit({
                    speaker:
                      value === manualId ? (isDoubaoOfficialVoice(speaker) ? "" : speaker) : value,
                  });
                }}
              >
                <SelectTrigger id="doubao-speaker" aria-label="语音音色" className={selectTrigger}>
                  <SelectValue>
                    {manual ? (
                      "手动填写音色 ID"
                    ) : (
                      <span className="flex min-w-0 items-center gap-2.5">
                        <span
                          className={cn("truncate", selectedVoice?.description && "min-w-[2em]")}
                        >
                          {selectedVoice?.label ?? speaker}
                        </span>
                        {selectedVoice?.description && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {selectedVoice.description}
                          </span>
                        )}
                      </span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent position="popper">
                  {personal.length > 0 && (
                    <>
                      <SelectGroup>
                        <SelectLabel>我的音色</SelectLabel>
                        {personal.map((v) => (
                          <SelectItem
                            key={v.value}
                            value={v.value}
                            description={v.description}
                            className="min-h-11 sm:min-h-9"
                          >
                            {v.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                      <SelectSeparator />
                    </>
                  )}
                  <SelectGroup>
                    <SelectLabel>官方音色</SelectLabel>
                    {DOUBAO_OFFICIAL_VOICES.map((v) => (
                      <SelectItem
                        key={v.value}
                        value={v.value}
                        description={v.description}
                        className="min-h-11 sm:min-h-9"
                      >
                        {v.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                  <SelectSeparator />
                  <SelectItem value={manualId} className="min-h-11 sm:min-h-9">
                    手动填写音色 ID
                  </SelectItem>
                </SelectContent>
              </Select>
              {manual && (
                <input
                  className={field}
                  aria-label="音色 ID"
                  value={speaker}
                  spellCheck={false}
                  autoCapitalize="off"
                  placeholder="S_… 或 ICL_…"
                  maxLength={128}
                  aria-invalid={!validSpeaker}
                  onChange={(event) => edit({ speaker: event.target.value })}
                />
              )}
              {manual && !validSpeaker && (
                <p className="text-sm text-destructive">
                  请输入有效的音色 ID，仅支持字母、数字和 . _ : -
                </p>
              )}
              {catalogNotice && (
                <p role="status" className="dev-voice-secondary text-sm">
                  {catalogNotice}
                </p>
              )}
              <div className="flex items-center justify-between gap-2 pt-2">
                <label htmlFor="doubao-speech-style" className="text-sm font-medium">
                  播报语气
                </label>
                {!isDoubaoOfficialVoice(speaker.trim()) && (
                  <div
                    role="group"
                    aria-label="复刻音色性别"
                    className="inline-flex rounded-full bg-muted p-0.5"
                  >
                    {voiceSpeakerGenderValues.map((gender) => (
                      <button
                        key={gender}
                        type="button"
                        aria-pressed={speakerGender === gender}
                        className="min-h-8 rounded-full px-3 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
                        onClick={() => edit({ speakerGender: gender })}
                      >
                        {gender === "female" ? "女声" : "男声"}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <Select
                value={speechStyle}
                disabled={!config || busy}
                onValueChange={(value) => {
                  const item = speechStyles.find((style) => style.value === value);
                  if (item) edit({ speechStyle: item.value });
                }}
              >
                <SelectTrigger
                  id="doubao-speech-style"
                  aria-label="播报语气"
                  className={selectTrigger}
                >
                  <SelectValue>{selectedStyle?.label}</SelectValue>
                </SelectTrigger>
                <SelectContent position="popper">
                  {speechStyles.map((item) => (
                    <SelectItem key={item.value} value={item.value} className="min-h-11 sm:min-h-9">
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div
                className="flex flex-wrap items-center gap-3 pt-1"
                data-slot="voice-settings-test-row"
              >
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 shrink-0 sm:min-h-10"
                  disabled={
                    !validSpeaker || !appId.trim() || !(tokenSaved || draft.accessToken?.trim())
                  }
                  onClick={() => void test()}
                >
                  <Play aria-hidden="true" />
                  测试
                </Button>
                {(mode === "testing" || mode === "playing") && (
                  <span role="status" className="dev-voice-secondary text-sm">
                    {mode === "testing" ? "正在生成测试音频…" : "正在播放测试音频"}
                  </span>
                )}
                {mode === "idle" && testFeedback && (
                  <p
                    role={testFeedback.error ? "alert" : "status"}
                    className={cn(
                      "flex min-w-0 items-center gap-1 text-sm",
                      testFeedback.error ? "text-destructive" : "dev-voice-secondary",
                    )}
                  >
                    {!testFeedback.error && (
                      <Check className="size-4 shrink-0" aria-hidden="true" />
                    )}
                    <span className="break-words">{testFeedback.text}</span>
                  </p>
                )}
              </div>
            </div>
            <div className="space-y-2 pt-3">
              <label htmlFor="voice-idle-timeout" className="block text-sm font-medium">
                无语音自动退出
              </label>
              <Select
                value={String(idleTimeoutMinutes)}
                disabled={!config || busy}
                onValueChange={(value) => {
                  const option = idleTimeoutOptions.find(
                    ({ minutes }) => String(minutes) === value,
                  );
                  if (option) edit({ idleTimeoutMinutes: option.minutes });
                }}
              >
                <SelectTrigger
                  id="voice-idle-timeout"
                  aria-label="无语音自动退出"
                  className={selectTrigger}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {idleTimeoutOptions.map(({ minutes, label, description }) => (
                    <SelectItem
                      key={minutes}
                      value={String(minutes)}
                      description={description}
                      className="min-h-11 sm:min-h-9"
                    >
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="dev-voice-secondary text-xs leading-relaxed">
                连续未识别到语音超过设定时长后自动退出；Agent 执行与播报期间不计时
              </p>
            </div>
            <div className="relative flex min-h-11 items-center justify-between gap-3 pt-2">
              <span id={speakerLockLabelId} className="text-sm font-medium">
                仅响应主说话人
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={speakerLockEnabled}
                aria-labelledby={speakerLockLabelId}
                data-slot="voice-settings-speaker-lock"
                onClick={() => setSpeakerLockEnabled(!speakerLockEnabled)}
                className="shrink-0 rounded-full after:absolute after:inset-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  className={cn(
                    "relative block h-6 w-11 rounded-full border transition-colors",
                    speakerLockEnabled
                      ? "border-primary/65 bg-primary/70"
                      : "border-border bg-muted/50",
                  )}
                  aria-hidden="true"
                >
                  <span
                    className={cn(
                      "absolute left-[3px] top-1/2 size-4 -translate-y-1/2 rounded-full shadow-sm transition-transform",
                      speakerLockEnabled
                        ? "translate-x-5 bg-primary-foreground"
                        : "translate-x-0 bg-muted-foreground",
                    )}
                  />
                </span>
              </button>
            </div>
            <div ref={syncSectionRef} className="pt-2 text-sm">
              <button
                type="button"
                aria-expanded={syncOpen}
                aria-controls={syncPanelId}
                data-slot="voice-settings-sync-toggle"
                onClick={() => {
                  const next = !syncOpen;
                  setSyncOpen(next);
                  if (next && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
                    requestAnimationFrame(() => {
                      syncSectionRef.current?.scrollIntoView?.({ block: "nearest" });
                    });
                  }
                }}
                className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>同步我的复刻音色（可选）</span>
                <ChevronDown
                  className={cn(
                    "size-4 shrink-0 transition-transform duration-[220ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                    syncOpen && "rotate-180",
                  )}
                  aria-hidden="true"
                />
              </button>
              <ExpandablePanel
                id={syncPanelId}
                open={syncOpen}
                onEscape={() => setSyncOpen(false)}
                onExpanded={() => {
                  syncSectionRef.current?.scrollIntoView?.({
                    behavior: "smooth",
                    block: "nearest",
                  });
                }}
                className="-mx-1 space-y-4 px-1 pt-1.5 pb-2"
              >
                <p className="dev-voice-secondary leading-relaxed">
                  填写火山引擎 API 访问密钥后，点击「刷新音色」即可自动同步声音复刻列表。
                </p>
                {config?.openApiFromEnv && (
                  <p className="dev-voice-secondary">同步凭证来自服务器环境变量</p>
                )}
                <label className="block font-medium">
                  AccessKey ID
                  <input
                    className={field + " mt-2"}
                    value={ak}
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder="AKLT…"
                    onChange={(event) => {
                      resetCatalog();
                      edit({
                        openApiAccessKeyId: event.target.value,
                        clearOpenApiCredentials: false,
                      });
                    }}
                  />
                </label>
                <CredentialField
                  label="SecretAccessKey"
                  value={draft.openApiSecretKey ?? ""}
                  placeholder={skSaved ? "••••••••" : ""}
                  onChange={(value) => {
                    resetCatalog();
                    edit({ openApiSecretKey: value, clearOpenApiCredentials: false });
                  }}
                  onClear={
                    skSaved || draft.openApiSecretKey || ak
                      ? () => {
                          resetCatalog();
                          edit({
                            clearOpenApiCredentials: true,
                            openApiAccessKeyId: "",
                            openApiSecretKey: "",
                          });
                        }
                      : undefined
                  }
                />
                {draft.clearOpenApiCredentials && (
                  <p className="text-destructive">
                    保存后清空音色同步凭证{config?.openApiFromEnv && "，服务器环境变量仍会生效"}
                  </p>
                )}
              </ExpandablePanel>
            </div>
          </fieldset>
        </div>
      </div>
      <div className="px-4 pb-3.5 pt-0 sm:px-5" data-slot="voice-settings-footer">
        <div className="mr-4 border-t border-border/70" data-slot="voice-settings-footer-divider" />
        <div className="mr-4 mt-3 flex items-center justify-end gap-3">
          {mode === "loading" && (
            <span role="status" className="text-sm">
              读取设置中…
            </span>
          )}
          {feedback && (
            <p
              role={feedback.error ? "alert" : "status"}
              className={
                "flex min-w-0 items-center gap-1 text-sm " +
                (feedback.error ? "text-destructive" : "dev-voice-secondary")
              }
            >
              {!feedback.error && <Check className="size-4" aria-hidden="true" />}
              {feedback.text}
            </p>
          )}
          <Button
            type="submit"
            className="min-h-11 sm:min-h-10"
            disabled={!config || busy || !validSpeaker}
          >
            <Save aria-hidden="true" />
            {mode === "saving" ? "保存中…" : "保存"}
          </Button>
        </div>
      </div>
    </form>
  );
}
