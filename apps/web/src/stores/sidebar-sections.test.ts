import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "@/lib/storage-keys";

const key = STORAGE_KEYS.sidebarSections;
const defaults = { active: true, terminal: true, preview: true, collapsedGroups: [] };

async function reload() {
  vi.resetModules();
  return import("./sidebar-sections");
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.removeItem(key);
});

describe("sidebar section preferences", () => {
  it("keeps both views in sync and restores only the selected machine on a fresh page", async () => {
    const store = await reload();
    const sidebar = renderHook(() => store.useSidebarSections("a"));
    const mobile = renderHook(() => store.useSidebarSections("a"));
    const other = renderHook(() => store.useSidebarSections("b"));
    act(() => {
      sidebar.result.current.toggleSection("active");
      mobile.result.current.toggleSection("terminal");
      mobile.result.current.toggleSection("preview");
      sidebar.result.current.setGroupCollapsed("g", true);
      other.result.current.toggleSection("preview");
    });
    const folded = { active: false, terminal: false, preview: false, collapsedGroups: ["g"] };
    expect(sidebar.result.current.sections).toMatchObject(folded);
    expect(mobile.result.current.sections).toMatchObject(folded);
    expect(other.result.current.sections).toMatchObject({ ...defaults, preview: false });
    cleanup();

    const fresh = await reload();
    const { result, rerender } = renderHook((id) => fresh.useSidebarSections(id), {
      initialProps: "a",
    });
    expect(result.current.sections).toMatchObject(folded);
    act(() => fresh.forgetSidebarSections("a"));
    expect(result.current.sections).toEqual(defaults);
    rerender("b");
    expect(result.current.sections).toMatchObject({ ...defaults, preview: false });
  });

  it.each(["{broken", "null", "{}", '[null,[],false,{"proxyId":42}]'])(
    "tolerates invalid stored data %s",
    async (raw) => {
      localStorage.setItem(key, raw);
      const { useSidebarSections } = await reload();
      const { result } = renderHook(() => useSidebarSections("a"));
      expect(result.current.sections).toEqual(defaults);
      act(() => result.current.toggleSection("active"));
      expect(result.current.sections.active).toBe(false);
    },
  );

  it("bounds both levels, removes invalid ids and keeps the newest toggles", async () => {
    const raw = Array.from({ length: 40 }, (_, index) => ({
      proxyId: String(index),
      active: false,
    }));
    localStorage.setItem(
      key,
      JSON.stringify([
        {
          proxyId: "__proto__",
          active: 0,
          collapsedGroups: [
            "a",
            "a",
            null,
            42,
            "",
            ...Array.from({ length: 300 }, (_, i) => String(i)),
          ],
        },
        ...raw,
      ]),
    );
    const { useSidebarSections } = await reload();
    const { result, rerender } = renderHook((id) => useSidebarSections(id), {
      initialProps: "__proto__",
    });
    expect(result.current.sections.active).toBe(true);
    expect(result.current.sections.collapsedGroups).toHaveLength(256);
    expect(result.current.sections.collapsedGroups.slice(0, 3)).toEqual(["a", "0", "1"]);
    act(() => result.current.setGroupCollapsed("new", true));
    expect(result.current.sections.collapsedGroups).toHaveLength(256);
    expect(result.current.sections.collapsedGroups[0]).toEqual("new");
    rerender("40");
    act(() => result.current.toggleSection("active"));
    const persisted = JSON.parse(localStorage.getItem(key)!);
    expect(persisted).toHaveLength(32);
    expect(persisted[0].proxyId).toBe("40");
    rerender("30");
    expect(result.current.sections).toEqual(defaults);
  });

  it("keeps folds in memory when the browser refuses storage writes", async () => {
    const { useSidebarSections } = await reload();
    vi.spyOn(Object.getPrototypeOf(localStorage), "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    const { result } = renderHook(() => useSidebarSections("p"));
    act(() => result.current.toggleSection("terminal"));
    expect(result.current.sections.terminal).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();
  });
});
