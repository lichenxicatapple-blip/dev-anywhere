import { createContext, useContext } from "react";
import type { createVoicePilotControls } from "./voice-pilot-session";

export const VoicePilotContext = createContext<ReturnType<typeof createVoicePilotControls> | null>(
  null,
);
export function useVoicePilotControls() {
  return useContext(VoicePilotContext);
}
