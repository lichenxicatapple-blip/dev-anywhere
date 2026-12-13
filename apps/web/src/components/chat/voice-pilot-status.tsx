import { LoaderCircle, Pause, Play, RotateCcw, X } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  DEFAULT_VOICE_PILOT_STATE,
  useVoicePilotStore,
  type VoicePilotPhase,
} from "@/voice/voice-pilot-store";
import {
  pcmWaveformDisplayValue,
  VOICE_WAVEFORM_BIN_CAPACITY,
  type PcmWaveformBin,
} from "@/voice/pcm-waveform";

const PHASE_CHIPS: Record<VoicePilotPhase, string | null> = {
  idle: "离线",
  starting: "准备中",
  suspended: null,
  standby: null,
  listening: "聆听",
  submitting: "发送",
  waiting: "等待",
  speaking: "播报",
  approval: "审批",
  error: "异常",
};

const PHASE_TONE: Record<VoicePilotPhase, string> = {
  idle: "quiet",
  starting: "active",
  suspended: "quiet",
  standby: "quiet",
  listening: "live",
  submitting: "active",
  waiting: "active",
  speaking: "speak",
  approval: "approval",
  error: "error",
};

const WAVE_VIEWBOX = { width: 120, height: 28 };

function buildWavePath(waveform: PcmWaveformBin[]): string {
  const width = WAVE_VIEWBOX.width;
  const height = WAVE_VIEWBOX.height;
  if (waveform.length === 0) return "";
  const offset = VOICE_WAVEFORM_BIN_CAPACITY - waveform.length;

  return waveform
    .map((bin, index) => {
      const x = ((offset + index + 0.5) / VOICE_WAVEFORM_BIN_CAPACITY) * width;
      const max = pcmWaveformDisplayValue(bin.max);
      const min = pcmWaveformDisplayValue(bin.min);
      const top = ((1 - max) * height) / 2;
      const bottom = ((1 - min) * height) / 2;
      return `M ${x.toFixed(2)} ${top.toFixed(2)} L ${x.toFixed(2)} ${bottom.toFixed(2)}`;
    })
    .join(" ");
}

