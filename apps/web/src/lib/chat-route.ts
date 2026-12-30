// Session IDs are local to a machine. Keep the existing path and make links
// without a known owner usable by the legacy cold-start lookup.
export function chatRoute(sessionId: string, mode: "pty" | "json", proxyId?: string | null) {
  const path = `/chat/${encodeURIComponent(sessionId)}?mode=${mode}`;
  return proxyId ? `${path}&proxy=${encodeURIComponent(proxyId)}` : path;
}
