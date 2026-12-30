import { create } from "zustand";
import { useAppStore } from "@/stores/app-store";
import type { ProxyContext } from "./proxy-context";
import type { ProxyPool } from "./proxy-pool";
import type { RelayClient } from "./relay-client";
import type { WebSocketManager } from "./websocket";

export interface ProxyRuntime {
  readonly ws: WebSocketManager;
  readonly relay: RelayClient;
  readonly context: ProxyContext;
}

// Publish only membership changes. Each terminal observes its own connection
// and session store, independent of which slot is being shown by the app shell.
export const useProxyRuntimes = create<ReadonlyMap<string, ProxyRuntime>>(() => new Map());

export let proxyPool: ProxyPool | null = null;

export function setProxyPool(pool: ProxyPool | null) {
  proxyPool = pool;
}

export function isAuthoritativeProxyListSource(relay: RelayClient): boolean {
  return !proxyPool || proxyPool.isProxyListSource(relay);
}

// The list is shared by all registered clients. Losing one socket does not
// invalidate a list that the remaining sockets are still receiving live.
export function invalidateDisconnectedProxyList() {
  // The initial selection socket is not a member of the warm map yet.
  if (useAppStore.getState().connected) return;
  for (const runtime of useProxyRuntimes.getState().values()) {
    if (runtime.context.connection.getState().connected) return;
  }
  useAppStore.getState().invalidateProxyList();
}