export function VoicePilotStatus({ sessionId }: { sessionId: string }) {
  const pilot = useVoicePilotStore((s) => s.bySessionId[sessionId] ?? DEFAULT_VOICE_PILOT_STATE);
  const disable = useVoicePilotStore((s) => s.disable);
  const requestResume = useVoicePilotStore((s) => s.requestResume);
  const enabled = pilot.enabled;
  const phase = pilot.phase;
  const level = pilot.activityLevel;

  if (!enabled) return null;

  const standby = phase === "standby";
  const failed = pilot.speaker === "failed" && phase === "suspended";
  const paused = standby || (phase === "suspended" && !failed);
  const setup = ["loading", "retrying", "initializing"].includes(pilot.speaker);
  const preparing = !standby && setup && phase !== "suspended" && phase !== "error";
  const tone = failed ? "error" : PHASE_TONE[phase];
  const active = !standby && phase !== "error" && phase !== "suspended";
  const canPause = !preparing && ["listening", "waiting", "speaking", "approval"].includes(phase);
  const toggleLabel = paused ? "继续" : "暂停语音助手";
  const wavePath = buildWavePath(pilot.waveform);
  const label = failed
    ? "准备失败"
    : preparing
      ? pilot.speaker === "retrying"
        ? "正在重连"
        : pilot.speaker === "loading"
          ? "正在准备"
          : "正在验证声纹"
      : PHASE_CHIPS[phase];
  const detailText = standby
    ? pilot.wakeStatus === "ready"
      ? "说「继续语音助手」恢复"
      : pilot.wakeStatus === "loading"
        ? "正在准备语音唤醒…"
        : "语音唤醒不可用，点播放键继续"
    : pilot.error?.trim() ||
      (failed
        ? "声纹验证失败，请重试。"
        : phase === "suspended"
          ? "麦克风已关闭，点播放键继续"
          : preparing
            ? "听到提示音后再说话。"
            : pilot.speaker === "unmatched"
              ? "已忽略环境音"
              : null);
  return (
    <div
      data-slot="voice-pilot-status"
      data-phase={phase}
      data-tone={tone}
      role="status"
      aria-live="polite"
      className={cn(
        "dev-voice-pilot-panel mb-2 overflow-hidden rounded-md border px-3 text-sm shadow-sm",
        paused ? "pt-3 pb-2.5" : "min-h-[4.5rem] py-2.5",
        active && "dev-voice-pilot-panel-active",
      )}
    >
      <div className={cn("min-w-0", !paused && (canPause ? "pr-20" : "pr-8"))}>
        <div className={cn("flex min-w-0 items-center gap-2", paused && "pr-20")}>
          <span className="truncate font-semibold text-foreground">Voice Pilot</span>
          {label && (
            <span
              data-slot="voice-pilot-live-chip"
              className="dev-voice-pilot-chip shrink-0 rounded-[3px] border px-1.5 py-0.5 text-xs font-medium leading-none tracking-normal"
            >
              {label}
            </span>
          )}
          {preparing && (
            <LoaderCircle className="ml-auto size-4 motion-safe:animate-spin" aria-hidden="true" />
          )}
          {active && pilot.speaker === "locked" && (
            <span className="text-xs text-muted-foreground">声纹已锁定</span>
          )}
        </div>
        {detailText ? (
          <div
            className={cn(
              "mt-1 min-w-0 break-words",
              paused ? "text-center text-base text-foreground/90" : "text-sm text-muted-foreground",
            )}
          >
            {detailText}
          </div>
        ) : null}
        {failed ? (
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className="min-h-10"
              data-slot="voice-pilot-resume"
              onClick={() => requestResume(sessionId)}
            >
              <RotateCcw aria-hidden="true" />
              重试
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-10"
              onClick={() => {
                useVoicePilotStore.getState().setSpeaker(sessionId, "off");
                requestResume(sessionId);
              }}
            >
              本次关闭声纹锁定
            </Button>
          </div>
        ) : null}
      </div>
      {(canPause || paused) && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={toggleLabel}
              data-slot={paused ? "voice-pilot-resume" : "voice-pilot-pause"}
              className={cn(
                "absolute right-14 top-2 size-7 rounded-md p-0 after:absolute after:-inset-2",
                paused && "text-primary",
              )}
              onClick={() =>
                paused
                  ? requestResume(sessionId)
                  : useVoicePilotStore.getState().requestPause(sessionId)
              }
            >
              {paused ? (
                <Play aria-hidden="true" className="fill-current" />
              ) : (
                <Pause aria-hidden="true" />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" className="pointer-coarse:hidden">
            {toggleLabel}
          </TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="停止 Voice Pilot"
            data-slot="voice-pilot-stop"
            className="dev-voice-pilot-stop absolute right-2 top-2 size-7 rounded-md p-0 after:absolute after:-inset-2 after:content-['']"
            onClick={() => disable(sessionId)}
          >
            <X aria-hidden="true" className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top" className="pointer-coarse:hidden">
          停止 Voice Pilot
        </TooltipContent>
      </Tooltip>
      {!paused && !preparing && !failed && (
        <div
          data-slot="voice-pilot-waveform"
          data-activity-level={Math.round(level * 100)}
          data-waveform-bins={pilot.waveform.length}
          className="dev-voice-waveform mt-2"
        >
          <svg
            aria-hidden="true"
            data-slot="voice-pilot-waveform-svg"
            className="dev-voice-waveform-svg"
            viewBox={`0 0 ${WAVE_VIEWBOX.width} ${WAVE_VIEWBOX.height}`}
            preserveAspectRatio="none"
            style={{ width: "calc(100% - 1rem)", height: "calc(100% - 0.7rem)" }}
          >
            <path
              className="dev-voice-waveform-baseline"
              d={`M 0 ${WAVE_VIEWBOX.height / 2} H ${WAVE_VIEWBOX.width}`}
            />
            <path
              data-slot="voice-pilot-waveform-curve"
              className="dev-voice-waveform-curve"
              d={wavePath}
            />
          </svg>
        </div>
      )}
    </div>
  );
}
