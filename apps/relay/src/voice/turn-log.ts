import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { VoiceTurnDiagnosticEntry } from "./realtime-turns.js";

const MAX_LOG_BYTES = 2 * 1024 * 1024;

type VoiceRuntimeDiagnosticEntry =
  | VoiceTurnDiagnosticEntry
  | {
      event:
        | "speak_stream"
        | "speak_text"
        | "agent_event"
        | "tts_started"
        | "tts_finished"
        | "tts_error"
        | "tts_cancel"
        | "discard_pending"
        | "session_context";
      streamId?: string;
      replyId?: string;
      playbackId?: string;
      chunkChars?: number;
      contentChars?: number;
      final?: boolean;
      dropped?: boolean;
      bytes?: number;
      kind?: string;
      source?: string;
      interrupted?: boolean;
      code?: string;
      reason?: string;
      agentBusy?: boolean;
      ttsPlaying?: boolean;
      speakerLockEnabled?: boolean;
      hasApproval?: boolean;
      lastAssistantChars?: number;
    };

type VoiceTurnLogRecord = VoiceRuntimeDiagnosticEntry & {
  timestamp: string;
  sessionId: string;
  sessionTitle?: string;
  dialogId?: string;
  wavFile?: string;
};

type VoiceTurnLogger = (
  session: Pick<VoiceTurnLogRecord, "sessionId" | "sessionTitle" | "dialogId" | "wavFile">,
  entry: VoiceRuntimeDiagnosticEntry,
) => void;

export function createVoiceTurnLogger(dataDir?: string): VoiceTurnLogger | undefined {
  if (!dataDir || process.env.RELAY_VOICE_DIAGNOSTICS !== "1") return undefined;
  const file = join(dataDir, "voice-turns.ndjson");
  let dirReady = false;

  return (session, entry) => {
    try {
      if (!dirReady) {
        mkdirSync(dirname(file), { recursive: true });
        dirReady = true;
      }
      try {
        if (statSync(file).size >= MAX_LOG_BYTES) {
          renameSync(file, file + ".1");
        }
      } catch {
        // File does not exist yet on first write.
      }
      const record: VoiceTurnLogRecord = {
        timestamp: new Date().toISOString(),
        sessionId: session.sessionId,
        dialogId: session.dialogId,
        wavFile: session.wavFile,
        ...(session.sessionTitle ? { sessionTitle: session.sessionTitle } : {}),
        ...entry,
      };
      appendFileSync(file, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
      chmodSync(file, 0o600);
    } catch {
      // Diagnostic logging must never interrupt a live voice session.
    }
  };
}
