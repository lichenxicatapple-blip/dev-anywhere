import { useEffect, useRef } from "react";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import { useAppStore } from "@/stores/app-store";
import type { WebSocketManager } from "@/services/websocket";
import type { RelayClient } from "@/services/relay-client";
import { ProxyPool } from "@/services/proxy-pool";
import { proxyPool, setProxyPool } from "@/services/proxy-runtime";
import { loadFontCSS } from "@/lib/font-assets";
import { forgetBrowserIdentity } from "@/lib/browser-identity";
import { DeviceApiError, deviceRequest } from "@/lib/device-api";
import {
  clearRelayClientToken,
  consumeInitialRelayClientToken,
  takeRelayTokenFromHash,
} from "@/lib/relay-client-token";

// Preserve the existing live module exports and the browser diagnostics handle.
// Persistent PTYs instead hold their slot's immutable runtime.
interface ForegroundRefs {
  wsManagerRef: WebSocketManager | null;
  relayClientRef: RelayClient | null;
}

const host = globalThis as typeof globalThis & { __devAnywhereRelayRuntime?: ForegroundRefs };
const refs = (host.__devAnywhereRelayRuntime ??= { wsManagerRef: null, relayClientRef: null });
export let wsManagerRef: WebSocketManager | null = refs.wsManagerRef;
export let relayClientRef: RelayClient | null = refs.relayClientRef;

let logoutRequest: Promise<void> | null = null;

export function logoutRelayClient(): Promise<void> {
  return (logoutRequest ??= logout().finally(() => {
    logoutRequest = null;
  }));
}

async function logout(): Promise<void> {
  const { relayUrl } = useAppStore.getState();
  const pool = proxyPool;
  const resume = pool?.suspendForLogout();
  try {
    await deviceRequest(relayUrl, "/api/auth/client/logout", { body: {} });
  } catch (error) {
    if (!(error instanceof DeviceApiError && error.status === 401)) {
      resume?.();
      throw error;
    }
  }
  if (pool) {
    await pool.endSession(false);
  } else {
    clearRelayClientToken();
    await forgetBrowserIdentity();
  }
}

export async function reconnectRelayClient(
  signal?: AbortSignal,
  loginToken: string | null = null,
): Promise<void> {
  if (logoutRequest) return;
  await proxyPool?.reconnect(signal, loginToken);
}

export function useRelaySetup(): void {
  const connected = useAppStore((state) => state.connected);
  // Voice configuration belongs to the Relay account and survives hot visits.
  useEffect(() => {
    useVoicePilotStore.getState().setConfigured(null);
    if (!connected || !relayClientRef) return;
    let current = true;
    void relayClientRef
      .requestVoiceConfig()
      .then(({ config }) => {
        const store = useVoicePilotStore.getState();
        if (current && config && store.configured === null) store.setConfigured(config.configured);
      })
      .catch(() => {
        // A slow config request must never gate a direct user activation.
      });
    return () => {
      current = false;
    };
  }, [connected]);

  const initialTokenRef = useRef<string | null>(null);
  useEffect(() => {
    const relayUrl = window.location.origin;
    useAppStore.getState().setRelayUrl(relayUrl);
    loadFontCSS(relayUrl);
    // StrictMode tears down the first effect before preflight can consume
    // the link. Only the initial slot is ever given this credential.
    initialTokenRef.current ??= consumeInitialRelayClientToken();
    const pool = new ProxyPool((runtime) => {
      wsManagerRef = runtime?.ws ?? null;
      relayClientRef = runtime?.relay ?? null;
      refs.wsManagerRef = wsManagerRef;
      refs.relayClientRef = relayClientRef;
    });
    setProxyPool(pool);
    pool.start(initialTokenRef.current);
    queueMicrotask(() => {
      initialTokenRef.current = null;
    });

    // A Quick Tunnel link in the same tab may only change the fragment.
    const onTokenLink = () => {
      const token = takeRelayTokenFromHash();
      if (token && useAppStore.getState().relayAuth?.authMode !== "device") {
        void reconnectRelayClient(undefined, token).catch(() => {
          // The reconnect supervisor owns network errors and subsequent retries.
        });
      }
    };
    window.addEventListener("popstate", onTokenLink, true);
    window.addEventListener("hashchange", onTokenLink, true);

    return () => {
      window.removeEventListener("popstate", onTokenLink, true);
      window.removeEventListener("hashchange", onTokenLink, true);
      pool.clear();
      if (proxyPool === pool) setProxyPool(null);
    };
  }, []);
}
