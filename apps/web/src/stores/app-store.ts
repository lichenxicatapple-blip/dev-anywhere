// 应用级状态管理：连接状态、选中代理、客户端标识、AppPhase 状态机
import { create, createStore, type StateCreator } from "zustand";
import { devtools } from "zustand/middleware";
import type { ProxyInfo, TerminalShellOption } from "@dev-anywhere/shared";
import {
  DEFAULT_CHAT_CONTENT_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_CHAT_FONT_SIZE,
  MIN_CHAT_FONT_SIZE,
} from "@/lib/chat-font-size";
import {
  readStorageValue,
  removeStorageValue,
  STORAGE_KEYS,
  writeStorageValue,
} from "@/lib/storage-keys";
import {
  applyThemePreference,
  readThemePreference,
  writeThemePreference,
  type ThemePreference,
} from "@/lib/theme-preference";
import type { BrowserAuth } from "@/lib/device-auth";
import type { RelayProtocolIssue } from "@/lib/relay-protocol-admission";

type AppPhase =
  | "connecting"
  | "registering"
  | "reconnecting"
  | "proxy_selecting"
  | "session_browsing"
  | "chatting";

interface PendingToast {
  kind: "error" | "info" | "success";
  message: string;
}

interface ProxySwitchTarget {
  proxyId: string;
  name: string;
}

export type InputModePreference = "auto" | "touch" | "hardware";
export type RelayConnectionIssue = "unreachable" | "disconnected" | RelayProtocolIssue;
type AdaptiveInputModality = "unknown" | "touch" | "hardware";

export const DEFAULT_SIDEBAR_WIDTH = 280;
export const MIN_SIDEBAR_WIDTH = 232;
export const MAX_SIDEBAR_WIDTH = 480;

export function clampSidebarWidth(width: number, viewportWidth?: number): number {
  const viewportMax =
    typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 0
      ? Math.max(MIN_SIDEBAR_WIDTH, Math.floor(viewportWidth * 0.5))
      : MAX_SIDEBAR_WIDTH;
  const upper = Math.min(MAX_SIDEBAR_WIDTH, viewportMax);
  const value = Number.isFinite(width) ? Math.round(width) : DEFAULT_SIDEBAR_WIDTH;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(upper, value));
}

interface ProxyConnectionState {
  phase: AppPhase;
  phaseBeforeDisconnect: AppPhase | null;
  connected: boolean;
  proxyOnline: boolean;
  selectedProxyId: string | null;
  selectedProxyName: string | null;
  terminalShells: TerminalShellOption[] | null;
  terminalShellsLoaded: boolean;
  relayConnectionIssue: RelayConnectionIssue | null;
  setConnected: (connected: boolean) => void;
  setProxy: (proxyId: string | null, proxyName: string | null) => void;
  setTerminalShells: (shells: TerminalShellOption[] | undefined) => void;
  setProxyOnline: (online: boolean) => void;
  setRelayConnectionIssue: (issue: RelayConnectionIssue | null) => void;
  setPhase: (phase: AppPhase) => void;
  transitionToPhase: (next: AppPhase) => void;
}

interface AppStoreState extends ProxyConnectionState {
  // 用户主动切换开发机时的临时目标；重连不使用此状态，避免把两种流程混在一起。
  proxySwitchTarget: ProxySwitchTarget | null;
  proxies: ProxyInfo[];
  // 首次 proxy_list_response 到达前为 false; WS 断开回退 false, 区分"加载中"与"真的没有 proxy"
  proxyListLoaded: boolean;
  clientId: string;
  relayUrl: string;
  relayAuth: BrowserAuth | null;
  ptyFontSize: number;
  chatContentFontSize: number;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  themePreference: ThemePreference;
  latencyMonitorEnabled: boolean;
  sessionIdleNotificationsEnabled: boolean;
  inputModePreference: InputModePreference;
  adaptiveInputModality: AdaptiveInputModality;
  ptyScrollTraceEnabled: boolean;
  // 启动早期产生的通知先进入队列，等通知容器就绪后再展示。
  pendingToast: PendingToast | null;

