import { readStorageValue, removeStorageValue, STORAGE_KEYS } from "./storage-keys";

let initialToken: string | null = null;

export function clearRelayClientToken(): void {
  initialToken = null;
  removeStorageValue("local", STORAGE_KEYS.relayClientToken);
  removeStorageValue("session", STORAGE_KEYS.relayClientToken);
}

// Run before the hash router snapshots location.search. Otherwise a Quick
// Tunnel secret could be written back into a saved chat route after stripping.
export function captureInitialRelayClientToken(): void {
  const stored =
    readStorageValue("local", STORAGE_KEYS.relayClientToken) ??
    readStorageValue("session", STORAGE_KEYS.relayClientToken);
  clearRelayClientToken();
  initialToken = takeRelayTokenFromHash() ?? stored;
}

export function splitRelayToken(route: string): { route: string; token: string | null } {
  const queryIndex = route.indexOf("?");
  if (queryIndex < 0) return { route, token: null };
  const params = new URLSearchParams(route.slice(queryIndex + 1));
  if (!params.has("relayToken")) return { route, token: null };
  const token = params.get("relayToken")?.trim() || null;
  params.delete("relayToken");
  const remaining = params.toString();
  return { route: route.slice(0, queryIndex) + (remaining ? "?" + remaining : ""), token };
}

export function takeRelayTokenFromHash(): string | null {
  const hash = window.location.hash;
  const { route, token } = splitRelayToken(hash);
  if (route === hash) return null;
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}${window.location.search}${route}`,
  );
  return token;
}

export function consumeInitialRelayClientToken(): string | null {
  const token = initialToken;
  initialToken = null;
  return token;
}

export function toClientWsUrl(relayUrl: string): string {
  const url = new URL("/client", relayUrl || window.location.origin);
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  return url.toString();
}
