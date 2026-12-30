import type { HistorySession } from "@dev-anywhere/shared";
import type { RelayClient } from "@/services/relay-client";
import { proxyContext } from "./proxy-context";

type SessionHistoryLoadResult =
  | { status: "loaded"; sessions: HistorySession[] }
  | { status: "failed"; error: unknown }
  | { status: "stale" }
  | { status: "skipped" };

/**
 * Load the owning proxy's historical sessions without blocking the active-session path.
 * A generation token and a proxy identity check reject stale results without losing in-flight background loads.
 */
export async function loadSessionHistory(
  relay: RelayClient,
  timeoutMs?: number,
): Promise<SessionHistoryLoadResult> {
  const { connection, session } = proxyContext(relay);
  const requestedProxyId = connection.getState().selectedProxyId;
  if (!requestedProxyId) return { status: "skipped" };

  const generation = session.getState().beginHistoryLoad();
  try {
    const sessions =
      timeoutMs === undefined
        ? await relay.requestSessionHistory()
        : await relay.requestSessionHistory(timeoutMs);
    if (connection.getState().selectedProxyId !== requestedProxyId) {
      session.getState().cancelHistoryLoad(generation);
      return { status: "stale" };
    }
    if (!session.getState().resolveHistoryLoad(generation, sessions)) {
      return { status: "stale" };
    }
    return { status: "loaded", sessions };
  } catch (error) {
    if (connection.getState().selectedProxyId !== requestedProxyId) {
      session.getState().cancelHistoryLoad(generation);
      return { status: "stale" };
    }
    if (!session.getState().rejectHistoryLoad(generation)) {
      return { status: "stale" };
    }
    return { status: "failed", error };
  }
}
