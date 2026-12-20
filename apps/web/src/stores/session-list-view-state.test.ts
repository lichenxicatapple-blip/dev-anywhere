import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

async function reload() {
  vi.resetModules();
  return import("./session-list-view-state");
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("session list in-memory view state", () => {
  it("isolates scroll positions by layout and proxy, normalizes bounds, and stays memory-only", async () => {
    const localSpy = vi.spyOn(Storage.prototype, "setItem");
    const store = await reload();

    store.setSessionListScrollTop("page", "a", 420);
    store.setSessionListScrollTop("sidebar", "a", 150);
    store.setSessionListScrollTop("page", "b", 88);

    expect(store.getSessionListScrollTop("page", "a")).toBe(420);
    expect(store.getSessionListScrollTop("sidebar", "a")).toBe(150);
    expect(store.getSessionListScrollTop("page", "b")).toBe(88);
    expect(store.getSessionListScrollTop("sidebar", "b")).toBe(0);

    // Negative / non-finite offsets clamp to 0 without affecting sibling layout.
    store.setSessionListScrollTop("page", "a", -24);
    expect(store.getSessionListScrollTop("page", "a")).toBe(0);
    expect(store.getSessionListScrollTop("sidebar", "a")).toBe(150);
    store.setSessionListScrollTop("sidebar", "a", Number.NaN);
    expect(store.getSessionListScrollTop("sidebar", "a")).toBe(0);

    // Invalid proxy IDs are ignored safely.
    store.setSessionListScrollTop("page", null, 300);
    store.setSessionListScrollTop("page", "", 300);
    expect(store.getSessionListScrollTop("page", null)).toBe(0);
    expect(store.getSessionListScrollTop("page", "")).toBe(0);

    expect(localSpy).not.toHaveBeenCalled();

    // Fresh module reload mimics full browser refresh and starts at top.
    const fresh = await reload();
    expect(fresh.getSessionListScrollTop("page", "b")).toBe(0);
  });

  it("syncs history expansion across views, isolates machines, and clears on forget", async () => {
    const store = await reload();
    const first = renderHook(() => store.useHistoryListViewState("a"));
    const second = renderHook(() => store.useHistoryListViewState("a"));
    const other = renderHook(() => store.useHistoryListViewState("b"));

    expect(first.result.current.sectionExpanded).toBe(false);
    expect(first.result.current.collapsedProviders).toEqual([]);
    expect(first.result.current.expandedGroups).toEqual([]);

    act(() => {
      first.result.current.toggleSectionExpanded();
      second.result.current.toggleProviderCollapsed("codex");
      first.result.current.toggleGroupExpanded("claude:/Users/dev/app");
      store.setSessionListScrollTop("page", "a", 512);
      store.setSessionListScrollTop("page", "b", 96);
    });

    expect(second.result.current.sectionExpanded).toBe(true);
    expect(first.result.current.collapsedProviders).toEqual(["codex"]);
    expect(second.result.current.expandedGroups).toEqual(["claude:/Users/dev/app"]);
    expect(other.result.current.sectionExpanded).toBe(false);
    expect(other.result.current.collapsedProviders).toEqual([]);
    expect(other.result.current.expandedGroups).toEqual([]);

    act(() => {
      store.forgetSessionListViewState("a");
    });

    expect(first.result.current.sectionExpanded).toBe(false);
    expect(first.result.current.collapsedProviders).toEqual([]);
    expect(first.result.current.expandedGroups).toEqual([]);
    expect(store.getSessionListScrollTop("page", "a")).toBe(0);
    expect(store.getSessionListScrollTop("page", "b")).toBe(96);
  });

  it("bounds cached proxies to 32 (LRU) and expanded history groups to 256", async () => {
    const store = await reload();
    for (let i = 0; i < 40; i += 1) {
      store.setSessionListScrollTop("page", `p-${i}`, i + 1);
    }
    // Touching p-8 again keeps it ahead of eviction when p-40 is added.
    store.setSessionListScrollTop("page", "p-8", 999);
    store.setSessionListScrollTop("page", "p-40", 41);

    expect(store.getSessionListScrollTop("page", "p-0")).toBe(0);
    expect(store.getSessionListScrollTop("page", "p-9")).toBe(0);
    expect(store.getSessionListScrollTop("page", "p-8")).toBe(999);
    expect(store.getSessionListScrollTop("page", "p-40")).toBe(41);

    const { result, rerender } = renderHook((id: string) => store.useHistoryListViewState(id), {
      initialProps: "g-host",
    });
    act(() => {
      for (let i = 0; i < 300; i += 1) {
        result.current.toggleGroupExpanded(`claude:/dir/${i}`);
      }
    });
    expect(result.current.expandedGroups).toHaveLength(256);
    expect(result.current.expandedGroups[0]).toBe("claude:/dir/299");

    for (let i = 0; i < 35; i += 1) {
      rerender(`h-${i}`);
      act(() => result.current.setSectionExpanded(true));
    }
    rerender("g-host");
    expect(result.current.sectionExpanded).toBe(false);
    rerender("h-34");
    expect(result.current.sectionExpanded).toBe(true);
  });
});
