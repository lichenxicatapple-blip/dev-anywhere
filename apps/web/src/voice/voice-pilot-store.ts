import type { KeywordStatus } from "./voice-keywords";
import type { SpeakerState } from "./speaker-lock";
import { create } from "zustand";
import { devtools } from "zustand/middleware";
import { VOICE_WAVEFORM_BIN_CAPACITY, type PcmWaveformBin } from "./pcm-waveform";

export type VoicePilotPhase =
  | "idle"
  | "starting"
  | "suspended"
  | "standby"
  | "listening"
  | "submitting"
  | "waiting"
  | "speaking"
  | "approval"
  | "error";

export interface VoicePilotState {
  enabled: boolean;
  closeNoticePending: boolean;
  speaker: SpeakerState;
  phase: VoicePilotPhase;
  error: string | null;
  lastSpokenText: string;
  approvalRequestId: string | null;
  activityLevel: number;
  waveform: PcmWaveformBin[];
  wakeStatus: KeywordStatus;
  pauseRequestSeq: number;
  resumeRequestSeq: number;
}

interface VoicePilotStoreState {
  bySessionId: Record<string, VoicePilotState>;
  enable: (sessionId: string, speakerLock?: boolean) => void;
  setSpeaker: (sessionId: string, speaker: SpeakerState) => void;
  disable: (sessionId: string) => void;
  markCloseNotified: (sessionId: string) => void;
  setWakeStatus: (sessionId: string, status: KeywordStatus) => void;
  requestPause: (sessionId: string) => void;
  requestResume: (sessionId: string) => void;
  setPhase: (sessionId: string, phase: VoicePilotPhase) => void;
  setError: (sessionId: string, error: string) => void;
  clearError: (sessionId: string) => void;
  setLastSpokenText: (sessionId: string, text: string) => void;
  setApproval: (sessionId: string, requestId: string | null) => void;
  setActivityLevel: (sessionId: string, level: number) => void;
  appendWaveform: (sessionId: string, bins: PcmWaveformBin[]) => void;
  clearWaveform: (sessionId: string) => void;
  resetAll: () => void;
}

export const DEFAULT_VOICE_PILOT_STATE: VoicePilotState = {
  enabled: false,
  closeNoticePending: false,
  speaker: "off",
  phase: "idle",
  error: null,
  lastSpokenText: "",
  approvalRequestId: null,
  activityLevel: 0,
  waveform: [],
  wakeStatus: "loading",
  pauseRequestSeq: 0,
  resumeRequestSeq: 0,
};

function clampActivityLevel(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.max(0, Math.min(1, level));
}

function ensureSession(
  state: VoicePilotStoreState,
  sessionId: string,
  update: (current: VoicePilotState) => VoicePilotState,
): Partial<VoicePilotStoreState> {
  const current = state.bySessionId[sessionId] ?? DEFAULT_VOICE_PILOT_STATE;
  return {
    bySessionId: {
      ...state.bySessionId,
      [sessionId]: update(current),
    },
  };
}

export const useVoicePilotStore = create<VoicePilotStoreState>()(
  devtools(
    (set) => ({
      bySessionId: {},

      enable: (sessionId, speakerLock = false) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            enabled: true,
            wakeStatus: "loading",
            speaker: speakerLock ? "loading" : "off",
            closeNoticePending: false,
            phase: "starting",
            error: null,
            waveform: [],
          })),
        ),

      disable: (sessionId) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            enabled: false,
            speaker: "off",
            closeNoticePending:
              current.closeNoticePending ||
              (current.enabled &&
                current.phase !== "starting" &&
                !["failed", "loading", "initializing", "retrying"].includes(current.speaker)),
            phase: "idle",
            error: null,
            approvalRequestId: null,
            activityLevel: 0,
            waveform: [],
          })),
        ),

      setSpeaker: (sessionId, speaker) =>
        set((state) =>
          ensureSession(state, sessionId, (current) =>
            current.enabled ? { ...current, speaker } : current,
          ),
        ),

      markCloseNotified: (sessionId) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({ ...current, closeNoticePending: false })),
        ),

      setWakeStatus: (sessionId, wakeStatus) =>
        set((state) => ensureSession(state, sessionId, (current) => ({ ...current, wakeStatus }))),

      requestPause: (sessionId) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            pauseRequestSeq: current.pauseRequestSeq + 1,
          })),
        ),

      requestResume: (sessionId) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            resumeRequestSeq: current.resumeRequestSeq + 1,
          })),
        ),

      setPhase: (sessionId, phase) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            phase,
            wakeStatus:
              phase === "standby" && current.phase !== phase ? "loading" : current.wakeStatus,
            error: phase === "error" ? current.error : null,
          })),
        ),

      setError: (sessionId, error) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            phase: "error",
            error,
            activityLevel: 0,
            waveform: [],
          })),
        ),

      clearError: (sessionId) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            error: null,
            phase: current.enabled && current.phase === "error" ? "starting" : current.phase,
          })),
        ),

      setLastSpokenText: (sessionId, text) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            lastSpokenText: text,
          })),
        ),

      setApproval: (sessionId, requestId) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            approvalRequestId: requestId,
          })),
        ),

      setActivityLevel: (sessionId, level) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            activityLevel: clampActivityLevel(level),
          })),
        ),

      appendWaveform: (sessionId, bins) => {
        if (bins.length === 0) return;
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            waveform: [...current.waveform, ...bins].slice(-VOICE_WAVEFORM_BIN_CAPACITY),
          })),
        );
      },

      clearWaveform: (sessionId) =>
        set((state) =>
          ensureSession(state, sessionId, (current) => ({
            ...current,
            waveform: [],
          })),
        ),

      resetAll: () => set({ bySessionId: {} }),
    }),
    { name: "voice-pilot-store" },
  ),
);
