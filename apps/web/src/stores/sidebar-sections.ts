import { create } from "zustand";
import { readStorageValue, STORAGE_KEYS, writeStorageValue } from "@/lib/storage-keys";

// The page and the desktop sidebar can both be mounted at the same time.
// Store only explicit toggles, never a projection of a partial session list.
const MAX_PROXIES = 32;
const MAX_GROUPS = 256;
const defaults = { active: true, terminal: true, preview: true, collapsedGroups: [] as string[] };
type Sections = typeof defaults;
type Bucket = Sections & { proxyId: string };

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256;
}

function readBuckets(): Bucket[] {
  const raw = readStorageValue("local", STORAGE_KEYS.sidebarSections);
  if (!raw) return [];
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return [];
    const buckets: Bucket[] = [];
    for (const entry of entries) {
      if (!entry || !validId(entry.proxyId) || buckets.some((b) => b.proxyId === entry.proxyId))
        continue;
      const groups = Array.isArray(entry.collapsedGroups) ? entry.collapsedGroups : [];
      buckets.push({
        proxyId: entry.proxyId,
        active: entry.active !== false,
        terminal: entry.terminal !== false,
        preview: entry.preview !== false,
        collapsedGroups: [...new Set<string>(groups.filter(validId))].slice(0, MAX_GROUPS),
      });
      if (buckets.length === MAX_PROXIES) break;
    }
    return buckets;
  } catch {
    return [];
  }
}

const useBuckets = create<Bucket[]>(readBuckets);

function save(buckets: Bucket[]) {
  writeStorageValue("local", STORAGE_KEYS.sidebarSections, JSON.stringify(buckets));
  useBuckets.setState(buckets, true);
}

export function forgetSidebarSections(proxyId: string) {
  const current = useBuckets.getState();
  const next = current.filter((entry) => entry.proxyId !== proxyId);
  if (next.length !== current.length) save(next);
}

export function useSidebarSections(proxyId: string | null | undefined) {
  const sections = useBuckets((entries) => entries.find((b) => b.proxyId === proxyId) ?? defaults);

  function update(change: (current: Sections) => Sections) {
    if (!validId(proxyId)) return;
    const entries = useBuckets.getState();
    const current = entries.find((entry) => entry.proxyId === proxyId) ?? defaults;
    const next = change(current);
    if (next === current) return;
    save([
      { ...next, proxyId },
      ...entries.filter((entry) => entry.proxyId !== proxyId).slice(0, MAX_PROXIES - 1),
    ]);
  }

  function toggleSection(key: "active" | "terminal" | "preview") {
    update((current) => ({ ...current, [key]: !current[key] }));
  }

  function setGroupCollapsed(groupId: string, collapsed: boolean) {
    update((current) => {
      if (current.collapsedGroups.includes(groupId) === collapsed) return current;
      const collapsedGroups = collapsed
        ? [groupId, ...current.collapsedGroups].slice(0, MAX_GROUPS)
        : current.collapsedGroups.filter((id) => id !== groupId);
      return { ...current, collapsedGroups };
    });
  }

  return { sections, toggleSection, setGroupCollapsed };
}