  setClientId: (clientId: string) => void;
  setProxySwitchTarget: (target: ProxySwitchTarget | null) => void;
  setRelayUrl: (url: string) => void;
  setProxies: (proxies: ProxyInfo[]) => void;
  invalidateProxyList: () => void;
  setPtyFontSize: (fontSize: number) => void;
  adjustPtyFontSize: (delta: number) => void;
  resetPtyFontSize: () => void;
  setChatContentFontSize: (fontSize: number) => void;
  adjustChatContentFontSize: (delta: number) => void;
  resetChatContentFontSize: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebarCollapsed: () => void;
  setSidebarWidth: (width: number) => void;
  resetSidebarWidth: () => void;
  setThemePreference: (theme: ThemePreference) => void;
  setLatencyMonitorEnabled: (enabled: boolean) => void;
  setSessionIdleNotificationsEnabled: (enabled: boolean) => void;
  setInputModePreference: (preference: InputModePreference) => void;
  setAdaptiveInputModality: (modality: AdaptiveInputModality) => void;
  setPtyScrollTraceEnabled: (enabled: boolean) => void;
  setPendingToast: (toast: PendingToast | null) => void;
}

// clientId 必须 per-tab 独立，否则同 origin 多 tab 共享同 id 时，后连的
// client_register 会在 relay 侧覆盖 binding.ws，导致 broadcast 只到最后一个 tab
function loadClientId(): string {
  const stored = readStorageValue("session", STORAGE_KEYS.clientId);
  if (stored) return stored;
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  writeStorageValue("session", STORAGE_KEYS.clientId, id);
  return id;
}

function cleanStorageForPhaseTransition(_prev: AppPhase, next: AppPhase): void {
  if (next === "proxy_selecting") {
    removeStorageValue("local", STORAGE_KEYS.proxyId);
  }
}

function clampChatFontSize(value: number): number {
  return Math.max(MIN_CHAT_FONT_SIZE, Math.min(MAX_CHAT_FONT_SIZE, Math.round(value)));
}

function loadStoredFontSize(key: string, fallback: number): number {
  const raw = readStorageValue("local", key);
  if (raw === null || raw.trim() === "") return fallback;
  const stored = Number(raw);
  return Number.isFinite(stored) ? clampChatFontSize(stored) : fallback;
}

function loadPtyFontSize(): number {
  return loadStoredFontSize(STORAGE_KEYS.ptyFontSize, DEFAULT_TERMINAL_FONT_SIZE);
}

function loadChatContentFontSize(): number {
  return loadStoredFontSize(STORAGE_KEYS.chatContentFontSize, DEFAULT_CHAT_CONTENT_FONT_SIZE);
}

function loadSidebarCollapsed(): boolean {
  return readStorageValue("local", STORAGE_KEYS.sidebarCollapsed) === "1";
}

function loadSidebarWidth(): number {
  const raw = readStorageValue("local", STORAGE_KEYS.sidebarWidth);
  if (raw === null || raw.trim() === "") return DEFAULT_SIDEBAR_WIDTH;
  const stored = Number(raw);
  return Number.isFinite(stored) ? clampSidebarWidth(stored) : DEFAULT_SIDEBAR_WIDTH;
}

function loadLatencyMonitorEnabled(): boolean {
  return readStorageValue("local", STORAGE_KEYS.latencyMonitorEnabled) === "1";
}

function loadSessionIdleNotificationsEnabled(): boolean {
  return readStorageValue("local", STORAGE_KEYS.sessionIdleNotificationsEnabled) === "1";
}

function isInputModePreference(value: string | null): value is InputModePreference {
  return value === "auto" || value === "touch" || value === "hardware";
}

