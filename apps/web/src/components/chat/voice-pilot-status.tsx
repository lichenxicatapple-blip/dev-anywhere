import { LoaderCircle, Play, RotateCcw, X } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { SPEAKER_PHRASE } from "@/voice/speaker-lock";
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

const PHASE_CHIPS: Record<VoicePilotPhase, string> = {
  idle: "离线",
  starting: "准备中",
  suspended: "已暂停",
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

  const failed = pilot.speaker === "failed" && phase === "suspended";
  const setup = ["loading", "retrying", "initializing"].includes(pilot.speaker);
  const preparing = setup && phase !== "suspended" && phase !== "error";
  const tone = failed ? "error" : PHASE_TONE[phase];
  const active = phase !== "error" && phase !== "suspended";
  const wavePath = buildWavePath(pilot.waveform);
  const enrolling =
    (pilot.speaker === "enrolling" || pilot.speaker === "too-short") &&
    (phase === "listening" || phase === "approval");
  const label = failed
    ? "准备失败"
    : preparing
      ? pilot.speaker === "retrying"
        ? "正在重连"
        : pilot.speaker === "loading"
          ? "正在准备"
          : "正在验证声纹"
      : enrolling
        ? "录入声纹"
        : PHASE_CHIPS[phase];
  const detailText =
    pilot.error?.trim() ||
    (failed
      ? "未能连接百炼声纹服务，已暂停聆听。请检查网络和 Relay 的公网 HTTPS 地址后重试。"
      : phase === "suspended"
        ? setup
          ? "准备已暂停。继续后将重新连接百炼。"
          : "页面曾进入后台，继续后才会重新使用麦克风。"
        : preparing
          ? "正在连接百炼。听到上升音后再说话。"
          : enrolling
            ? pilot.speaker === "too-short"
              ? "未听清提示语，请重新朗读。"
              : "请独自朗读，听到第二次上升音就可以说话了。"
            : pilot.speaker === "unmatched"
              ? "已忽略环境音，仍在聆听。"
              : null);
  return (
    <div
      data-slot="voice-pilot-status"
      data-phase={phase}
      data-tone={tone}
      role="status"
      aria-live="polite"
      className={cn(
        "dev-voice-pilot-panel mb-2 min-h-[4.5rem] overflow-hidden rounded-md border px-3 py-2.5 text-sm shadow-sm",
        active && "dev-voice-pilot-panel-active",
      )}
    >
      <div className="min-w-0 pr-8">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-semibold text-foreground">Voice Pilot</span>
          <span
            data-slot="voice-pilot-live-chip"
            className="dev-voice-pilot-chip rounded-[3px] border px-1.5 py-0.5 text-[10px] font-medium leading-none tracking-normal"
          >
            {label}
          </span>
          {preparing && (
            <LoaderCircle className="ml-auto size-4 motion-safe:animate-spin" aria-hidden="true" />
          )}
          {pilot.speaker === "locked" && (
            <span className="text-xs text-muted-foreground">声纹已锁定</span>
          )}
        </div>
        {enrolling && (
          <p className="mt-2 text-[15px] font-medium leading-6 text-balance">{SPEAKER_PHRASE}</p>
        )}
        {detailText ? (
          <div className="mt-1 min-w-0 break-words text-xs leading-5 text-muted-foreground">
            {detailText}
          </div>
        ) : null}
        {phase === "suspended" ? (
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className="min-h-10"
              data-slot="voice-pilot-resume"
              onClick={() => requestResume(sessionId)}
            >
              {failed ? <RotateCcw aria-hidden="true" /> : <Play aria-hidden="true" />}
              {failed ? "重试" : "继续"}
            </Button>
            {failed && (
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
            )}
          </div>
        ) : null}
      </div>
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
        <TooltipContent side="top">停止 Voice Pilot</TooltipContent>
      </Tooltip>
      {!preparing && !failed && !(setup && phase === "suspended") && (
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
