const MAX_WARM_PTYS_PER_PROXY = 8;

export interface PtyKeepAliveEntry {
  proxyId: string;
  sessionId: string;
  touchedAt: number;
}

export function ptyEntryKey(proxyId: string, sessionId: string): string {
  return JSON.stringify([proxyId, sessionId]);
}

// A logical clock orders visits even within the same millisecond. Only opening
// a viewport touches its entry. Background frames and resizes never change LRU.
export function touchPtyKeepAliveEntry<T extends Omit<PtyKeepAliveEntry, "touchedAt">>(
  entries: (T & PtyKeepAliveEntry)[],
  view: T,
): (T & PtyKeepAliveEntry)[] {
  const own = entries.filter((entry) => entry.proxyId === view.proxyId);
  const touchedAt = Math.max(0, ...own.map((entry) => entry.touchedAt)) + 1;
  const existing = own.find((entry) => entry.sessionId === view.sessionId);
  if (existing) {
    return entries.map((entry) => (entry === existing ? { ...entry, ...view, touchedAt } : entry));
  }
  const oldest =
    own.length < MAX_WARM_PTYS_PER_PROXY
      ? null
      : own.reduce((a, b) => (a.touchedAt < b.touchedAt ? a : b));
  return [...entries.filter((entry) => entry !== oldest), { ...view, touchedAt }];
}
