import { createContext, useContext } from "react";
import type { SessionInfo } from "@dev-anywhere/shared";
import type { createVoicePilotControls } from "./voice-pilot-session";

export function supportsVoiceAutoStart(session: SessionInfo | undefined) {
  return session?.kind === "agent" && session.mode === "json" && session.state !== "terminated";
}

export type VoicePilotControls = ReturnType<typeof createVoicePilotControls> & {
  startOnEntry(id: string, source: "gesture" | "menu" | "route"): void;
};

export const VoicePilotContext = createContext<VoicePilotControls | null>(null);
export function useVoicePilotControls() {
  return useContext(VoicePilotContext);
}
