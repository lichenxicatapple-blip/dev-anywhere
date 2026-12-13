import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import type {
  VoiceCapabilities,
  VoiceConfigUpdate,
  VoiceOption,
  VoiceProviderConfig,
} from "@dev-anywhere/shared";
import {
  createBundledBailianVoiceCapabilities,
  QWEN_TTS_PLUS,
  QWEN_TTS_DEFAULT_VOICE,
  isQwenPlusCustomVoice,
} from "@dev-anywhere/shared";
import {
  Check,
  ChevronDown,
  KeyRound,
  Play,
  RefreshCw,
  Save as SaveIcon,
  Trash2,
} from "lucide-react";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { ClearCredentialDialog } from "@/components/shell/clear-credential-dialog";
import { SpeakerOptions } from "@/components/chat/speaker-options";
import { Button } from "@/components/ui/button";
import { voiceAudioSession, type VoiceAudioSessionLease } from "@/voice/browser-audio-session";
import { PcmStreamPlayer } from "@/voice/pcm-stream-player";

type SaveState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "saving" }
  | { kind: "testing" }
  | { kind: "playingTest"; transcript?: string }
  | { kind: "testPassed"; transcript?: string }
  | { kind: "saved" }
  | { kind: "error"; message: string; source?: "test" };

const DEFAULT_CONFIG: VoiceProviderConfig = {
  provider: "aliyun-bailian",
  configured: false,
  region: "cn",
  asrModel: "qwen3-asr-flash-realtime",
  ttsModel: QWEN_TTS_PLUS,
  ttsVoice: QWEN_TTS_DEFAULT_VOICE,
  turnIdleSeconds: 3,
};

const inputClassName =
  "min-h-11 min-w-0 rounded-md border border-border bg-input px-3 text-base outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring md:h-9 md:min-h-0 md:text-sm";
const MIN_TEST_PLAYBACK_MS = 800;
const MIN_SAVE_PENDING_MS = 300;
const SAVE_SUCCESS_HOLD_MS = 1600;

interface PreparedTestPlayback {
  context: AudioContext;
  ready: Promise<void>;
}

type AudioContextConstructor = new (options?: AudioContextOptions) => AudioContext;

interface ChoiceOption {
  value: string;
  label: string;
  group?: string;
}

function FieldBlock({
  label,
  children,
  help,
}: {
  label: ReactNode;
  children: ReactNode;
  help?: string | null;
}) {
  return (
    <div className="block min-w-0">
      <span className="block text-sm font-medium text-foreground/80">{label}</span>
      <div className="mt-2 min-w-0">{children}</div>
      {help ? (
        <span className="mt-2 block text-xs leading-relaxed text-muted-foreground">{help}</span>
      ) : null}
    </div>
  );
}

function ChoiceField({
  label,
  value,
  options,
  disabled,
  onChange,
  action,
  placeholder = "请选择",
  help,
}: {
  label: string;
  value: string;
  options: ChoiceOption[];
  disabled: boolean;
  onChange: (value: string) => void;
  action?: ReactNode;
  placeholder?: string;
  help?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open) listRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  const labelId = useId();
  const selected = options.find((option) => option.value === value);
  const selectedLabel = selected?.label ?? (value ? value : placeholder);
  const selectedHasDetail = Boolean(splitOptionLabel(selectedLabel).detail);

  return (
    <div
      className="min-w-0"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false);
        }
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <div id={labelId} className="text-sm font-medium text-foreground/80">
          {label}
        </div>
        {action}
      </div>
      <button
        type="button"
        aria-labelledby={labelId}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled || options.length === 0}
        className={`mt-2 flex w-full min-w-0 items-center justify-between gap-3 rounded-md border border-border bg-input px-3 text-left outline-none transition-colors hover:border-primary/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 ${selectedHasDetail ? "min-h-[60px] py-2" : "min-h-11"}`}
        onClick={() => setOpen((current) => !current)}
        data-slot="voice-settings-choice-trigger"
      >
        <ChoiceLabel label={selectedLabel} muted={!selected && !value} />
        <ChevronDown
          className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden="true"
        />
      </button>
      {open ? (
        <div
          ref={listRef}
          role="listbox"
          aria-labelledby={labelId}
          className="mt-2 max-h-[clamp(10rem,45dvh,24rem)] scroll-mb-3 overflow-y-auto rounded-md border border-border/80 bg-popover p-1 shadow-sm"
        >
          {options.map((option, index) => {
            const active = option.value === value;
            return (
              <Fragment key={option.value}>
                {option.group && options[index - 1]?.group !== option.group && (
                  <div
                    role="presentation"
                    className="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground"
                  >
                    {option.group}
                  </div>
                )}
                <button
                  type="button"
                  role="option"
                  aria-label={option.label}
                  aria-selected={active}
                  className="flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-2.5 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
                  onClick={() => {
                    onChange(option.value);
                    setOpen(false);
                  }}
                >
                  <ChoiceLabel label={option.label} />
                  {active && <Check className="size-4 shrink-0 text-primary" aria-hidden="true" />}
                </button>
              </Fragment>
            );
          })}
        </div>
      ) : null}
      {help ? (
        <div className="mt-2 text-xs leading-relaxed text-muted-foreground">{help}</div>
      ) : null}
    </div>
  );
}

