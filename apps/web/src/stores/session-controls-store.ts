import { createProxyStore } from "./proxy-store";
import type { SessionControlsState } from "@dev-anywhere/shared";

interface SessionControlsStore {
  bySessionId: Record<string, SessionControlsState>;
  setControls: (sessionId: string, controls?: SessionControlsState) => void;
  retainSessions: (activeIds: Set<string>) => void;
  clear: () => void;
}

export const useSessionControlsStore = createProxyStore<SessionControlsStore>()((set) => ({
  bySessionId: {},
  setControls: (sessionId, controls) =>
    set((state) => {
      if (state.bySessionId[sessionId] === controls) return state;
      const bySessionId = { ...state.bySessionId };
      if (controls) bySessionId[sessionId] = controls;
      else delete bySessionId[sessionId];
      return { bySessionId };
    }),
  retainSessions: (activeIds) =>
    set((state) => {
      const entries = Object.entries(state.bySessionId);
      if (entries.every(([id]) => activeIds.has(id))) return state;
      return { bySessionId: Object.fromEntries(entries.filter(([id]) => activeIds.has(id))) };
    }),
  clear: () => set({ bySessionId: {} }),
}));
