import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyActiveSessionLayoutChange,
  normalizeActiveSessionLayout,
  type ActiveSessionLayout,
  type ActiveSessionLayoutChange,
  type SessionInfo,
} from "@dev-anywhere/shared";
import { useAppStore } from "@/stores/app-store";
import { useSessionStore } from "@/stores/session-store";
import { ActiveSessionList } from "./active-session-list";

const { update, scope } = vi.hoisted(() => ({
  update: vi.fn(),
  scope: { proxyId: "p", bindingId: "b" },
}));
vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    getPreviewScope: () => scope,
    updateSessionLayout: update,
    sendControl: vi.fn(),
  },
}));

const now = Date.now();
const onOpen = vi.fn();
const props = { now, onOpen, onRename: vi.fn(), onTerminate: vi.fn(), activeSessionId: null };
const grouped: ActiveSessionLayout = {
  pinnedSessionIds: [],
  groups: [{ groupId: "g", name: "项目", sessionIds: ["a", "b"] }],
  order: [
    { kind: "session", sessionId: "c" },
    { kind: "group", groupId: "g" },
  ],
};
function agent(
  sessionId: string,
  state: SessionInfo["state"] = "idle",
  lastActive = now,
): SessionInfo {
  return {
    sessionId,
    kind: "agent",
    state,
    mode: "json",
    cwd: "/Users/a/project",
    lastActive,
    name: sessionId,
    nameLocked: true,
    provider: "claude",
  };
}
const agents = [agent("a"), agent("b"), agent("c")];
function mount(layout?: ActiveSessionLayout, sessions = agents) {
  let base = normalizeActiveSessionLayout(
    layout,
    sessions.map((s) => s.sessionId),
  );
  let revision = 1;
  update.mockImplementation(async (_scope, change: ActiveSessionLayoutChange) => {
    const next = applyActiveSessionLayoutChange(base, change);
    if (next) base = next;
    return { success: !!next, layout: base, revision: ++revision };
  });
  useSessionStore
    .getState()
    .setSessions(sessions, [], { layout: base, revision, bindingId: scope.bindingId });
  return render(<ActiveSessionList {...props} sessions={sessions} />);
}
function pointer(node: EventTarget, type: string, clientY: number, pointerType = "mouse") {
  const event = Object.assign(
    new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientY, clientX: 30 }),
    { pointerId: 1, pointerType },
  );
  fireEvent(node as HTMLElement, event);
}
const row = (id: string) => document.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!;
const select = (id: string) =>
  row(id).querySelector<HTMLElement>('[data-slot="session-row-select"]')!;
const rows = () =>
  [...document.querySelectorAll<HTMLElement>('[data-slot="session-row"]')].map(
    (el) => el.dataset.sessionId,
  );
const menu = (id: string) =>
  pointer(within(row(id)).getByRole("button", { name: "会话操作" }), "pointerdown", 0);
const choose = async (name: string) =>
  fireEvent.click(await screen.findByRole("menuitem", { name }));
function target(node: HTMLElement) {
  vi.spyOn(node, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 150, 100));
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => node });
}
beforeEach(() => {
  useAppStore.setState({
    selectedProxyId: "p",
    connected: true,
    proxyOnline: true,
    proxySwitchTarget: null,
  });
  useSessionStore.setState(useSessionStore.getInitialState(), true);
  update.mockReset();
  onOpen.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "elementFromPoint");
});

