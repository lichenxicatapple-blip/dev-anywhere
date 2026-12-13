import { voiceAudioSession, type VoiceAudioSessionLease } from "./browser-audio-session";
import { SpeakerLock } from "./speaker-lock";
import { createSpeechCapture, type VoiceSpeechCapture } from "./speech-capture";
import { toVoiceWsUrl } from "./voice-ws-url";

export type EnrollmentPhase = "permission" | "recording" | "verifying" | "retrying";

// Run the same enrollment as Voice Pilot, without starting a chat, ASR turn or playback.
export function recordSpeaker(
  signal: AbortSignal,
  phase: (state: EnrollmentPhase) => void,
  level: (value: number) => void,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    let capture: VoiceSpeechCapture | undefined;
    let lease: VoiceAudioSessionLease | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let micClosed = false;
    const lock = new SpeakerLock({
      url: toVoiceWsUrl("/voice/speaker"),
      state(state) {
        if (state === "initializing" || state === "retrying") {
          stopMic();
          phase(state === "initializing" ? "verifying" : "retrying");
        } else if (state === "too-short") finish("没听清，请再读一遍。");
      },
      verified: (sample) => finish(undefined, sample),
      failed: (reason) =>
        finish(
          reason === "origin"
            ? "请用公网 HTTPS 地址打开。"
            : reason === "config"
              ? "请先保存百炼密钥。"
              : "验证失败，请重试。",
        ),
    });
    function stopMic() {
      clearTimeout(timeout);
      micClosed = true;
      void capture?.stop().catch(() => undefined);
      capture = undefined;
      lease?.release();
      lease = undefined;
    }
    function cancel() {
      finish("录音已取消。");
    }
    function hide() {
      if (document.hidden) cancel();
    }
    function finish(error?: string, sample?: Uint8Array) {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", cancel);
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", cancel);
      stopMic();
      lock.dispose();
      if (sample) resolve(sample);
      else reject(new Error(error));
    }
    async function start() {
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      document.addEventListener("visibilitychange", hide);
      window.addEventListener("pagehide", cancel);
      lease = voiceAudioSession.acquire("capture");
      phase("permission");
      const mic = await createSpeechCapture({
        source: { kind: "microphone" },
        onFrame(frame) {
          if (micClosed) return;
          lock.frame(frame);
          level(frame.activityLevel);
        },
        onSpeechStart: () => lock.start(),
        onSpeechEnd: () => lock.end(),
      });
      if (done) {
        await mic.stop();
        return;
      }
      capture = mic;
      lock.resume();
      await mic.start();
      if (micClosed) return;
      phase("recording");
      timeout = setTimeout(() => finish("没有录到完整语音，请重试。"), 20000);
    }
    void start().catch((error) =>
      finish(
        error?.name === "NotAllowedError" ? "请允许使用麦克风后重试。" : "无法使用麦克风，请重试。",
      ),
    );
  });
}
