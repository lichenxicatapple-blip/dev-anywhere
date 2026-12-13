import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, Fingerprint, Info, LoaderCircle, Mic, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";
import { recordSpeaker, type EnrollmentPhase } from "@/voice/speaker-enrollment";
import { SPEAKER_PHRASE } from "@/voice/speaker-lock";
import {
  deleteSpeakerSample,
  hasSpeakerSample,
  saveSpeakerSample,
  useSpeakerProfile,
} from "@/voice/speaker-profile";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";

type Settings = {
  needsKey: boolean;
  busy: boolean;
  setRecording: (active: boolean) => void;
};
const phaseLabel = {
  permission: "正在打开麦克风",
  recording: "请朗读以下文字",
  verifying: "正在验证",
  retrying: "正在重连",
  saving: "正在保存",
};

function SpeakerRecorder({
  settings,
  onCancel,
  onSaved,
}: {
  settings: Settings;
  onCancel?: () => void;
  onSaved: () => void;
}) {
  const [phase, setPhase] = useState<EnrollmentPhase | "saving" | null>(null);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const recorder = useRef<HTMLDivElement>(null);
  const meter = useRef<HTMLDivElement>(null);
  const active = useVoicePilotStore((s) => Object.values(s.bySessionId).some((p) => p.enabled));
  const { setRecording } = settings;
  useLayoutEffect(() => {
    if (phase === "recording" || error) {
      recorder.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [phase, error]);
  useEffect(
    () => () => {
      request.current?.abort();
      setRecording(false);
    },
    [setRecording],
  );
  const blocked = active
    ? "请先关闭 Voice Pilot。"
    : settings.needsKey
      ? "请先保存百炼密钥和地域。"
      : "";
  async function start() {
    if (request.current || blocked || settings.busy) return;
    const controller = new AbortController();
    request.current = controller;
    setRecording(true);
    setError("");
    try {
      const sample = await recordSpeaker(controller.signal, setPhase, (level) => {
        if (meter.current) meter.current.style.transform = "scaleX(" + Math.max(0.02, level) + ")";
      });
      if (controller.signal.aborted) return;
      setPhase("saving");
      const saved = await saveSpeakerSample(sample);
      sample.fill(0);
      if (controller.signal.aborted) return;
      if (saved) onSaved();
      else setError("保存失败，请检查浏览器存储权限。");
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : "录入失败，请重试。");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPhase(null);
        setRecording(false);
      }
    }
  }
  function cancel() {
    request.current?.abort();
    request.current = null;
    setPhase(null);
    setRecording(false);
    onCancel?.();
  }
  return (
    <div ref={recorder} className="space-y-2 pb-1" data-slot="speaker-recorder">
      {blocked && !phase ? (
        <p className="text-sm text-muted-foreground">{blocked}</p>
      ) : (
        error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )
      )}
      <div className="flex flex-wrap items-center gap-2">
        {phase ? (
          <div className="flex min-h-11 flex-1 items-center gap-2 text-sm" role="status">
            {phase === "recording" ? (
              <Mic aria-hidden className="size-4 text-primary" />
            ) : (
              <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />
            )}
            {phaseLabel[phase]}
            {phase === "recording" && (
              <div
                aria-hidden
                className="h-1.5 max-w-32 flex-1 overflow-hidden rounded-full bg-muted"
              >
                <div
                  ref={meter}
                  style={{ transform: "scaleX(0)" }}
                  className="h-full origin-left rounded-full bg-primary motion-safe:transition-transform motion-safe:duration-75"
                />
              </div>
            )}
          </div>
        ) : (
          !blocked && (
            <Button
              variant="outline"
              type="button"
              className="min-h-11"
              disabled={settings.busy}
              onClick={() => void start()}
            >
              <Mic aria-hidden />
              {error ? "重试" : "开始录音"}
            </Button>
          )
        )}
        {(onCancel || phase) && phase !== "saving" && (
          <Button type="button" variant="ghost" className="min-h-11" onClick={cancel}>
            取消
          </Button>
        )}
      </div>
      {phase === "recording" && (
        <p className="text-[15px] font-medium leading-6">{SPEAKER_PHRASE}</p>
      )}
    </div>
  );
}

