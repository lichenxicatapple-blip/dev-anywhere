import { useCallback, useEffect, useRef, useState } from "react";
import {
  createSpeechCapture,
  resolveVoiceSpeechSource,
  type VoiceSpeechCapture,
} from "./speech-capture";
import { createVoiceKeywords, type KeywordStatus, type VoiceKeyword } from "./voice-keywords";
import { useVoicePilotStore, type VoicePilotPhase } from "./voice-pilot-store";

type Options = {
  sessionId: string;
  enabled: boolean;
  phase: VoicePilotPhase;
  listeningForDecision: boolean;
  onKeyword: (command: VoiceKeyword) => void;
};

// During conversation, share the existing microphone. When there is no ASR
// capture, this local-only input has no reference to a transport or turn buffer.
export function useVoiceKeywords({
  sessionId,
  enabled,
  phase,
  listeningForDecision,
  onKeyword,
}: Options) {
  const detector = useRef<ReturnType<typeof createVoiceKeywords> | null>(null);
  const [status, setStatus] = useState<KeywordStatus>("loading");
  const active = enabled && phase !== "suspended" && phase !== "error";
  const standby = phase === "standby";
  const localOnly =
    standby ||
    phase === "waiting" ||
    phase === "speaking" ||
    (phase === "approval" && !listeningForDecision);
  const setWakeStatus = useVoicePilotStore((s) => s.setWakeStatus);
  const mic = useRef<VoiceSpeechCapture | null>(null);

  const stopLocal = useCallback(() => {
    const capture = mic.current;
    mic.current = null;
    if (capture) void capture.stop().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!active) return;
    let retries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    function load() {
      setStatus("loading");
      try {
        detector.current = createVoiceKeywords(onKeyword, (next) => {
          if (next === "unavailable" && retries < 2) {
            setStatus("loading");
            retryTimer = setTimeout(load, 1000 * 2 ** retries++);
          } else {
            setStatus(next);
          }
        });
      } catch {
        // A browser without Worker support cannot recover by retrying.
        setStatus("unavailable");
      }
    }
    load();
    return () => {
      clearTimeout(retryTimer);
      detector.current?.dispose();
      detector.current = null;
      stopLocal();
    };
  }, [active, onKeyword, sessionId, stopLocal]);

  useEffect(() => {
    if (!active) return;
    const current = detector.current;
    current?.listen(standby ? "resume" : "pause");
    if (standby) setWakeStatus(sessionId, status === "unavailable" ? "unavailable" : "loading");
    if (!current || status !== "ready" || !localOnly || document.hidden) return;

    let cancelled = false;
    async function start() {
      const capture = await createSpeechCapture({
        source: resolveVoiceSpeechSource(),
        onFrame: ({ pcm }) => {
          if (!cancelled && !document.hidden && mic.current === capture) current?.feed(pcm);
        },
        onSpeechStart() {},
        onSpeechEnd() {},
      });
      if (cancelled || document.hidden) return capture.stop();
      mic.current = capture;
      await capture.start();
      if (!cancelled && standby) setWakeStatus(sessionId, "ready");
    }
    void start().catch(() => {
      if (cancelled) return;
      stopLocal();
      if (standby) setWakeStatus(sessionId, "unavailable");
    });
    return () => {
      cancelled = true;
      stopLocal();
    };
  }, [active, localOnly, sessionId, setWakeStatus, standby, status, stopLocal]);

  const feed = useCallback((pcm: Uint8Array) => {
    detector.current?.feed(pcm);
  }, []);
  return { feed, stopLocal };
}
