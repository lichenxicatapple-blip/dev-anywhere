// 命令列表缓存：slash command 列表和更新时间
import { createProxyStore } from "./proxy-store";
import { devtools } from "zustand/middleware";
import { isControlSlashCommand, type CommandEntry } from "@dev-anywhere/shared";

interface CommandStoreState {
  commands: CommandEntry[];
  lastUpdated: number;
  activeSessionId: string | null;
  commandsBySessionId: Record<string, CommandEntry[]>;

  setActiveSession: (sessionId: string | null) => void;
  setSessionCommands: (sessionId: string, commands: CommandEntry[]) => void;
  retainSessions: (ids: Set<string>) => void;
  clear: () => void;
}

export const useCommandStore = createProxyStore<CommandStoreState>()(
  devtools(
    (set) => ({
      commands: [],
      lastUpdated: 0,
      activeSessionId: null,
      commandsBySessionId: {},

      setActiveSession: (sessionId) =>
        set((state) => ({
          activeSessionId: sessionId,
          commands: sessionId === null ? [] : (state.commandsBySessionId[sessionId] ?? []),
          lastUpdated: Date.now(),
        })),

      setSessionCommands: (sessionId, entries) => {
        // Older proxies can still advertise terminal-only builtins.
        const commands = entries.filter((entry) => !isControlSlashCommand(entry.name));
        set((state) => ({
          commandsBySessionId: {
            ...state.commandsBySessionId,
            [sessionId]: commands,
          },
          ...(state.activeSessionId === sessionId ? { commands, lastUpdated: Date.now() } : {}),
        }));
      },
      retainSessions: (ids) =>
        set((state) => {
          const entries = Object.entries(state.commandsBySessionId);
          if (entries.every(([id]) => ids.has(id))) return state;
          const commandsBySessionId = Object.fromEntries(entries.filter(([id]) => ids.has(id)));
          return {
            commandsBySessionId,
            commands: (state.activeSessionId && commandsBySessionId[state.activeSessionId]) || [],
          };
        }),
      clear: () =>
        set({
          commands: [],
          lastUpdated: 0,
          activeSessionId: null,
          commandsBySessionId: {},
        }),
    }),
    { name: "command-store" },
  ),
);
