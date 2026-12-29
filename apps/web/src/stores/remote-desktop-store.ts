import type {
  RemoteDesktopAuthMethod,
  RemoteDesktopDisplay,
  RemoteDesktopPlatform,
  RemoteDesktopQuality,
} from "@dev-anywhere/shared";
import { create } from "zustand";
import {
  readStorageValue,
  removeStorageValue,
  STORAGE_KEYS,
  writeStorageValue,
} from "@/lib/storage-keys";

export type RemoteDesktopStatus =
  | "idle"
  | "probing"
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
  platform: RemoteDesktopPlatform | null;
  authMethods: RemoteDesktopAuthMethod[];
  status: RemoteDesktopStatus;
  setupReason: DesktopSetupReason | null;
  transport: RemoteDesktopTransport | null;
  quality: RemoteDesktopQuality;
  displays: RemoteDesktopDisplay[];
  activeDisplayId: string;
  switchingDisplay: boolean;
  unicodeRequested: boolean;
  scaleMode: RemoteDesktopScaleMode;
  controlMode: RemoteDesktopControlMode;
  clipboardSync: boolean;
  clipboardPending: boolean;
  clipboardStarting: boolean;
  unicodeNotice: boolean;
  locked: boolean;
  touchMode: RemoteDesktopTouchMode;
  username: string;
  authError: string | null;
  errorMessage: string | null;
  hasRenderedFrame: boolean;
  resolution: { width: number; height: number };
  sourceResolution: { width: number; height: number } | null;
}

type DesktopPreferences = Pick<RemoteDesktopSession, "quality" | "scaleMode" | "touchMode">;

const defaultPreferences: DesktopPreferences = {
  quality: "auto",
  scaleMode: "fit",
  touchMode: "trackpad",
};

function readPreferences(proxyId: string): DesktopPreferences {
  const raw = readStorageValue("local", STORAGE_KEYS.desktopPreferences(proxyId));
  if (!raw) return defaultPreferences;
  try {
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return defaultPreferences;
    const { quality, scaleMode, touchMode } = saved as Record<string, unknown>;
    return {
      quality:
        quality === "hd" || quality === "balanced" || quality === "smooth"
          ? quality
          : defaultPreferences.quality,
      scaleMode: scaleMode === "actual" ? scaleMode : defaultPreferences.scaleMode,
      touchMode: touchMode === "direct" ? touchMode : defaultPreferences.touchMode,
    };
  } catch {
    return defaultPreferences;
  }
}

function samePreferences(a: DesktopPreferences, b: DesktopPreferences) {
  return a.quality === b.quality && a.scaleMode === b.scaleMode && a.touchMode === b.touchMode;
}

function savePreferences(proxyId: string, session: RemoteDesktopSession) {
  const key = STORAGE_KEYS.desktopPreferences(proxyId);
  if (samePreferences(session, defaultPreferences)) {
    removeStorageValue("local", key);
    return;
  }
  const { quality, scaleMode, touchMode } = session;
  writeStorageValue("local", key, JSON.stringify({ quality, scaleMode, touchMode }));
}

function createSession(
  proxyId: string,
  preferences = readPreferences(proxyId),
): RemoteDesktopSession {
  const { quality, scaleMode, touchMode } = preferences;
  return {
    platform: null,
    authMethods: [],
    status: "probing",
    setupReason: null,
    transport: null,
    quality,
    displays: [],
    activeDisplayId: "all",
    switchingDisplay: false,
    unicodeRequested: false,
    scaleMode,
    controlMode: "view_only",
    clipboardSync: false,
    clipboardPending: false,
    clipboardStarting: false,
    unicodeNotice: false,
    locked: false,
    touchMode,
    username: "",
    authError: null,
    errorMessage: null,
    hasRenderedFrame: false,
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
        : { byProxyId: { ...state.byProxyId, [id]: createSession(id) } },
    ),
  update: (id, patch) =>
    set((state) => {
      const current = state.byProxyId[id];
      if (!current || !Object.hasOwn(state.byProxyId, id)) return state;
      const next = { ...current, ...patch };
      if (!samePreferences(current, next)) savePreferences(id, next);
      return { byProxyId: { ...state.byProxyId, [id]: next } };
    }),
  returnToAuth: (id, error) =>
    set((state) => {
      const current = selectRemoteDesktopSession(state, id);
      if (!current) return state;
      // Preserve only presentation preferences and the sign-in identity.
      const next = createSession(id, current);
      if (current.status === "setup_required" && current.setupReason && !error) {
        next.status = "setup_required";
        next.setupReason = current.setupReason;
      } else {
        next.status = "auth";
      }
      next.username = current.username;
      next.platform = current.platform;
      next.authMethods = current.authMethods;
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
