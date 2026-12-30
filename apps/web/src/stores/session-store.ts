// 会话状态管理：会话列表、历史会话
// 选中态不在这里存, 由 URL (/chat/:id) 作为单一事实来源
import { createProxyStore } from "./proxy-store";
import { devtools } from "zustand/middleware";
import type { PtyGeometry } from "@/lib/pty-fit-geometry";
import type {
  ActiveSessionLayout,
  ActiveSessionLayoutChange,
  AgentStatusPayload,
  SessionInfo,
  RemoteSubagent,
  SessionExitInfo,
  HistorySession,
  PtyStatePayload,
} from "@dev-anywhere/shared";
import {
  readStorageValue,
  removeStorageValue,
  STORAGE_KEYS,
  writeStorageValue,
} from "@/lib/storage-keys";
import { useAppStore } from "./app-store";

export type HistoryLoadStatus = "idle" | "loading" | "loaded" | "error";

interface CodexActiveWriterConflict {
  activeWriterPid?: number;
}

export function sessionPreferenceKey(
  proxyId: string | null | undefined,
  sessionId: string,
): string | null {
  if (!proxyId || !sessionId) return null;
  return `${encodeURIComponent(proxyId)}:${encodeURIComponent(sessionId)}`;
}

function readSessionFlags(
  kind: "session" | "local",
  key: string,
  owner?: string,
): Record<string, boolean> {
  const raw = readStorageValue(kind, key);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const prefix = owner ? encodeURIComponent(owner) + ":" : "";
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, true] => entry[1] === true && entry[0].startsWith(prefix),
      ),
    );
  } catch {
    return {};
  }
}

function readSessionPreferences(owner?: string) {
  return {
    ptyAutoYesBySessionKey: readSessionFlags("session", STORAGE_KEYS.ptyAutoYesSessions, owner),
    voiceAutoStartBySessionKey: readSessionFlags(
      "local",
      STORAGE_KEYS.voicePilotAutoStartSessions,
      owner,
    ),
  };
}

function writeSessionFlags(
  kind: "session" | "local",
  key: string,
  value: Record<string, boolean>,
  ownerProxyId: string | null,
): void {
  // Another live slot may have changed its permissions since this bucket was
  // created. Replace only the owner's keys in the shared storage record.
  if (ownerProxyId) {
    const prefix = encodeURIComponent(ownerProxyId) + ":";
    const other = Object.entries(readSessionFlags(kind, key)).filter(
      ([id]) => !id.startsWith(prefix),
    );
    const own = Object.entries(value).filter(([id]) => id.startsWith(prefix));
    value = Object.fromEntries([...other, ...own]);
  }
  if (Object.keys(value).length === 0) removeStorageValue(kind, key);
  else writeStorageValue(kind, key, JSON.stringify(value));
}

function writeVoicePreferences(
  voiceAutoStartBySessionKey: Record<string, boolean>,
  ownerProxyId: string | null,
) {
  writeSessionFlags(
    "local",
    STORAGE_KEYS.voicePilotAutoStartSessions,
    voiceAutoStartBySessionKey,
    ownerProxyId,
  );
  return { voiceAutoStartBySessionKey };
}

function forgetVoicePreferences(
  state: SessionStoreState,
  sessionIds: string[] | undefined,
  proxyId = state.ownerProxyId ?? useAppStore.getState().selectedProxyId,
) {
  if (!proxyId || sessionIds?.length === 0) return;
  const prefix = encodeURIComponent(proxyId) + ":";
  const keys = sessionIds
    ? sessionIds.map((id) => prefix + encodeURIComponent(id))
    : Object.keys(state.voiceAutoStartBySessionKey).filter((key) => key.startsWith(prefix));
  if (sessionIds && !keys.some((key) => state.voiceAutoStartBySessionKey[key])) return;
  const next = { ...state.voiceAutoStartBySessionKey };
  for (const key of keys) delete next[key];
  return writeVoicePreferences(next, state.ownerProxyId ? proxyId : null);
}

function revokeProxyPreferences(state: SessionStoreState, proxyId: string) {
  const prefix = encodeURIComponent(proxyId) + ":";
  const ptyAutoYesBySessionKey = Object.fromEntries(
    Object.entries(state.ptyAutoYesBySessionKey).filter(([key]) => !key.startsWith(prefix)),
  );
  writeSessionFlags(
    "session",
    STORAGE_KEYS.ptyAutoYesSessions,
    ptyAutoYesBySessionKey,
    state.ownerProxyId ? proxyId : null,
  );
  return { ptyAutoYesBySessionKey, ...forgetVoicePreferences(state, undefined, proxyId) };
}

