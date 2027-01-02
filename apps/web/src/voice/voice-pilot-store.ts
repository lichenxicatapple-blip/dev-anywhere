import { create } from "zustand";
import { readStorageValue, STORAGE_KEYS, writeStorageValue } from "@/lib/storage-keys";
import { VOICE_WAVEFORM_BIN_CAPACITY, type PcmWaveformBin } from "./pcm-waveform";

function readSpeakerLockEnabled(): boolean {
  return readStorageValue("local", STORAGE_KEYS.voicePilotSpeakerLock) === "1";
}

export type VoicePilotPhase = "idle" | "connecting" | "listening" | "speaking" | "paused" | "error";

export interface VoicePilotState {
  enabled: boolean;
  viewMode: "expanded" | "minimized";
  surface: "driving" | "chat";
  phase: VoicePilotPhase;
  userTranscript: string;
  userTranscriptFinal: boolean;
  silentHold: boolean;
  compact: boolean;
  pendingDispatch: { text: string; rawTranscript: string } | null;
  activityLevel: number;
  waveform: PcmWaveformBin[];
  error: string | null;
  speakerLocked: boolean;
  canReplayLast: boolean;
  playbackId: string | null;
}

export const DEFAULT_VOICE_PILOT_STATE: VoicePilotState = {
  enabled: false,
  viewMode: "expanded",
  surface: "driving",
  phase: "idle",
  userTranscript: "",
  userTranscriptFinal: false,
  silentHold: false,
  compact: false,
  pendingDispatch: null,
  activityLevel: 0,
  waveform: [],
  error: null,
  speakerLocked: false,
  canReplayLast: false,
  playbackId: null,
};

interface VoicePilotStore {
  activeSessionId: string | null;
  bySessionId: Record<string, VoicePilotState>;
  configured: boolean | null;
  speakerLockEnabled: boolean;
  setConfigured(value: boolean | null): void;
  setSpeakerLockEnabled(value: boolean): void;
  patch(sessionId: string, changes: Partial<VoicePilotState>): void;
  setCompact(sessionId: string, compact: boolean): void;
  meter(sessionId: string, level: number, bins: PcmWaveformBin[]): void;
  clear(sessionId: string): void;
  resetAll(): void;
}

export const useVoicePilotStore = create<VoicePilotStore>((set, get) => {
  // PCM runs independently of React. Each control-state snapshot owns its own
  // bounded buffer, so a new session can never write into the default or old one.
  let samples: Pick<VoicePilotState, "activityLevel" | "waveform">;
  return {
    activeSessionId: null,
    bySessionId: {},
    configured: null,
    speakerLockEnabled: readSpeakerLockEnabled(),
    setConfigured: (configured) => set({ configured }),
    setSpeakerLockEnabled: (speakerLockEnabled) => {
      writeStorageValue(
        "local",
        STORAGE_KEYS.voicePilotSpeakerLock,
        speakerLockEnabled ? "1" : "0",
      );
      set({ speakerLockEnabled });
    },
    patch: (id, changes) =>
      set((state) => {
        // Only a start may claim the slot. Late callbacks cannot revive a closed session.
        if (state.activeSessionId !== id && (state.activeSessionId || !changes.enabled))
          return state;
        const next = { ...(state.bySessionId[id] ?? DEFAULT_VOICE_PILOT_STATE), ...changes };
        if (!next.enabled) return { activeSessionId: null, bySessionId: {} };
        const buffer = {
          waveform: next.waveform.slice(-VOICE_WAVEFORM_BIN_CAPACITY),
          activityLevel: next.activityLevel,
        };
        samples = buffer;
        const pilot = {
          ...next,
          waveform: buffer.waveform,
          get activityLevel() {
            return buffer.activityLevel;
          },
        };
        return { activeSessionId: id, bySessionId: { [id]: pilot } };
      }),
    setCompact(id, compact) {
      const pilot = get().bySessionId[id];
      if (pilot && pilot.compact !== compact) get().patch(id, { compact });
    },
    meter(id, level, bins) {
      const state = get().bySessionId[id];
      if (!state?.enabled || state.phase === "paused" || state.phase === "error") return;
      samples.activityLevel = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
      const history = samples.waveform;
      const overflow = history.length + bins.length - VOICE_WAVEFORM_BIN_CAPACITY;
      if (overflow > 0) {
        history.copyWithin(0, overflow);
        history.length = Math.max(0, history.length - overflow);
      }
      for (let i = Math.max(0, bins.length - VOICE_WAVEFORM_BIN_CAPACITY); i < bins.length; i++) {
        history.push(bins[i]);
      }
    },
    clear: (id) =>
      set((state) =>
        state.activeSessionId === id ? { bySessionId: {}, activeSessionId: null } : state,
      ),
    resetAll: () =>
      set({
        activeSessionId: null,
        bySessionId: {},
        configured: null,
        speakerLockEnabled: readSpeakerLockEnabled(),
      }),
  };
});