function loadInputModePreference(): InputModePreference {
  const stored = readStorageValue("local", STORAGE_KEYS.inputModePreference);
  return isInputModePreference(stored) ? stored : "auto";
}

function loadAdaptiveInputModality(): AdaptiveInputModality {
  const stored = readStorageValue("session", STORAGE_KEYS.adaptiveInputModality);
  return stored === "touch" || stored === "hardware" ? stored : "unknown";
}

function loadPtyScrollTraceEnabled(): boolean {
  return readStorageValue("local", STORAGE_KEYS.ptyScrollTraceEnabled) === "1";
}

// Connection state is private to a WebSocket. Preferences, authentication,
// the device list and navigation intent remain shared by the page.
const connectionSlice: StateCreator<ProxyConnectionState> = (set, get) => ({
  phase: "connecting",
  phaseBeforeDisconnect: null,
  connected: false,
  proxyOnline: false,
  selectedProxyId: null,
  selectedProxyName: null,
  terminalShells: null,
  terminalShellsLoaded: false,
  relayConnectionIssue: null,
  setConnected: (connected) =>
    set({
      connected,
      ...(!connected ? { terminalShells: null, terminalShellsLoaded: false } : {}),
    }),
  setProxy: (proxyId, proxyName) =>
    set((state) => ({
      selectedProxyId: proxyId,
      selectedProxyName: proxyName,
      ...(proxyId !== state.selectedProxyId || !proxyId
        ? { terminalShells: null, terminalShellsLoaded: false }
        : {}),
    })),
  setTerminalShells: (shells) =>
    set({ terminalShells: shells?.length ? shells : null, terminalShellsLoaded: true }),
  setProxyOnline: (online) =>
    set({
      proxyOnline: online,
      ...(!online ? { terminalShells: null, terminalShellsLoaded: false } : {}),
    }),
  setRelayConnectionIssue: (issue) => set({ relayConnectionIssue: issue }),
  setPhase: (phase) => {
    const phaseBeforeDisconnect =
      phase === "reconnecting" ? get().phase : get().phaseBeforeDisconnect;
    set({ phase, phaseBeforeDisconnect });
  },
  transitionToPhase: (next) => {
    const prev = get().phase;
    cleanStorageForPhaseTransition(prev, next);
    const phaseBeforeDisconnect = next === "reconnecting" ? prev : get().phaseBeforeDisconnect;
    set({ phase: next, phaseBeforeDisconnect });
  },
});

export function createProxyConnection() {
  return createStore(connectionSlice);
}