type LayoutSnapshot = {
  layout?: ActiveSessionLayout;
  revision: number;
  bindingId?: string;
  remoteSubagents?: RemoteSubagent[];
  subagentRevision?: number;
};
const emptyLayoutState = {
  remoteSubagents: [] as RemoteSubagent[],
  subagentRevision: -1,
  sessionLayout: undefined as ActiveSessionLayout | undefined,
  layoutRevision: 0,
  layoutBindingId: undefined as string | undefined,
  pendingLayoutChanges: [] as ActiveSessionLayoutChange[],
};

interface SessionStoreState extends Readonly<typeof emptyLayoutState> {
  ownerProxyId: string | null;
  bindOwner: (proxyId: string) => void;
  sessions: SessionInfo[];
  // 最近退出信息独立于活跃列表，由开发机随 session_list 提供，刷新后也可查看。
  recentExitsBySessionId: Record<string, SessionExitInfo>;
  // 首次 session_list envelope 到达前为 false; WS 断开或切换 proxy 时回退 false, 区分"加载中"与"真的没有会话"
  sessionListLoaded: boolean;
  // 已绑定新开发机但 session_list 尚未返回时保留目标名称，避免退化成无上下文的加载态。
  loadingProxyName: string | null;
  historySessions: HistorySession[];
  // 历史扫描独立于活跃 session_list 异步进行。不要把“请求尚未返回”渲染成“确实为空”。
  historyLoadStatus: HistoryLoadStatus;
  // 只在本机有更新的请求或作用域被回收时失效，后台请求仍然可以完成。
  historyLoadGeneration: number;
  // PTY 终端标题: Claude CLI 运行时会通过 OSC 0 改终端标题, proxy 抽取后转发 terminal_title
  // chat-header 为 PTY 模式优先展示这个字段, 空则回退到 cwd / sessionId
  ptyTitles: Record<string, string>;
  // 当前终端尺寸；手动调整等待回执时展示最后请求的尺寸，不持久化。
  ptyGeometryBySessionId: Record<string, PtyGeometry>;
  // PTY 语义元信息: terminal/proxy 从 OSC 等信号抽取。会话生命周期以 sessions[].state 为准。
  ptyStateBySessionId: Record<string, PtyStatePayload>;
  agentStatusBySessionId: Record<string, AgentStatusPayload>;
  // PTY "Always yes" 是用户对某个开发机上的某个会话做出的临时授权，不跟随页面路由重置。
  ptyAutoYesBySessionKey: Record<string, boolean>;
  voiceAutoStartBySessionKey: Record<string, boolean>;
  codexActiveWriterConflict: CodexActiveWriterConflict | null;

  setSessions: (
    sessions: SessionInfo[],
    recentExits?: SessionExitInfo[],
    snapshot?: LayoutSnapshot,
  ) => void;
  addSession: (session: SessionInfo) => void;
  removeSession: (sessionId: string) => void;
  // lastActive 可选：envelope session_status 会一并写入；agent_status 不修改主生命周期时间。
  updateSessionState: (sessionId: string, state: SessionInfo["state"], lastActive?: number) => void;
  setAgentStatus: (sessionId: string, status: AgentStatusPayload) => void;
  setPtyState: (sessionId: string, status: PtyStatePayload) => void;
  updateSessionName: (sessionId: string, name: string) => void;
  renameSession: (sessionId: string, name: string) => void;
  setPtyTitle: (sessionId: string, title: string) => void;
  setPtyGeometry: (sessionId: string, geometry: PtyGeometry | null) => void;
  setVoiceAutoStart: (sessionKey: string, enabled: boolean) => void;
  setPtyAutoYes: (sessionKey: string, enabled: boolean) => void;
  setHistorySessions: (sessions: HistorySession[]) => void;
  beginHistoryLoad: () => number;
  resolveHistoryLoad: (generation: number, sessions: HistorySession[]) => boolean;
  rejectHistoryLoad: (generation: number) => boolean;
  cancelHistoryLoad: (generation: number) => boolean;
  prepareForProxySwitch: (proxyName: string) => void;
  revokeProxyAuthorizations: (proxyId: string) => void;
  clearForProxyRemoval: (proxyId: string) => void;
  setCodexActiveWriterConflict: (conflict: CodexActiveWriterConflict | null) => void;
}

