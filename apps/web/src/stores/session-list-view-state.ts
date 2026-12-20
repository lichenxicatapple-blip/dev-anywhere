import { create } from "zustand";
import type { SessionProvider } from "@/lib/session-provider";

// Pure in-memory view state for SessionList & HistoryList so mobile route changes
// (/sessions <-> /chat/:id or /preview/device/:id) preserve scroll position and
// history expansion without leaking across full page reloads or machines.
const MAX_PROXIES = 32;
const MAX_HISTORY_GROUPS = 256;

export type SessionListLayout = "page" | "sidebar";

interface ScrollBucket {
  page: number;
  sidebar: number;
}

interface HistoryViewState {
  sectionExpanded: boolean;
  collapsedProviders: SessionProvider[];
  expandedGroups: string[];
}

interface HistoryBucket extends HistoryViewState {
  proxyId: string;
}

const DEFAULT_HISTORY_VIEW_STATE: HistoryViewState = {
  sectionExpanded: false,
  collapsedProviders: [],
  expandedGroups: [],
};

// Keep scroll offsets outside Zustand so high-frequency touch scroll events
// never notify React subscribers or re-render SessionList / HistoryList.
const scrollTopByProxy = new Map<string, ScrollBucket>();
const useHistoryBuckets = create<HistoryBucket[]>(() => []);

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256;
}

function normalizeScrollTop(scrollTop: number): number {
  return Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
}

export function getSessionListScrollTop(
  layout: SessionListLayout,
  proxyId: string | null | undefined,
): number {
  if (!validId(proxyId)) return 0;
  return scrollTopByProxy.get(proxyId)?.[layout] ?? 0;
}

export function setSessionListScrollTop(
  layout: SessionListLayout,
  proxyId: string | null | undefined,
  scrollTop: number,
): void {
  if (!validId(proxyId)) return;
  const nextValue = normalizeScrollTop(scrollTop);
  const existing = scrollTopByProxy.get(proxyId);
  if (existing) {
    const nextBucket: ScrollBucket = { ...existing, [layout]: nextValue };
    scrollTopByProxy.delete(proxyId);
    if (nextBucket.page === 0 && nextBucket.sidebar === 0) return;
    scrollTopByProxy.set(proxyId, nextBucket);
    return;
  }
  if (nextValue === 0) return;
  scrollTopByProxy.set(proxyId, { page: 0, sidebar: 0, [layout]: nextValue });
  while (scrollTopByProxy.size > MAX_PROXIES) {
    const oldest = scrollTopByProxy.keys().next().value;
    if (oldest === undefined) break;
    scrollTopByProxy.delete(oldest);
  }
}

export function forgetSessionListViewState(proxyId: string): void {
  scrollTopByProxy.delete(proxyId);
  const current = useHistoryBuckets.getState();
  const next = current.filter((entry) => entry.proxyId !== proxyId);
  if (next.length !== current.length) {
    useHistoryBuckets.setState(next, true);
  }
}

export function useHistoryListViewState(proxyId: string | null | undefined) {
  const history = useHistoryBuckets(
    (entries) => entries.find((entry) => entry.proxyId === proxyId) ?? DEFAULT_HISTORY_VIEW_STATE,
  );

  function update(change: (current: HistoryViewState) => HistoryViewState) {
    if (!validId(proxyId)) return;
    const entries = useHistoryBuckets.getState();
    const current =
      entries.find((entry) => entry.proxyId === proxyId) ?? DEFAULT_HISTORY_VIEW_STATE;
    const next = change(current);
    if (next === current) return;
    useHistoryBuckets.setState(
      [
        { ...next, proxyId },
        ...entries.filter((entry) => entry.proxyId !== proxyId).slice(0, MAX_PROXIES - 1),
      ],
      true,
    );
  }

  function setSectionExpanded(expanded: boolean) {
    update((current) =>
      current.sectionExpanded === expanded ? current : { ...current, sectionExpanded: expanded },
    );
  }

  function toggleSectionExpanded() {
    update((current) => ({ ...current, sectionExpanded: !current.sectionExpanded }));
  }

  function toggleProviderCollapsed(provider: SessionProvider) {
    update((current) => {
      const collapsedProviders = current.collapsedProviders.includes(provider)
        ? current.collapsedProviders.filter((item) => item !== provider)
        : [provider, ...current.collapsedProviders];
      return { ...current, collapsedProviders };
    });
  }

  function toggleGroupExpanded(groupKey: string) {
    update((current) => {
      const expandedGroups = current.expandedGroups.includes(groupKey)
        ? current.expandedGroups.filter((key) => key !== groupKey)
        : [groupKey, ...current.expandedGroups].slice(0, MAX_HISTORY_GROUPS);
      return { ...current, expandedGroups };
    });
  }

  return {
    sectionExpanded: history.sectionExpanded,
    collapsedProviders: history.collapsedProviders,
    expandedGroups: history.expandedGroups,
    setSectionExpanded,
    toggleSectionExpanded,
    toggleProviderCollapsed,
    toggleGroupExpanded,
  };
}