export function SpeakerOptions({ settings }: { settings: Settings }) {
  const switchId = useId();
  const enabled = useAppStore((s) => s.voiceSpeakerLock);
  const toggle = useAppStore((s) => s.setVoiceSpeakerLock);
  const { saved, notice } = useSpeakerProfile();
  const [confirm, setConfirm] = useState(false);
  const [redo, setRedo] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  const showRecorder = enabled && (!saved || redo);
  useEffect(() => {
    void hasSpeakerSample();
  }, []);
  function reveal() {
    requestAnimationFrame(() => section.current?.scrollIntoView?.({ block: "nearest" }));
  }
  function reset() {
    setConfirm(false);
    setRedo(false);
    useSpeakerProfile.setState({ notice: "" });
  }
  return (
    <div ref={section} data-slot="speaker-options" className="space-y-1.5 text-sm">
      <div className="flex items-center">
        <label
          htmlFor={switchId}
          className="flex min-h-11 cursor-pointer items-center gap-2 font-medium"
        >
          <Fingerprint
            className={cn("size-5", enabled ? "text-primary" : "text-muted-foreground")}
            aria-hidden
          />
          声纹锁定
        </label>
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-11 rounded-full text-muted-foreground focus-visible:ring-inset"
              aria-label="录音说明"
            >
              <Info aria-hidden />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            className="w-64 max-w-[calc(100vw-2rem)] p-3 text-sm leading-5"
            aria-label="录音说明"
          >
            <p>帮助 Voice Pilot 在嘈杂的环境中辨认你的声音。</p>
          </PopoverContent>
        </Popover>
        <button
          id={switchId}
          type="button"
          role="switch"
          aria-label="声纹锁定"
          aria-checked={enabled}
          onClick={() => {
            reset();
            toggle(!enabled);
            if (!enabled) reveal();
          }}
          className="flex min-h-11 flex-1 items-center justify-end rounded-md focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            aria-hidden
            className={cn(
              "relative h-6 w-11 rounded-full transition-colors",
              enabled ? "bg-primary" : "bg-muted-foreground/40",
            )}
          >
            <span
              className={cn(
                "absolute top-1 left-1 size-4 rounded-full bg-background shadow-sm transition-transform",
                enabled && "translate-x-5",
              )}
            />
          </span>
        </button>
      </div>
      {enabled && !showRecorder && (
        <div className="flex flex-wrap items-center gap-x-1">
          {confirm ? (
            <>
              <span className="mr-auto">删除本机录音？</span>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 px-2"
                onClick={() => setConfirm(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="ghost"
                aria-label="确认删除本机录音"
                className="min-h-11 px-2 text-destructive"
                onClick={() => {
                  setConfirm(false);
                  void deleteSpeakerSample();
                }}
              >
                删除
              </Button>
            </>
          ) : (
            <>
              <span
                role="status"
                className="mr-auto inline-flex items-center gap-1.5 text-foreground/80"
              >
                <Check className="size-4 text-primary" aria-hidden />
                已绑定
              </span>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 px-2"
                onClick={() => {
                  useSpeakerProfile.setState({ notice: "" });
                  setRedo(true);
                  reveal();
                }}
              >
                重新录入
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-11 text-muted-foreground hover:text-destructive"
                size="icon"
                aria-label="删除录音"
                onClick={() => setConfirm(true)}
              >
                <Trash2 aria-hidden />
              </Button>
            </>
          )}
        </div>
      )}
      {showRecorder && (
        <SpeakerRecorder settings={settings} onCancel={saved ? reset : undefined} onSaved={reset} />
      )}
      {enabled && notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
    </div>
  );
}