describe("active agent list", () => {
  it("keeps long-idle sessions visible in place and reports highest member attention when a group is collapsed", () => {
    const old = now - 12 * 60 * 60 * 1000;
    const asleep = [agent("a", "idle", old), agent("b", "idle", old), agent("c")];
    const view = mount(grouped, asleep);
    expect(rows()).toEqual(["c", "a", "b"]);
    expect(screen.getByText("项目")).toBeTruthy();
    expect(screen.queryByText("闲置")).toBeNull();
    fireEvent.click(screen.getByText("项目"));
    view.rerender(
      <ActiveSessionList
        {...props}
        sessions={[agent("a", "idle", old), agent("b", "waiting_approval", old), agent("c")]}
      />,
    );
    expect(rows()).toEqual(["c"]);
    expect(screen.getByLabelText("会话状态：等待审批")).toBeTruthy();
    fireEvent.click(screen.getByText("项目"));
    expect(rows()).toEqual(["c", "a", "b"]);
    expect(update).not.toHaveBeenCalled();
  });

  it("pins from a group, unpins to the front and leaves the mobile row with just two controls", async () => {
    mount(grouped);
    expect(within(row("a")).getAllByRole("button")).toHaveLength(2);
    menu("a");
    await choose("置顶");
    await waitFor(() => expect(rows()).toEqual(["a", "c", "b"]));
    expect(row("a").dataset.layoutRow).toBe("pinned");
    expect(screen.getByText("项目")).toBeTruthy();
    menu("a");
    await choose("取消置顶");
    await waitFor(() => expect(row("a").dataset.layoutRow).toBe("session"));
    expect(rows()).toEqual(["a", "c", "b"]);
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("pins, unpins, renames and dissolves a group from its menu, keeping members intact", async () => {
    mount(grouped);
    pointer(screen.getByLabelText("分组操作"), "pointerdown", 0);
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "置顶",
      "重命名",
      "解散分组",
    ]);
    await choose("置顶");
    await waitFor(() => expect(rows()).toEqual(["a", "b", "c"]));
    expect(screen.getByLabelText("已置顶")).toBeTruthy();

    pointer(screen.getByLabelText("分组操作"), "pointerdown", 0);
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "取消置顶",
      "重命名",
      "解散分组",
    ]);
    await choose("取消置顶");
    await waitFor(() => expect(screen.queryByLabelText("已置顶")).toBeNull());

    pointer(screen.getByLabelText("分组操作"), "pointerdown", 0);
    await choose("重命名");
    const input = await screen.findByRole("textbox", { name: "分组名称" });
    fireEvent.change(input, { target: { value: "  研发  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("研发")).toBeTruthy();
    pointer(screen.getByLabelText("分组操作"), "pointerdown", 0);
    await choose("解散分组");
    await waitFor(() => expect(screen.queryByText("研发")).toBeNull());
    expect(rows()).toEqual(["a", "b", "c"]);
    expect(row("b").dataset.layoutRow).toBe("session");
  });

  it("can create and name a singleton group from an existing member, then move it back via the menu", async () => {
    mount(grouped, [agent("a", "idle", now - 12 * 60 * 60 * 1000), agent("b"), agent("c")]);
    menu("a");
    await choose("新建分组");
    const editor = await screen.findByRole("textbox", { name: "分组名称" });
    expect(document.activeElement).toBe(editor);
    fireEvent.change(editor, { target: { value: "其他" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(await screen.findByText("其他")).toBeTruthy();
    menu("a");
    await choose("移至分组");
    await choose("项目");
    await waitFor(() => expect(rows()).toEqual(["c", "b", "a"]));
    expect(screen.queryByText("其他")).toBeNull();
    expect(update.mock.calls.map(([, change]) => change.kind)).toEqual([
      "create_group",
      "rename_group",
      "move_session",
    ]);
  });

  it("keeps native touch and short movements intact, cancels drag with Escape, then inserts at an edge", async () => {
    mount();
    const a = select("a");
    target(row("c"));
    pointer(a, "pointerdown", 0);
    pointer(window, "pointermove", 5);
    pointer(window, "pointerup", 5);
    fireEvent.click(a);
    expect(onOpen).toHaveBeenCalledWith("a", "json");
    pointer(a, "pointerdown", 0, "touch");
    pointer(window, "pointermove", 95, "touch");
    pointer(window, "pointerup", 95, "touch");
    expect(update).not.toHaveBeenCalled();
    pointer(a, "pointerdown", 0);
    pointer(window, "pointermove", 80);
    expect(row("c").dataset.dropIndicator).toBe("after");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(row("c").dataset.dropIndicator).toBeUndefined();
    expect(update).not.toHaveBeenCalled();
    pointer(a, "pointerdown", 0);
    pointer(window, "pointermove", 95);
    await act(async () => pointer(window, "pointerup", 95));
    expect(rows()).toEqual(["b", "c", "a"]);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledOnce();
  });

  it("creates a group at the target, supports immediate rename, and drags a whole group", async () => {
    mount();
    target(row("b"));
    pointer(select("c"), "pointerdown", 0);
    pointer(window, "pointermove", 50);
    expect(row("b").dataset.dropIndicator).toBe("merge");
    await act(async () => pointer(window, "pointerup", 50));
    const editor = screen.getByRole("textbox", { name: "分组名称" }) as HTMLInputElement;
    expect(editor.value).toBe("project");
    fireEvent.change(editor, { target: { value: "Art" } });
    await act(async () => {
      fireEvent.keyDown(editor, { key: "Enter" });
    });
    expect(rows()).toEqual(["a", "b", "c"]);
    target(row("a"));
    pointer(screen.getByText("Art"), "pointerdown", 100);
    pointer(window, "pointermove", 10);
    await act(async () => pointer(window, "pointerup", 10));
    expect(rows()).toEqual(["b", "c", "a"]);
    expect(update.mock.calls.map(([, change]) => change.kind)).toEqual([
      "create_group",
      "rename_group",
      "move_group",
    ]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("drags an unselected session immediately even when focus blurs from another element or starts on row padding", async () => {
    const { container } = render(
      <div>
        <textarea aria-label="chat-input" />
        <ActiveSessionList {...props} sessions={agents} activeSessionId="a" />
      </div>,
    );
    let base = normalizeActiveSessionLayout(
      undefined,
      agents.map((s) => s.sessionId),
    );
    let revision = 1;
    update.mockImplementation(async (_scope, change: ActiveSessionLayoutChange) => {
      const next = applyActiveSessionLayoutChange(base, change);
      if (next) base = next;
      return { success: !!next, layout: base, revision: ++revision };
    });
    useSessionStore
      .getState()
      .setSessions(agents, [], { layout: base, revision, bindingId: scope.bindingId });

    const chatInput = container.querySelector("textarea")!;
    chatInput.focus();
    expect(document.activeElement).toBe(chatInput);

    // Start pointerdown directly on unselected <li data-slot="session-row"> padding,
    // followed by real-browser element blur on the previously focused chatInput!
    target(row("a"));
    pointer(row("c"), "pointerdown", 90);
    chatInput.blur();
    row("c").querySelector<HTMLElement>('[data-slot="session-row-select"]')!.focus();
    pointer(window, "pointermove", 10);
    expect(row("a").dataset.dropIndicator).toBe("before");
    await act(async () => pointer(window, "pointerup", 10));
    expect(rows()).toEqual(["c", "a", "b"]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("supports touch long-press lift-to-drag on mobile without hijacking normal touch scrolling", async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      mount();
      const a = select("a");
      target(row("c"));

      // Moving > 8px before 350ms cancels long-press so native scroll works unimpeded.
      pointer(a, "pointerdown", 10, "touch");
      pointer(window, "pointermove", 25, "touch");
      vi.advanceTimersByTime(400);
      expect(document.querySelector('[data-drag-overlay="true"]')).toBeNull();
      pointer(window, "pointerup", 95, "touch");
      expect(update).not.toHaveBeenCalled();

      // Holding still for 350ms lifts the card and lets the user drag & drop.
      pointer(a, "pointerdown", 10, "touch");
      vi.advanceTimersByTime(350);
      expect(document.querySelector('[data-drag-overlay="true"]')).not.toBeNull();
      expect(row("a").dataset.dragSource).toBe("true");
      pointer(window, "pointermove", 95, "touch");
      expect(row("c").dataset.dropIndicator).toBe("after");
      await act(async () => pointer(window, "pointerup", 95, "touch"));
      expect(document.querySelector('[data-drag-overlay="true"]')).toBeNull();
      expect(rows()).toEqual(["b", "c", "a"]);
      expect(update).toHaveBeenCalledOnce();
      fireEvent.click(a);
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    }
  });

  it("cancels touch drag on a second finger tap and clears click guard on the next tap", async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      mount();
      const a = select("a");
      const b = select("b");
      const createTouch = (identifier: number, clientY: number) => ({
        identifier,
        clientX: 40,
        clientY,
      });
      const dispatchTouch = (
        type: "touchstart" | "touchmove" | "touchend",
        touches: Array<{ identifier: number; clientX: number; clientY: number }>,
        changedTouches: Array<{ identifier: number; clientX: number; clientY: number }>,
      ) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "touches", { value: touches });
        Object.defineProperty(event, "changedTouches", { value: changedTouches });
        window.dispatchEvent(event);
      };

      // Hold finger 1 on A for 350ms, then tap finger 2 on B without touchmove -> must cancel, never merge.
      target(row("b"));
      pointer(a, "pointerdown", 10, "touch");
      dispatchTouch("touchstart", [createTouch(1, 10)], [createTouch(1, 10)]);
      vi.advanceTimersByTime(350);
      expect(document.querySelector('[data-drag-overlay="true"]')).not.toBeNull();

      dispatchTouch("touchstart", [createTouch(1, 10), createTouch(2, 50)], [createTouch(2, 50)]);
      dispatchTouch("touchend", [createTouch(1, 10)], [createTouch(2, 50)]);
      expect(document.querySelector('[data-drag-overlay="true"]')).toBeNull();
      expect(update).not.toHaveBeenCalled();

      // Genuine single-finger touch drag commits, and starting a new tap on another row immediately opens it.
      target(row("c"));
      pointer(a, "pointerdown", 10, "touch");
      dispatchTouch("touchstart", [createTouch(3, 10)], [createTouch(3, 10)]);
      vi.advanceTimersByTime(350);
      dispatchTouch("touchmove", [createTouch(3, 95)], [createTouch(3, 95)]);
      await act(async () => dispatchTouch("touchend", [], [createTouch(3, 95)]));
      expect(update).toHaveBeenCalledOnce();
      expect(rows()).toEqual(["b", "c", "a"]);

      // A genuine new pointerdown on B clears the synthetic-click guard so B opens right away.
      pointer(b, "pointerdown", 50, "touch");
      fireEvent.click(b);
      expect(onOpen).toHaveBeenCalledWith("b", "json");
    } finally {
      vi.useRealTimers();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    }
  });

  it("does not overwrite remote group renames on untouched blur and preserves rename draft when remotely pinned", async () => {
    mount({
      pinnedSessionIds: [],
      groups: [{ groupId: "g1", name: "组 A", sessionIds: ["a", "b"] }],
      order: [
        { kind: "group", groupId: "g1" },
        { kind: "session", sessionId: "c" },
      ],
    });

    // Open rename on Client A without typing.
    pointer(screen.getByRole("button", { name: "分组操作" }), "pointerdown", 0);
    await choose("重命名");
    const input = screen.getByLabelText("分组名称") as HTMLInputElement;
    expect(input.value).toBe("组 A");

    // Client B renames the group remotely; Client A blurs without editing -> must NOT write "组 A" back.
    act(() => {
      useSessionStore.getState().setSessions(agents, [], {
        layout: {
          pinnedSessionIds: [],
          groups: [{ groupId: "g1", name: "组 B", sessionIds: ["a", "b"] }],
          order: [
            { kind: "group", groupId: "g1" },
            { kind: "session", sessionId: "c" },
          ],
        },
        revision: 2,
        bindingId: scope.bindingId,
      });
    });
    expect(input.value).toBe("组 B");
    fireEvent.blur(input);
    expect(update).not.toHaveBeenCalled();

    // Open rename again, type a draft, then Client B pins the group -> input must stay mounted with draft intact.
    pointer(screen.getByRole("button", { name: "分组操作" }), "pointerdown", 0);
    await choose("重命名");
    const draftInput = screen.getByLabelText("分组名称") as HTMLInputElement;
    fireEvent.change(draftInput, { target: { value: "新草稿名" } });
    act(() => {
      useSessionStore.getState().setSessions(agents, [], {
        layout: {
          pinnedSessionIds: [],
          pinnedOrder: [{ kind: "group", groupId: "g1" }],
          groups: [{ groupId: "g1", name: "组 B", sessionIds: ["a", "b"] }],
          order: [{ kind: "session", sessionId: "c" }],
        },
        revision: 3,
        bindingId: scope.bindingId,
      });
    });
    expect(screen.getByLabelText("分组名称")).toBe(draftInput);
    expect(draftInput.value).toBe("新草稿名");
    fireEvent.blur(draftInput);
    expect(update).toHaveBeenCalledWith(scope, {
      kind: "rename_group",
      groupId: "g1",
      name: "新草稿名",
    });
  });

  it("creates an inert group drag ghost capped at 2 member previews", () => {
    const extra: SessionInfo[] = [...agents, agent("d")];
    const layout: ActiveSessionLayout = {
      pinnedSessionIds: [],
      groups: [{ groupId: "g1", name: "大组", sessionIds: ["a", "b", "c", "d"] }],
      order: [{ kind: "group", groupId: "g1" }],
    };
    useSessionStore
      .getState()
      .setSessions(extra, [], { layout, revision: 1, bindingId: scope.bindingId });
    render(<ActiveSessionList {...props} sessions={extra} activeSessionId="a" />);
    target(row("a"));
    const groupHeader = screen.getByRole("button", { name: /大组/ });
    pointer(groupHeader, "pointerdown", 10);
    pointer(window, "pointermove", 30);
    const ghost = document.querySelector<HTMLElement>('[data-drag-overlay="true"]');
    expect(ghost).not.toBeNull();
    expect(ghost?.inert).toBe(true);
    expect(ghost?.querySelectorAll("li")).toHaveLength(2);
    pointer(window, "pointerup", 30);
  });
});
