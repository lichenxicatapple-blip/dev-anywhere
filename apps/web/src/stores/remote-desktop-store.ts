import type {
  DesktopVersion,
  RemoteDesktopDisplay,
  RemoteDesktopQuality,
} from "@dev-anywhere/shared";
import { create } from "zustand";

export type RemoteDesktopStatus =
  | "idle"
  | "setup_required"
  | "auth"
  | "connecting"
  | "streaming"
  | "paused"
  | "reconnecting"
  | "error";

export type RemoteDesktopTransport = "p2p" | "relay";
export type { RemoteDesktopQuality };
export type RemoteDesktopScaleMode = "fit" | "actual";
export type RemoteDesktopControlMode = "controlling" | "view_only";
export type RemoteDesktopTouchMode = "trackpad" | "direct";

export type DesktopSetupReason =
  | "setup_required"
  | "desktop_login_required"
  | "missing_tools"
  | "platform_unsupported"
  | "unsupported_server"
  | "unsupported"
  | "insecure"
  | "compile_failed"
  | "transport";

export interface RemoteDesktopSession {
  status: RemoteDesktopStatus;
  setupReason: DesktopSetupReason | null;
  transport: RemoteDesktopTransport;
  quality: RemoteDesktopQuality;
  desktopVersion: DesktopVersion;
  displays: RemoteDesktopDisplay[];
  activeDisplayId: string;
  resuming: boolean;
  unicodeRequested: boolean;
  scaleMode: RemoteDesktopScaleMode;
  controlMode: RemoteDesktopControlMode;
  supportsClipboardSync: boolean;
  clipboardSync: boolean;
  clipboardPending: boolean;
  clipboardStarting: boolean;
  unicodeNotice: boolean;
  locked: boolean;
  touchMode: RemoteDesktopTouchMode;
  username: string;
  authError: string | null;
  errorMessage: string | null;
  reconnectAttempt: number;
  resolution: { width: number; height: number };
  sourceResolution: { width: number; height: number } | null;
}

function createSession(): RemoteDesktopSession {
  return {
    status: "connecting",
    setupReason: null,
    transport: "relay",
    quality: "auto",
    desktopVersion: 1,
    displays: [],
    activeDisplayId: "all",
    resuming: false,
    unicodeRequested: false,
    scaleMode: "fit",
    controlMode: "view_only",
    supportsClipboardSync: false,
    clipboardSync: false,
    clipboardPending: false,
    clipboardStarting: false,
    unicodeNotice: false,
    locked: false,
    touchMode: "trackpad",
    username: "",
    authError: null,
    errorMessage: null,
    reconnectAttempt: 0,
    resolution: { width: 1, height: 1 },
    sourceResolution: null,
  };
}

interface RemoteDesktopStoreState {
  byProxyId: Record<string, RemoteDesktopSession>;
  open: (proxyId: string) => void;
  update: (proxyId: string, patch: Partial<RemoteDesktopSession>) => void;
  returnToAuth: (proxyId: string, error?: string) => void;
  disconnect: (proxyId: string) => void;
}

// Presentation only. Credentials, tickets and grants never enter Zustand or state dumps.
export const useRemoteDesktopStore = create<RemoteDesktopStoreState>((set) => ({
  byProxyId: {},
  open: (id) =>
    set((state) =>
      selectRemoteDesktopSession(state, id)
        ? state
        : { byProxyId: { ...state.byProxyId, [id]: createSession() } },
    ),
  update: (id, patch) =>
    set((state) => {
      const current = state.byProxyId[id];
      return current
        ? { byProxyId: { ...state.byProxyId, [id]: { ...current, ...patch } } }
        : state;
    }),
  returnToAuth: (id, error) =>
    set((state) => {
      const current = selectRemoteDesktopSession(state, id);
      if (!current) return state;
      // Preserve only presentation preferences and the sign-in identity.
      const next = createSession();
      next.status = "auth";
      next.username = current.username;
      next.scaleMode = current.scaleMode;
      next.touchMode = current.touchMode;
      next.authError = error ?? current.authError;
      return { byProxyId: { ...state.byProxyId, [id]: next } };
    }),
  disconnect: (id) =>
    set((state) => {
      if (!Object.hasOwn(state.byProxyId, id)) return state;
      const byProxyId = { ...state.byProxyId };
      delete byProxyId[id];
      return { byProxyId };
    }),
}));

export function selectRemoteDesktopSession(
  state: RemoteDesktopStoreState,
  proxyId: string | null | undefined,
): RemoteDesktopSession | null {
  if (!proxyId || !Object.hasOwn(state.byProxyId, proxyId)) return null;
  const session = state.byProxyId[proxyId];
  return session && session.status !== "idle" ? session : null;
}