function ChoiceLabel({ label, muted = false }: { label: string; muted?: boolean }) {
  const parts = splitOptionLabel(label);
  return (
    <span className="min-w-0 flex-1">
      <span
        className={`block truncate text-base leading-6 md:text-sm ${muted ? "text-muted-foreground" : "text-foreground"}`}
      >
        {parts.title}
      </span>
      {parts.detail ? (
        <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">
          {parts.detail}
        </span>
      ) : null}
    </span>
  );
}

export function VoiceSettingsPanel({ scrollRef }: { scrollRef?: Ref<HTMLDivElement> } = {}) {
  const [recording, setRecording] = useState(false);
  const [savedRegion, setSavedRegion] = useState(DEFAULT_CONFIG.region);
  const [config, setConfig] = useState<VoiceProviderConfig>(DEFAULT_CONFIG);
  const [turnIdleSecondsInput, setTurnIdleSecondsInput] = useState(
    String(DEFAULT_CONFIG.turnIdleSeconds),
  );
  const [capabilities, setCapabilities] = useState<VoiceCapabilities>(() =>
    createBundledBailianVoiceCapabilities(),
  );
  const [catalogRequest, setCatalogRequest] = useState<{ apiKey?: string }>({});
  const [loadingVoices, setLoadingVoices] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const keyStatusId = useId();
  const [clearApiKey, setClearApiKey] = useState(false);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [state, setState] = useState<SaveState>({ kind: "idle" });
  const testAudioContextRef = useRef<AudioContext | null>(null);
  const testAudioSessionLeaseRef = useRef<VoiceAudioSessionLease | null>(null);
  const testPlayerRef = useRef<PcmStreamPlayer | null>(null);
  const testPlaybackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(false);

  useEffect(() => {
    const relay = relayClientRef;
    if (!relay) {
      setState({ kind: "error", message: "请先连接 Relay 服务器" });
      return;
    }
    let cancelled = false;
    setState({ kind: "loading" });
    void relay
      .requestVoiceConfig()
      .then((result) => {
        if (cancelled) return;
        if (result.error || !result.config) {
          setState({ kind: "error", message: result.error ?? "读取语音设置失败" });
          return;
        }
        setConfig(result.config);
        setSavedRegion(result.config.region);
        setTurnIdleSecondsInput(String(result.config.turnIdleSeconds));
        setApiKey("");
        setClearApiKey(false);
        setConfigLoaded(true);
        setState({ kind: "idle" });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({
          kind: "error",
          message: err instanceof Error ? err.message : "读取语音设置失败",
        });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const relay = relayClientRef;
    if (!relay || !configLoaded) return;
    let cancelled = false;
    setLoadingVoices(true);
    const fallback = () => {
      if (cancelled) return;
      setCapabilities({
        ...createBundledBailianVoiceCapabilities(),
        customVoicesUnavailable: true,
      });
    };
    void relay
      .requestVoiceCapabilities({ region: config.region, ...catalogRequest })
      .then((result) => {
        if (cancelled) return;
        if (result.error || !result.capabilities) fallback();
        else setCapabilities(result.capabilities);
      })
      .catch(fallback)
      .finally(() => {
        if (!cancelled) setLoadingVoices(false);
      });
    return () => {
      cancelled = true;
    };
  }, [config.region, configLoaded, catalogRequest]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopTestPlayback();
      clearSaveFeedbackTimer();
    };
  }, []);

  const statusText = useMemo<string | null>(() => {
    if (state.kind === "loading") return "读取中...";
    if (state.kind === "saving") return "保存中...";
    if (state.kind === "testing") return "正在测试语音合成";
    if (state.kind === "playingTest") return "正在播放测试音频";
    if (state.kind === "testPassed") return "测试通过";
    if (state.kind === "saved") return "已保存";
    if (state.kind === "error") return state.message;
    return null;
  }, [state]);

  const busy =
    state.kind === "saving" ||
    state.kind === "loading" ||
    state.kind === "testing" ||
    state.kind === "playingTest";
  const hasSavedApiKey = config.configured && !config.apiKeyFromEnv;
  const keyChanged = apiKey.trim() !== (catalogRequest.apiKey ?? "");
  const hideAccountVoices =
    clearApiKey || (keyChanged && (config.configured || Boolean(catalogRequest.apiKey)));
  const compatibleTtsVoices = useMemo(() => {
    const voices = capabilities.ttsVoices.filter(
      (voice) =>
        voice.model === config.ttsModel && !(hideAccountVoices && voice.source === "custom"),
    );
    if (
      !hideAccountVoices &&
      capabilities.customVoicesUnavailable &&
      config.ttsModel === QWEN_TTS_PLUS &&
      isQwenPlusCustomVoice(config.ttsVoice) &&
      !voices.some((v) => v.value === config.ttsVoice)
    ) {
      voices.push({
        value: config.ttsVoice,
        label: "已选音色 · 暂未验证",
        source: "custom",
        model: config.ttsModel,
      });
    }
    return voices;
  }, [capabilities, config.ttsModel, config.ttsVoice, hideAccountVoices]);
  const ttsVoice =
    clearApiKey && isQwenPlusCustomVoice(config.ttsVoice)
      ? QWEN_TTS_DEFAULT_VOICE
      : config.ttsVoice;
  const selectedTtsVoice = compatibleTtsVoices.some((voice) => voice.value === ttsVoice)
    ? ttsVoice
    : "";
  const voiceCompatibilityMessage =
    compatibleTtsVoices.length === 0
      ? "当前模型暂无可用音色"
      : selectedTtsVoice
        ? null
        : "当前音色不可用，请检查地域和密钥，或选择其他音色";
  const parsedTurnIdleSeconds = useMemo(
    () => parsePositiveInteger(turnIdleSecondsInput),
    [turnIdleSecondsInput],
  );
  const turnIdleSecondsMessage = parsedTurnIdleSeconds ? null : "请输入正整数秒数";
  const validationMessage = voiceCompatibilityMessage ?? turnIdleSecondsMessage;
  const actionDisabled = busy || recording || Boolean(validationMessage);
  const regionOptions: ChoiceOption[] = useMemo(
    () => [
      { value: "cn", label: "中国大陆" },
      { value: "intl", label: "国际" },
    ],
    [],
  );
  const asrOptions = useMemo(
    () => voiceOptionsWithCurrent(capabilities.asrModels, config.asrModel),
    [capabilities.asrModels, config.asrModel],
  );
  const ttsVoiceOptions = useMemo(
    () =>
      [...compatibleTtsVoices]
        .sort((a, b) => Number(a.source === "official") - Number(b.source === "official"))
        .map((voice) => ({
          value: voice.value,
          label: voiceOptionLabel(voice),
          group: voice.source === "custom" ? "我的音色" : "系统音色",
        })),
    [compatibleTtsVoices],
  );

  function keyStatus(): string | null {
    if (!configLoaded) return state.kind === "error" ? "读取失败" : "读取中";
    if (clearApiKey) return "待清空";
    if (apiKey.trim()) return "待保存";
    if (config.apiKeyFromEnv) return "来自环境变量";
    return config.configured ? null : "未设置";
  }

  function voiceHelp(): string | null {
    if (clearApiKey) return null;
    if (loadingVoices) return null;
    if (keyChanged) {
      return "点击“刷新音色”查看此密钥下已创建的音色。";
    }
    if (capabilities.customVoicesUnavailable) {
      return "未能读取我的音色，请检查密钥和地域后刷新。系统音色仍可选择。";
    }
    if (voiceCompatibilityMessage) return voiceCompatibilityMessage;
    if (!config.configured && !catalogRequest.apiKey) {
      return "填写 API Key 后刷新，即可查看已创建的音色。";
    }
    return null;
  }

  function buildVoiceConfigUpdate(): VoiceConfigUpdate {
    return {
      ...(clearApiKey ? { clearApiKey: true } : {}),
      ...(!clearApiKey && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      region: config.region,
      asrModel: config.asrModel.trim(),
      ttsModel: config.ttsModel.trim(),
      ttsVoice: ttsVoice.trim(),
      turnIdleSeconds: parsedTurnIdleSeconds ?? DEFAULT_CONFIG.turnIdleSeconds,
    };
  }

  async function handleSave() {
    if (busy) return;
    if (validationMessage) {
      setState({ kind: "error", message: validationMessage });
      return;
    }
    const relay = relayClientRef;
    if (!relay) {
      setState({ kind: "error", message: "请先连接 Relay 服务器" });
      return;
    }
    const update = buildVoiceConfigUpdate();
    clearSaveFeedbackTimer();
    setState({ kind: "saving" });
    const saveStartedAt = performance.now();
    try {
      const result = await relay.updateVoiceConfig(update);
      if (!mountedRef.current) return;
      const elapsedMs = performance.now() - saveStartedAt;
      if (elapsedMs < MIN_SAVE_PENDING_MS) {
        await sleep(MIN_SAVE_PENDING_MS - elapsedMs);
      }
      if (!mountedRef.current) return;
      if (!result.success || result.error || !result.config) {
        setState({ kind: "error", message: result.error ?? "保存语音设置失败" });
        return;
      }
      setConfig(result.config);
      setSavedRegion(result.config.region);
      setTurnIdleSecondsInput(String(result.config.turnIdleSeconds));
      setApiKey("");
      setClearApiKey(false);
      setState({ kind: "saved" });
      saveFeedbackTimerRef.current = setTimeout(() => {
        saveFeedbackTimerRef.current = null;
        setState((current) => (current.kind === "saved" ? { kind: "idle" } : current));
      }, SAVE_SUCCESS_HOLD_MS);
      setCatalogRequest({});
    } catch (err) {
      if (!mountedRef.current) return;
      setState({ kind: "error", message: err instanceof Error ? err.message : "保存语音设置失败" });
    }
  }

  async function handleTest() {
    if (busy) return;
    if (validationMessage) {
      setState({ kind: "error", source: "test", message: validationMessage });
      return;
    }
    const relay = relayClientRef;
    if (!relay) {
      setState({ kind: "error", source: "test", message: "请先连接 Relay 服务器" });
      return;
    }
    let playback: PreparedTestPlayback;
    try {
      playback = prepareTestPlayback();
    } catch (err) {
      setState({ kind: "error", source: "test", message: audioPlaybackErrorMessage(err) });
      return;
    }
    setState({ kind: "testing" });
    try {
      const [result] = await Promise.all([
        relay.testVoiceConfig(buildVoiceConfigUpdate()),
        playback.ready,
      ]);
      if (!result.success || result.error) {
        stopTestPlayback();
        setState({ kind: "error", source: "test", message: result.error ?? "语音配置测试失败" });
        return;
      }
      const playbackMs = await playTestAudio(result, playback.context);
      setState({ kind: "playingTest", transcript: result.transcript });
      testPlaybackTimerRef.current = setTimeout(() => {
        testPlaybackTimerRef.current = null;
        stopTestPlayback();
        setState({ kind: "testPassed", transcript: result.transcript });
      }, playbackMs);
    } catch (err) {
      stopTestPlayback();
      setState({ kind: "error", source: "test", message: audioPlaybackErrorMessage(err) });
    }
  }

  function prepareTestPlayback(): PreparedTestPlayback {
    stopTestPlayback();
    const audioSessionLease = voiceAudioSession.acquire("playback");
    testAudioSessionLeaseRef.current = audioSessionLease;
    try {
      const context = createAudioContext();
      testAudioContextRef.current = context;
      return {
        context,
        // Safari requires resume in the original user-activation task, before
        // the Relay request has been awaited.
        ready: ensureAudioContextRunning(context),
      };
    } catch (error) {
      audioSessionLease.release();
      testAudioSessionLeaseRef.current = null;
      throw error;
    }
  }

  function stopTestPlayback(): void {
    if (testPlaybackTimerRef.current) {
      clearTimeout(testPlaybackTimerRef.current);
      testPlaybackTimerRef.current = null;
    }
    testPlayerRef.current?.stop();
    testPlayerRef.current = null;
    void testAudioContextRef.current?.close();
    testAudioContextRef.current = null;
    testAudioSessionLeaseRef.current?.release();
    testAudioSessionLeaseRef.current = null;
  }

  function clearSaveFeedbackTimer(): void {
    if (!saveFeedbackTimerRef.current) return;
    clearTimeout(saveFeedbackTimerRef.current);
    saveFeedbackTimerRef.current = null;
  }

  async function playTestAudio(
    result: {
      audioBase64?: string;
      audioSampleRate?: number;
      audioEncoding?: string;
    },
    context: AudioContext,
  ): Promise<number> {
    if (!result.audioBase64) {
      throw new Error("语音测试未返回可播放音频");
    }
    if (result.audioEncoding && result.audioEncoding !== "pcm_s16le") {
      throw new Error("测试音频格式暂不支持");
    }
    const sampleRate = result.audioSampleRate ?? 24000;
    const audio = decodeBase64Audio(result.audioBase64);
    if (audio.byteLength === 0 || audio.byteLength % 2 !== 0) {
      throw new Error("测试音频数据无效");
    }
    await ensureAudioContextRunning(context);
    const player = new PcmStreamPlayer(context, sampleRate);
    testPlayerRef.current = player;
    player.enqueue(audio);
    const durationMs = Math.ceil((audio.byteLength / 2 / sampleRate) * 1000);
    return Math.max(MIN_TEST_PLAYBACK_MS, durationMs);
  }

  const testFeedback =
    state.kind === "testing" ||
    state.kind === "playingTest" ||
    state.kind === "testPassed" ||
    (state.kind === "error" && state.source === "test");
  function clearTestFeedback() {
    if (testFeedback && !busy) setState({ kind: "idle" });
  }
  const feedback = statusText ? (
    <div
      role={state.kind === "error" ? "alert" : "status"}
      aria-live="polite"
      className={
        state.kind === "error"
          ? "min-w-0 flex-1 wrap-anywhere text-sm text-destructive"
          : "min-w-0 flex-1 text-sm text-muted-foreground"
      }
    >
      {statusText}
    </div>
  ) : null;

  return (
    <form
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-slot="voice-settings-panel"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (!recording) void handleSave();
      }}
    >
      <div
        className="flex min-h-0 flex-1 flex-col px-4 py-3 sm:px-5 sm:py-3.5"
        data-slot="voice-settings-body-frame"
      >
        <div
          className="dev-render-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pr-4 sm:pr-1"
          data-slot="voice-settings-scroll"
          ref={scrollRef}
        >
          <div className="space-y-4" data-slot="voice-settings-fields">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="text-sm font-medium">阿里云百炼</span>
              <span className="text-xs text-muted-foreground">
                {capabilities.ttsModels.find((model) => model.value === config.ttsModel)?.label}
              </span>
            </div>
            <FieldBlock
              label={
                <span className="flex items-center justify-between gap-2">
                  <span>API Key</span>
                  <span id={keyStatusId} className="text-xs font-normal" aria-live="polite">
                    {keyStatus()}
                  </span>
                </span>
              }
              help={clearApiKey ? "点击「保存」后清空密钥。" : null}
            >
              <div className="flex min-w-0 gap-2">
                <div className="relative min-w-0 flex-1">
                  <KeyRound
                    className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <input
                    aria-label="阿里云百炼 API Key"
                    aria-describedby={keyStatusId}
                    type="password"
                    name="dev-anywhere-bailian-api-key"
                    autoComplete="off"
                    disabled={!configLoaded || busy}
                    placeholder={hasSavedApiKey && !clearApiKey ? "••••••••" : undefined}
                    value={apiKey}
                    onChange={(event) => {
                      clearTestFeedback();
                      setApiKey(event.target.value);
                      if (!event.target.value.trim() && catalogRequest.apiKey) {
                        setCapabilities(createBundledBailianVoiceCapabilities());
                        setCatalogRequest({});
                      }
                      setClearApiKey(false);
                    }}
                    className={`${inputClassName} w-full pl-9 placeholder:tracking-wider placeholder:text-foreground/70`}
                  />
                </div>
                {clearApiKey ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 shrink-0 px-3 md:h-9 md:min-h-0"
                    disabled={busy}
                    onClick={() => setClearApiKey(false)}
                  >
                    撤销
                  </Button>
                ) : hasSavedApiKey ? (
                  <ClearCredentialDialog
                    title="清空百炼 API Key？"
                    description="点击「保存」后，此 Relay 上保存的密钥会被删除，所有连接的设备都会受影响。如果服务器没有备用密钥，语音功能将不可用。"
                    onConfirm={() => {
                      clearTestFeedback();
                      setApiKey("");
                      setClearApiKey(true);
                      if (catalogRequest.apiKey) setCatalogRequest({});
                    }}
                  >
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 shrink-0 px-3 md:h-9 md:min-h-0"
                      disabled={busy}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                      清空
                    </Button>
                  </ClearCredentialDialog>
                ) : null}
              </div>
            </FieldBlock>

            <ChoiceField
              label="地域"
              disabled={busy}
              value={config.region}
              options={regionOptions}
              onChange={(value) => {
                if (value === config.region) return;
                clearTestFeedback();
                setCatalogRequest({});
                setCapabilities(createBundledBailianVoiceCapabilities());
                setConfig((current) => ({
                  ...current,
                  region: value === "intl" ? "intl" : "cn",
                  ttsVoice:
                    current.ttsModel === QWEN_TTS_PLUS && isQwenPlusCustomVoice(current.ttsVoice)
                      ? QWEN_TTS_DEFAULT_VOICE
                      : current.ttsVoice,
                }));
              }}
            />

            <hr className="border-border/70" />
            <ChoiceField
              label="语音识别模型"
              disabled={busy}
              value={config.asrModel}
              options={asrOptions}
              onChange={(value) => {
                clearTestFeedback();
                setConfig((current) => ({ ...current, asrModel: value }));
              }}
            />

            <hr className="border-border/70" />
            <div data-slot="voice-settings-voice">
              <ChoiceField
                label="语音音色"
                disabled={busy}
                value={selectedTtsVoice}
                options={ttsVoiceOptions}
                placeholder={compatibleTtsVoices.length === 0 ? "暂无可用音色" : "请选择音色"}
                onChange={(value) => {
                  clearTestFeedback();
                  setConfig((current) => ({ ...current, ttsVoice: value }));
                }}
                action={
                  <button
                    type="button"
                    className="-my-2 flex min-h-11 items-center gap-1.5 rounded px-1.5 text-sm text-foreground/80 hover:text-foreground disabled:opacity-60"
                    disabled={
                      loadingVoices || busy || clearApiKey || (!apiKey.trim() && !config.configured)
                    }
                    onClick={() => {
                      if (keyChanged) setCapabilities(createBundledBailianVoiceCapabilities());
                      setCatalogRequest(apiKey.trim() ? { apiKey: apiKey.trim() } : {});
                    }}
                  >
                    <RefreshCw
                      className={`size-3.5 ${loadingVoices ? "motion-safe:animate-spin" : ""}`}
                      aria-hidden="true"
                    />
                    {loadingVoices ? "正在读取" : "刷新音色"}
                  </button>
                }
                help={voiceHelp()}
              />

              <div className="mt-2 flex min-w-0 items-center justify-end gap-3">
                {testFeedback && feedback}
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 px-4 sm:min-h-9"
                  disabled={actionDisabled || clearApiKey}
                  onClick={() => void handleTest()}
                >
                  <Play className="size-4" aria-hidden="true" />
                  测试
                </Button>
              </div>
            </div>

            <hr className="border-border/70" />
            <FieldBlock label="结束停顿时间（秒）" help={turnIdleSecondsMessage}>
              <input
                aria-label="结束停顿时间（秒）"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={turnIdleSecondsInput}
                onChange={(event) => setTurnIdleSecondsInput(event.target.value)}
                className={`${inputClassName} w-full`}
              />
            </FieldBlock>
            <hr className="border-border/70" />
            <SpeakerOptions
              settings={{
                busy,
                needsKey:
                  !config.configured ||
                  clearApiKey ||
                  Boolean(apiKey.trim()) ||
                  config.region !== savedRegion,
                setRecording,
              }}
            />
          </div>
        </div>
      </div>

      <div
        className="bg-background/95 px-4 pb-3.5 pt-0 backdrop-blur sm:px-5"
        data-slot="voice-settings-footer"
      >
        <div className="mr-4 border-t border-border/70" data-slot="voice-settings-footer-divider" />
        <div className="mr-4 mt-3.5 flex items-center justify-end gap-2">
          {!testFeedback && feedback}
          <Button type="submit" className="min-h-11 sm:min-h-9" disabled={actionDisabled}>
            <SaveIcon className="size-4" aria-hidden="true" />
            {state.kind === "saving" ? "保存中..." : "保存"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function decodeBase64Audio(base64: string): Uint8Array {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function createAudioContext(): AudioContext {
  const audioWindow = window as Window &
    typeof globalThis & { webkitAudioContext?: AudioContextConstructor };
  const Constructor = audioWindow.AudioContext ?? audioWindow.webkitAudioContext;
  if (!Constructor) {
    throw new Error("当前浏览器不支持音频播放");
  }
  return new Constructor();
}

async function ensureAudioContextRunning(context: AudioContext): Promise<void> {
  if (context.state !== "running") {
    try {
      await context.resume();
    } catch {
      throw new Error("浏览器阻止了测试音频播放，请再次点击测试");
    }
  }
  if (context.state !== "running") {
    throw new Error("浏览器阻止了测试音频播放，请再次点击测试");
  }
}

function audioPlaybackErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "语音配置测试失败";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePositiveInteger(value: string): number | null {
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function voiceOptionsWithCurrent(options: VoiceOption[], currentValue: string): ChoiceOption[] {
  const mapped = options.map((option) => ({
    value: option.value,
    label: voiceOptionLabel(option),
  }));
  if (!currentValue || mapped.some((option) => option.value === currentValue)) return mapped;
  return [{ value: currentValue, label: currentValue }, ...mapped];
}

function splitOptionLabel(label: string): { title: string; detail: string | null } {
  const parts = label
    .split(" · ")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length <= 1) return { title: label, detail: null };
  return { title: parts[0], detail: parts.slice(1).join(" · ") };
}

function voiceOptionLabel(option: VoiceOption): string {
  if (!option.age) return option.label;
  const ageLabel = `年龄 ${option.age}`;
  if (option.label.includes(ageLabel)) return option.label;
  const bareAgeSuffix = ` · ${option.age}`;
  if (option.label.endsWith(bareAgeSuffix)) {
    return `${option.label.slice(0, -bareAgeSuffix.length)} · ${ageLabel}`;
  }
  return `${option.label} · ${ageLabel}`;
}