export const useAppStore = create<AppStoreState>()(
  devtools(
    (set, get, api) => ({
      ...connectionSlice(set, get, api),
      proxySwitchTarget: null,
      proxies: [],
      proxyListLoaded: false,
      clientId: loadClientId(),
      relayUrl: "",
      relayAuth: null,
      ptyFontSize: loadPtyFontSize(),
      chatContentFontSize: loadChatContentFontSize(),
      sidebarCollapsed: loadSidebarCollapsed(),
      sidebarWidth: loadSidebarWidth(),
      themePreference: readThemePreference(),
      latencyMonitorEnabled: loadLatencyMonitorEnabled(),
      sessionIdleNotificationsEnabled: loadSessionIdleNotificationsEnabled(),
      inputModePreference: loadInputModePreference(),
      adaptiveInputModality: loadAdaptiveInputModality(),
      ptyScrollTraceEnabled: loadPtyScrollTraceEnabled(),
      pendingToast: null,

      setClientId: (clientId) => {
        writeStorageValue("session", STORAGE_KEYS.clientId, clientId);
        set({ clientId });
      },
      setPendingToast: (toast) => set({ pendingToast: toast }),
      setProxySwitchTarget: (proxySwitchTarget) => set({ proxySwitchTarget }),
      setRelayUrl: (url) => set({ relayUrl: url }),
      setPtyFontSize: (fontSize) => {
        const next = clampChatFontSize(fontSize);
        writeStorageValue("local", STORAGE_KEYS.ptyFontSize, String(next));
        set({ ptyFontSize: next });
      },
      adjustPtyFontSize: (delta) => {
        const next = clampChatFontSize(get().ptyFontSize + delta);
        writeStorageValue("local", STORAGE_KEYS.ptyFontSize, String(next));
        set({ ptyFontSize: next });
      },
      resetPtyFontSize: () => {
        writeStorageValue("local", STORAGE_KEYS.ptyFontSize, String(DEFAULT_TERMINAL_FONT_SIZE));
        set({ ptyFontSize: DEFAULT_TERMINAL_FONT_SIZE });
      },
      setChatContentFontSize: (fontSize) => {
        const next = clampChatFontSize(fontSize);
        writeStorageValue("local", STORAGE_KEYS.chatContentFontSize, String(next));
        set({ chatContentFontSize: next });
      },
      adjustChatContentFontSize: (delta) => {
        const next = clampChatFontSize(get().chatContentFontSize + delta);
        writeStorageValue("local", STORAGE_KEYS.chatContentFontSize, String(next));
        set({ chatContentFontSize: next });
      },
      resetChatContentFontSize: () => {
        writeStorageValue(
          "local",
          STORAGE_KEYS.chatContentFontSize,
          String(DEFAULT_CHAT_CONTENT_FONT_SIZE),
        );
        set({ chatContentFontSize: DEFAULT_CHAT_CONTENT_FONT_SIZE });
      },
      setSidebarCollapsed: (collapsed) => {
        writeStorageValue("local", STORAGE_KEYS.sidebarCollapsed, collapsed ? "1" : "0");
        set({ sidebarCollapsed: collapsed });
      },
      toggleSidebarCollapsed: () => {
        const next = !get().sidebarCollapsed;
        writeStorageValue("local", STORAGE_KEYS.sidebarCollapsed, next ? "1" : "0");
        set({ sidebarCollapsed: next });
      },
      setSidebarWidth: (width) => {
        const next = clampSidebarWidth(width);
        writeStorageValue("local", STORAGE_KEYS.sidebarWidth, String(next));
        set({ sidebarWidth: next });
      },
      resetSidebarWidth: () => {
        writeStorageValue("local", STORAGE_KEYS.sidebarWidth, String(DEFAULT_SIDEBAR_WIDTH));
        set({ sidebarWidth: DEFAULT_SIDEBAR_WIDTH });
      },
      setThemePreference: (theme) => {
        writeThemePreference(theme);
        applyThemePreference(theme);
        set({ themePreference: theme });
      },
      setLatencyMonitorEnabled: (enabled) => {
        writeStorageValue("local", STORAGE_KEYS.latencyMonitorEnabled, enabled ? "1" : "0");
        set({ latencyMonitorEnabled: enabled });
      },
      setSessionIdleNotificationsEnabled: (enabled) => {
        writeStorageValue(
          "local",
          STORAGE_KEYS.sessionIdleNotificationsEnabled,
          enabled ? "1" : "0",
        );
        set({ sessionIdleNotificationsEnabled: enabled });
      },
      setInputModePreference: (preference) => {
        writeStorageValue("local", STORAGE_KEYS.inputModePreference, preference);
        set({ inputModePreference: preference });
      },
      setAdaptiveInputModality: (modality) => {
        writeStorageValue("session", STORAGE_KEYS.adaptiveInputModality, modality);
        set({ adaptiveInputModality: modality });
      },
      setPtyScrollTraceEnabled: (enabled) => {
        writeStorageValue("local", STORAGE_KEYS.ptyScrollTraceEnabled, enabled ? "1" : "0");
        set({ ptyScrollTraceEnabled: enabled });
      },
      setProxies: (proxies) => set({ proxies, proxyListLoaded: true }),
      invalidateProxyList: () => set({ proxies: [], proxyListLoaded: false }),
    }),
    { name: "app-store" },
  ),
);