export const useSessionStore = createProxyStore<SessionStoreState>()(
  devtools(
    (set, get) => ({
      ...emptyLayoutState,
      ownerProxyId: null,
      sessions: [],
      recentExitsBySessionId: {},
      sessionListLoaded: false,
      loadingProxyName: null,
      historySessions: [],
      historyLoadStatus: "idle",
      historyLoadGeneration: 0,
      ptyTitles: {},
      ptyGeometryBySessionId: {},
      ptyStateBySessionId: {},
      agentStatusBySessionId: {},
      ...readSessionPreferences(),
      bindOwner: (ownerProxyId) => set({ ownerProxyId, ...readSessionPreferences(ownerProxyId) }),
      codexActiveWriterConflict: null,

      setSessions: (sessions, recentExits, snapshot) =>
        set((state) => {
          const activeSessionIds = new Set(sessions.map((session) => session.sessionId));
          const reset = !state.sessionListLoaded || state.layoutBindingId !== snapshot?.bindingId;
          return {
            sessions,
            ...((reset || (snapshot?.subagentRevision ?? -1) > state.subagentRevision) && {
              remoteSubagents: snapshot?.remoteSubagents ?? [],
              subagentRevision: snapshot?.subagentRevision ?? -1,
            }),
            sessionLayout: snapshot?.layout,
            layoutRevision: snapshot?.revision ?? 0,
            layoutBindingId: snapshot?.bindingId,
            pendingLayoutChanges:
              state.layoutBindingId === snapshot?.bindingId && state.sessionListLoaded
                ? state.pendingLayoutChanges
                : [],
            // An empty list during reconnect is not proof that a session ended.
            ...forgetVoicePreferences(state, [
              ...sessions
                .filter((item) => item.state === "terminated")
                .map((item) => item.sessionId),
              ...(recentExits ?? []).map((exit) => exit.sessionId),
            ]),
            ...(recentExits !== undefined
              ? {
                  recentExitsBySessionId: Object.fromEntries(
                    recentExits.map((exit) => [exit.sessionId, exit]),
                  ),
                }
              : {}),
            sessionListLoaded: true,
            loadingProxyName: null,
            agentStatusBySessionId: Object.fromEntries(
              Object.entries(state.agentStatusBySessionId).filter(([sid]) =>
                activeSessionIds.has(sid),
              ),
            ),
            ptyStateBySessionId: Object.fromEntries(
              Object.entries(state.ptyStateBySessionId).filter(([sid]) =>
                activeSessionIds.has(sid),
              ),
            ),
            ptyTitles: Object.fromEntries(
              Object.entries(state.ptyTitles).filter(([sid]) => activeSessionIds.has(sid)),
            ),
            ptyGeometryBySessionId: Object.fromEntries(
              Object.entries(state.ptyGeometryBySessionId).filter(([sid]) =>
                activeSessionIds.has(sid),
              ),
            ),
          };
        }),
      addSession: (session) =>
        set((state) =>
          state.sessions.some((existing) => existing.sessionId === session.sessionId)
            ? state
            : { sessions: [...state.sessions, session] },
        ),
      removeSession: (sessionId) =>
        set((state) => {
          const ptyAutoYesBySessionKey = Object.fromEntries(
            Object.entries(state.ptyAutoYesBySessionKey).filter(([key]) =>
              state.ownerProxyId
                ? key !== sessionPreferenceKey(state.ownerProxyId, sessionId)
                : !key.endsWith(`:${encodeURIComponent(sessionId)}`),
            ),
          );
          writeSessionFlags(
            "session",
            STORAGE_KEYS.ptyAutoYesSessions,
            ptyAutoYesBySessionKey,
            state.ownerProxyId,
          );
          return {
            ...forgetVoicePreferences(state, [sessionId]),
            sessions: state.sessions.filter((s) => s.sessionId !== sessionId),
            agentStatusBySessionId: Object.fromEntries(
              Object.entries(state.agentStatusBySessionId).filter(([sid]) => sid !== sessionId),
            ),
            ptyStateBySessionId: Object.fromEntries(
              Object.entries(state.ptyStateBySessionId).filter(([sid]) => sid !== sessionId),
            ),
            ptyTitles: Object.fromEntries(
              Object.entries(state.ptyTitles).filter(([sid]) => sid !== sessionId),
            ),
            ptyGeometryBySessionId: Object.fromEntries(
              Object.entries(state.ptyGeometryBySessionId).filter(([sid]) => sid !== sessionId),
            ),
            ptyAutoYesBySessionKey,
          };
        }),
      updateSessionState: (sessionId, newState, lastActive) =>
        set((state) => ({
          ...(newState === "terminated" && forgetVoicePreferences(state, [sessionId])),
          sessions: state.sessions.map((s) =>
            s.sessionId === sessionId
              ? {
                  ...s,
                  state: newState,
                  ...(lastActive !== undefined ? { lastActive } : {}),
                }
              : s,
          ),
        })),
      setAgentStatus: (sessionId, status) =>
        set((state) => {
          const current = state.agentStatusBySessionId[sessionId];
          if (current && current.seq > status.seq) return state;
          return {
            agentStatusBySessionId: {
              ...state.agentStatusBySessionId,
              [sessionId]: status,
            },
          };
        }),
      setPtyState: (sessionId, status) =>
        set((state) => {
          const current = state.ptyStateBySessionId[sessionId];
          if (current && current.seq > status.seq) {
            return state;
          }
          return {
            ptyStateBySessionId: {
              ...state.ptyStateBySessionId,
              [sessionId]: status,
            },
          };
        }),
      updateSessionName: (sessionId, name) =>
        set((state) => ({
          sessions: state.sessions.map((s) => (s.sessionId === sessionId ? { ...s, name } : s)),
        })),
      renameSession: (sessionId, name) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.sessionId === sessionId ? { ...s, name, nameLocked: true } : s,
          ),
        })),
      setPtyTitle: (sessionId, title) =>
        set((state) => ({
          ptyTitles: { ...state.ptyTitles, [sessionId]: title },
        })),
      setPtyGeometry: (sessionId, geometry) =>
        set((state) => {
          const current = state.ptyGeometryBySessionId[sessionId];
          if (geometry) {
            if (!state.sessions.some((session) => session.sessionId === sessionId)) return state;
            if (current?.cols === geometry.cols && current.rows === geometry.rows) return state;
            return {
              ptyGeometryBySessionId: { ...state.ptyGeometryBySessionId, [sessionId]: geometry },
            };
          }
          if (!current) return state;
          const next = { ...state.ptyGeometryBySessionId };
          delete next[sessionId];
          return { ptyGeometryBySessionId: next };
        }),
      setVoiceAutoStart: (sessionKey, enabled) =>
        set((state) => {
          const next = { ...state.voiceAutoStartBySessionKey };
          if (enabled) next[sessionKey] = true;
          else delete next[sessionKey];
          return writeVoicePreferences(next, state.ownerProxyId);
        }),
      setPtyAutoYes: (sessionKey, enabled) =>
        set((state) => {
          const ptyAutoYesBySessionKey = { ...state.ptyAutoYesBySessionKey };
          if (enabled) ptyAutoYesBySessionKey[sessionKey] = true;
          else delete ptyAutoYesBySessionKey[sessionKey];
          writeSessionFlags(
            "session",
            STORAGE_KEYS.ptyAutoYesSessions,
            ptyAutoYesBySessionKey,
            state.ownerProxyId,
          );
          return { ptyAutoYesBySessionKey };
        }),
      setHistorySessions: (sessions) =>
        set((state) => ({
          historySessions: sessions,
          historyLoadStatus: "loaded",
          historyLoadGeneration: state.historyLoadGeneration + 1,
        })),
      beginHistoryLoad: () => {
        const generation = get().historyLoadGeneration + 1;
        set({ historyLoadStatus: "loading", historyLoadGeneration: generation });
        return generation;
      },
      resolveHistoryLoad: (generation, sessions) => {
        if (get().historyLoadGeneration !== generation) return false;
        set({ historySessions: sessions, historyLoadStatus: "loaded" });
        return true;
      },
      rejectHistoryLoad: (generation) => {
        if (get().historyLoadGeneration !== generation) return false;
        set({ historyLoadStatus: "error" });
        return true;
      },
      cancelHistoryLoad: (generation) => {
        if (get().historyLoadGeneration !== generation) return false;
        set({ historyLoadStatus: "idle" });
        return true;
      },
      prepareForProxySwitch: (loadingProxyName) =>
        set((state) => ({
          ...emptyLayoutState,
          sessions: [],
          recentExitsBySessionId: {},
          sessionListLoaded: false,
          loadingProxyName,
          historySessions: [],
          historyLoadStatus: "idle",
          historyLoadGeneration: state.historyLoadGeneration + 1,
          ptyTitles: {},
          ptyGeometryBySessionId: {},
          ptyStateBySessionId: {},
          agentStatusBySessionId: {},
          codexActiveWriterConflict: null,
        })),
      revokeProxyAuthorizations: (proxyId) =>
        set((state) => revokeProxyPreferences(state, proxyId)),
      clearForProxyRemoval: (proxyId) =>
        set((state) => ({
          ...revokeProxyPreferences(state, proxyId),
          ...emptyLayoutState,
          sessions: [],
          recentExitsBySessionId: {},
          sessionListLoaded: false,
          loadingProxyName: null,
          historySessions: [],
          historyLoadStatus: "idle",
          historyLoadGeneration: state.historyLoadGeneration + 1,
          ptyTitles: {},
          ptyGeometryBySessionId: {},
          ptyStateBySessionId: {},
          agentStatusBySessionId: {},
          codexActiveWriterConflict: null,
        })),
      setCodexActiveWriterConflict: (codexActiveWriterConflict) =>
        set({ codexActiveWriterConflict }),
    }),
    { name: "session-store" },
  ),
);
