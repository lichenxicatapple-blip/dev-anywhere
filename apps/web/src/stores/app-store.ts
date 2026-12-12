// 应用级状态管理：连接状态、选中代理、客户端标识、AppPhase 状态机
import { create } from "zustand";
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
import type { RelayClientAuthIssue } from "@/lib/relay-client-auth";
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

interface AppStoreState {
  phase: AppPhase;
  phaseBeforeDisconnect: AppPhase | null;
  connected: boolean;
  proxyOnline: boolean;
  selectedProxyId: string | null;
  selectedProxyName: string | null;
  terminalShells: TerminalShellOption[] | null;
  terminalShellsLoaded: boolean;
  // 用户主动切换开发机时的临时目标；重连不使用此状态，避免把两种流程混在一起。
  proxySwitchTarget: ProxySwitchTarget | null;
  proxies: ProxyInfo[];
  // 首次 proxy_list_response 到达前为 false; WS 断开回退 false, 区分"加载中"与"真的没有 proxy"
  proxyListLoaded: boolean;
  clientId: string;
  relayUrl: string;
  relayClientAuthIssue: RelayClientAuthIssue | null;
  relayConnectionIssue: RelayConnectionIssue | null;
  ptyFontSize: number;
  chatContentFontSize: number;
  sidebarCollapsed: boolean;
  themePreference: ThemePreference;
  cloudflareFileTransferEnabled: boolean;
  setCloudflareFileTransferEnabled: (enabled: boolean) => void;
  fileTransferThresholdBytes: number;
  setFileTransferThresholdBytes: (bytes: number) => void;
  voiceSpeakerLock: boolean;
  setVoiceSpeakerLock: (enabled: boolean) => void;
  latencyMonitorEnabled: boolean;
  sessionIdleNotificationsEnabled: boolean;
  inputModePreference: InputModePreference;
  adaptiveInputModality: AdaptiveInputModality;
  ptyScrollTraceEnabled: boolean;
  // 启动早期产生的通知先进入队列，等通知容器就绪后再展示。
  pendingToast: PendingToast | null;

  setConnected: (connected: boolean) => void;
  setClientId: (clientId: string) => void;
  setProxy: (proxyId: string | null, proxyName: string | null) => void;
  setTerminalShells: (shells: TerminalShellOption[] | undefined) => void;
  setProxySwitchTarget: (target: ProxySwitchTarget | null) => void;
  setProxyOnline: (online: boolean) => void;
  setRelayUrl: (url: string) => void;
  setRelayClientAuthIssue: (issue: RelayClientAuthIssue | null) => void;
  setRelayConnectionIssue: (issue: RelayConnectionIssue | null) => void;
  setPhase: (phase: AppPhase) => void;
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
  setThemePreference: (theme: ThemePreference) => void;
  setLatencyMonitorEnabled: (enabled: boolean) => void;
  setSessionIdleNotificationsEnabled: (enabled: boolean) => void;
  setInputModePreference: (preference: InputModePreference) => void;
  setAdaptiveInputModality: (modality: AdaptiveInputModality) => void;
  setPtyScrollTraceEnabled: (enabled: boolean) => void;
  setPendingToast: (toast: PendingToast | null) => void;
  transitionToPhase: (next: AppPhase) => void;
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

export const BYTES_PER_MB = 1_000_000;

function loadFileTransferThresholdBytes(): number {
  const raw = readStorageValue("local", STORAGE_KEYS.fileTransferThresholdBytes);
  const bytes = raw?.trim() ? Number(raw) : NaN;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 4 * BYTES_PER_MB;
}

export function shouldUseRelayForSmallFile(size: number | undefined): boolean {
  const { cloudflareFileTransferEnabled, fileTransferThresholdBytes } = useAppStore.getState();
  return cloudflareFileTransferEnabled && (size ?? 0) <= fileTransferThresholdBytes;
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

export const useAppStore = create<AppStoreState>()(
  devtools(
    (set, get) => ({
      phase: "connecting",
      phaseBeforeDisconnect: null,
      connected: false,
      proxyOnline: false,
      selectedProxyId: null,
      selectedProxyName: null,
      terminalShells: null,
      terminalShellsLoaded: false,
      proxySwitchTarget: null,
      proxies: [],
      proxyListLoaded: false,
      clientId: loadClientId(),
      relayUrl: "",
      relayClientAuthIssue: null,
      relayConnectionIssue: null,
      ptyFontSize: loadPtyFontSize(),
      chatContentFontSize: loadChatContentFontSize(),
      sidebarCollapsed: loadSidebarCollapsed(),
      themePreference: readThemePreference(),
      cloudflareFileTransferEnabled:
        readStorageValue("local", STORAGE_KEYS.cloudflareFileTransferEnabled) === "1",
      fileTransferThresholdBytes: loadFileTransferThresholdBytes(),
      voiceSpeakerLock: readStorageValue("local", STORAGE_KEYS.voiceSpeakerLock) === "1",
      setVoiceSpeakerLock: (enabled) => {
        writeStorageValue("local", STORAGE_KEYS.voiceSpeakerLock, enabled ? "1" : "0");
        set({ voiceSpeakerLock: enabled });
      },
      latencyMonitorEnabled: loadLatencyMonitorEnabled(),
      sessionIdleNotificationsEnabled: loadSessionIdleNotificationsEnabled(),
      inputModePreference: loadInputModePreference(),
      adaptiveInputModality: loadAdaptiveInputModality(),
      ptyScrollTraceEnabled: loadPtyScrollTraceEnabled(),
      pendingToast: null,

      setConnected: (connected) =>
        set({
          connected,
          ...(!connected ? { terminalShells: null, terminalShellsLoaded: false } : {}),
        }),
      setClientId: (clientId) => {
        writeStorageValue("session", STORAGE_KEYS.clientId, clientId);
        set({ clientId });
      },
      setPendingToast: (toast) => set({ pendingToast: toast }),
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
      setProxySwitchTarget: (proxySwitchTarget) => set({ proxySwitchTarget }),
      setProxyOnline: (online) =>
        set({
          proxyOnline: online,
          ...(!online ? { terminalShells: null, terminalShellsLoaded: false } : {}),
        }),
      setRelayUrl: (url) => set({ relayUrl: url }),
      setRelayClientAuthIssue: (issue) => set({ relayClientAuthIssue: issue }),
      setRelayConnectionIssue: (issue) => set({ relayConnectionIssue: issue }),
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
      setThemePreference: (theme) => {
        writeThemePreference(theme);
        applyThemePreference(theme);
        set({ themePreference: theme });
      },
      setCloudflareFileTransferEnabled: (enabled) => {
        writeStorageValue("local", STORAGE_KEYS.cloudflareFileTransferEnabled, enabled ? "1" : "0");
        set({ cloudflareFileTransferEnabled: enabled });
      },
      setFileTransferThresholdBytes: (bytes) => {
        if (!Number.isSafeInteger(bytes) || bytes < 0) return;
        writeStorageValue("local", STORAGE_KEYS.fileTransferThresholdBytes, String(bytes));
        set({ fileTransferThresholdBytes: bytes });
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
      setPhase: (phase) => {
        const phaseBeforeDisconnect =
          phase === "reconnecting" ? get().phase : get().phaseBeforeDisconnect;
        set({ phase, phaseBeforeDisconnect });
      },
      setProxies: (proxies) => set({ proxies, proxyListLoaded: true }),
      invalidateProxyList: () => set({ proxies: [], proxyListLoaded: false }),
      transitionToPhase: (next) => {
        const prev = get().phase;
        cleanStorageForPhaseTransition(prev, next);
        const phaseBeforeDisconnect = next === "reconnecting" ? prev : get().phaseBeforeDisconnect;
        set({ phase: next, phaseBeforeDisconnect });
      },
    }),
    { name: "app-store" },
  ),
);
