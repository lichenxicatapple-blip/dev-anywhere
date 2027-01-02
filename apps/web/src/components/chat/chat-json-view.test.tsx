import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/stores/app-store";
import { useChatStore } from "@/stores/chat-store";
import { ChatJsonView } from "./chat-json-view";

const rows = vi.hoisted(() => ({
  height: 1000,
  shouldAdjustScrollPositionOnItemSizeChange: undefined as
    | ((
        item: { start: number },
        delta: number,
        instance: { scrollOffset: number | null },
      ) => boolean)
    | undefined,
  getTotalSize: () => rows.height,
  getVirtualItems: () => [{ index: 0, key: "row", start: 0 }],
  measureElement: vi.fn(),
  measure: vi.fn(),
  scrollToIndex: vi.fn(),
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: () => rows,
}));
vi.mock("@/hooks/use-relay-setup", () => ({ relayClientRef: null }));
vi.mock("./message-bubble", () => ({
  MessageBubble: ({
    message,
    waitingApproval,
    animateEnter,
  }: {
    message: { text: string };
    waitingApproval: boolean;
    animateEnter?: boolean;
  }) => (
    <div data-waiting={waitingApproval} data-animate-enter={animateEnter ? "true" : "false"}>
      {message.text}
    </div>
  ),
  ActivityGroupRow: ({ status, summary }: { status: string; summary: string }) => (
    <div data-waiting={status === "waiting_approval"}>{summary}</div>
  ),
}));

const id = "voice-scroll";
const chat = useChatStore.getState;
const resizes = new Map<Element, () => void>();
const settle = () =>
  act(() => {
    vi.advanceTimersByTime(64);
  });

function mount() {
  chat().appendAssistantText(id, "开头");
  const { container } = render(
    <main data-voice-dock-host="">
      <ChatJsonView sessionId={id} />
    </main>,
  );
  const list = container.querySelector<HTMLElement>('[data-slot="message-list"]')!;
  const button = container.querySelector<HTMLElement>('[data-slot="back-to-bottom"]')!;
  const content = list.firstElementChild as HTMLElement;
  expect(content.style.paddingBottom).toContain("--dev-voice-dock-clearance");
  // jsdom has no layout. Model the browser's actual scroll range, including the
  // dock padding outside the virtual rows, and clamp scrollTop on every write.
  let clearance = 76;
  let trayHeight = 160;
  let viewportHeight = 400;
  let top = 0;
  Object.defineProperties(list, {
    clientHeight: {
      get: () => viewportHeight,
    },
    scrollHeight: {
      get: () =>
        rows.height +
        (content.style.paddingBottom ? clearance : 0) +
        (list.parentElement?.dataset.voiceClearance === "tray" ? trayHeight : 0),
    },
    scrollTop: {
      get: () => top,
      set: (value: number) => {
        top = Math.min(value, list.scrollHeight - list.clientHeight);
      },
    },
  });
  rows.scrollToIndex.mockImplementation(() => {
    list.scrollTop = rows.height - list.clientHeight;
  });
  const resize = (height: number) => {
    clearance = height;
    act(() => resizes.get(content)!());
  };
  const openTray = () => {
    act(() =>
      chat().addApprovalRequest(id, {
        requestId: "ask",
        toolName: "AskQuestion",
        status: "pending",
        input: {},
        cursorPrompt: {
          type: "ask_question",
          questions: [{ id: "q", prompt: "你想先了解哪一点？", options: [], allowOther: true }],
        },
      }),
    );
    return container.querySelector<HTMLElement>('[data-slot="chat-tray"]')!;
  };
  const resizeTray = (height: number, scrollFirst = false) => {
    trayHeight = height;
    if (scrollFirst) fireEvent.scroll(list);
    act(() => resizes.get(content)!());
  };
  const pinned = () => {
    fireEvent.scroll(list);
    expect(list.scrollHeight - list.scrollTop - list.clientHeight).toBe(0);
    expect(button).toHaveAttribute("inert");
  };
  const setViewportHeight = (height: number) => {
    viewportHeight = height;
  };
  settle();
  pinned();
  return { list, button, resize, pinned, openTray, resizeTray, setViewportHeight };
}

describe("ChatJsonView output following", () => {
  const originalFont = useAppStore.getState().chatContentFontSize;
  beforeEach(() => {
    vi.useFakeTimers();
    rows.height = 1000;
    vi.clearAllMocks();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: () => void) {}
        observe(target: Element) {
          resizes.set(target, this.callback);
        }
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    cleanup();
    chat().clearSession(id);
    useAppStore.setState({ chatContentFontSize: originalFont });
    resizes.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  it("derives waiting from every pending request for the same call, not from status alone", () => {
    chat().upsertActivityMessage(id, {
      id: "call",
      source: "claude-native",
      kind: "tool",
      text: "运行命令",
      status: "running",
      durable: false,
    });
    for (const requestId of ["one", "two"])
      chat().addApprovalRequest(id, {
        requestId,
        toolCallId: "call",
        toolName: "Bash",
        input: {},
        status: "pending",
      });
    const { container } = render(<ChatJsonView sessionId={id} />);
    const waiting = () => container.querySelector('[data-waiting="true"]');
    expect(waiting()).not.toBeNull();
    act(() => chat().updateApprovalStatus(id, "one", "approved"));
    expect(waiting()).not.toBeNull();
    act(() => chat().updateApprovalStatus(id, "two", "approved"));
    expect(waiting()).toBeNull();
  });
  it("pins the last line as the question tray opens and grows, even if scroll precedes resize", () => {
    const { list, button, openTray, resizeTray, pinned } = mount();
    const tray = openTray();
    expect(tray).toHaveClass(
      "pointer-events-none",
      "absolute",
      "overflow-y-auto",
      "bg-transparent",
    );
    expect(tray.style.bottom).toContain("--dev-voice-dock-clearance");
    expect(tray.style.bottom).toContain("--dev-composer-clearance");
    expect(tray.style.maxHeight).toContain("--dev-composer-clearance");
    expect(tray.style.maxHeight).toContain("min(55%");
    const content = list.firstElementChild as HTMLElement;
    expect(content.style.paddingBottom).toContain("--dev-chat-tray-clearance");
    expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
    pinned();
    resizeTray(180);
    pinned();
    resizeTray(220, true);
    pinned();
    expect(button).toHaveAttribute("inert");
    expect(rows.scrollToIndex).not.toHaveBeenCalled();
  });

  it("stays pinned when viewport shrinks and tray clearance grows in the same frame before ResizeObserver", () => {
    const { list, button, openTray, resizeTray, setViewportHeight } = mount();
    openTray();
    // Simulate keyboard shrinking viewport (400 -> 300) AND tray growing (160 -> 260) in one frame
    // with scroll firing before ResizeObserver.
    setViewportHeight(300);
    resizeTray(260, true);
    expect(list.scrollHeight - list.scrollTop - list.clientHeight).toBe(0);
    expect(button).toHaveAttribute("inert");

    // Explicit upward scroll in the same frame as shrink/grow still exits follow mode.
    const pinnedTop = list.scrollTop;
    setViewportHeight(250);
    list.scrollTop = pinnedTop - 120;
    resizeTray(300, true);
    expect(button).not.toHaveAttribute("inert");
  });

  it("does not pull a reader back down when the question tray opens or grows", () => {
    const { list, button, openTray, resizeTray } = mount();
    list.scrollTop = 150;
    fireEvent.scroll(list);
    openTray();
    resizeTray(220, true);
    settle();
    expect(list.scrollTop).toBe(150);
    expect(button).not.toHaveAttribute("inert");
  });

  it("keeps the real bottom pinned across streamed text, clearance-only changes and font remeasurement", () => {
    const { button, resize, pinned } = mount();
    const visibility = new MutationObserver(() => {});
    visibility.observe(button, { attributes: true, attributeFilter: ["inert"] });
    for (const clearance of [212, 76]) {
      resize(clearance);
      pinned();
      rows.height += 54;
      act(() => chat().appendAssistantText(id, "继续输出"));
      pinned();
      settle();
      pinned();
    }
    rows.height += 120;
    act(() => useAppStore.setState({ chatContentFontSize: originalFont + 1 }));
    settle();
    pinned();
    expect(rows.scrollToIndex).not.toHaveBeenCalled();
    expect(visibility.takeRecords()).toHaveLength(0);
    visibility.disconnect();
  });
  it("leaves a reader's position alone until they click back to the true bottom", () => {
    const { list, button, resize, pinned } = mount();
    fireEvent.wheel(list, { deltaY: -200 });
    list.scrollTop = 200;
    fireEvent.scroll(list);
    resize(212);
    rows.height += 36;
    act(() => chat().appendAssistantText(id, "追加"));
    settle();
    expect(list.scrollTop).toBe(200);
    expect(button).not.toHaveAttribute("inert");
    expect(button).toHaveAccessibleName("回到最新");
    fireEvent.click(button);
    settle();
    pinned();
    expect(rows.scrollToIndex).not.toHaveBeenCalled();
  });

  it("disables browser overflow-anchor and never pulls scrollTop downward during an upward touch swipe while streaming", () => {
    const { list, button, resize } = mount();
    expect(list.style.overflowAnchor).toBe("none");

    const shouldAdjust = () =>
      rows.shouldAdjustScrollPositionOnItemSizeChange?.({ start: 40 }, -20, {
        scrollOffset: list.scrollTop,
      });

    // While pinned at bottom, virtualizer must not make competing scrollTop adjustments.
    expect(shouldAdjust()).toBe(false);

    fireEvent.touchStart(list, { touches: [{ clientY: 300 }] });
    // While user finger is on screen, virtualizer main-thread scrollTop adjustments are locked out.
    expect(shouldAdjust()).toBe(false);

    let previousTop = list.scrollTop;
    for (let step = 1; step <= 10; step += 1) {
      const nextTop = Math.max(0, previousTop - 18);
      list.scrollTop = nextTop;
      fireEvent.touchMove(list, { touches: [{ clientY: 300 + step * 12 }] });
      fireEvent.scroll(list);

      // Concurrent streaming output grows the bottom message and triggers ResizeObserver.
      rows.height += 32;
      act(() => chat().appendAssistantText(id, `流式片段-${step}`));
      resize(76);
      settle();

      // Strictly monotonic upward motion: streaming must never pull scrollTop back down.
      expect(list.scrollTop).toBe(nextTop);
      expect(list.scrollTop).toBeLessThanOrEqual(previousTop);
      expect(shouldAdjust()).toBe(false);
      previousTop = list.scrollTop;
    }

    fireEvent.touchEnd(list, { touches: [] });
    expect(button).not.toHaveAttribute("inert");
    // Once finger lifts in reading mode, virtualizer can compensate offscreen items above viewport.
    expect(shouldAdjust()).toBe(true);
  });

  it("disengages bottom following immediately on an upward wheel tick before scroll commits", () => {
    const { list, button, resize } = mount();
    const beforeWheelTop = list.scrollTop;

    // Upward wheel arrives before compositor dispatches a scroll event with decreased scrollTop.
    fireEvent.wheel(list, { deltaY: -40 });
    rows.height += 48;
    act(() => chat().appendAssistantText(id, "流式新行"));
    resize(76);
    settle();

    expect(list.scrollTop).toBe(beforeWheelTop);
    expect(button).not.toHaveAttribute("inert");
  });

  it("keeps a resolved approval card mounted for 120ms exit transition and clears it on session switch", () => {
    const approval = {
      requestId: "ap-exit-1",
      toolName: "Bash",
      input: { command: "ls" },
      status: "pending" as const,
      timestamp: 1,
    };
    act(() => {
      chat().loadHistoryPage("exit-s1", {
        mode: "replace",
        messages: [],
        hasMore: false,
      });
      chat().addApprovalRequest("exit-s1", approval);
    });
    const { container, rerender } = render(
      <main data-voice-dock-host="">
        <ChatJsonView sessionId="exit-s1" />
      </main>,
    );
    expect(
      container.querySelector('[data-slot="tool-approval-card"][data-status="pending"]'),
    ).not.toBeNull();

    act(() => {
      chat().updateApprovalStatus("exit-s1", "ap-exit-1", "approved");
    });
    expect(
      container.querySelector('[data-slot="tool-approval-card"][data-status="pending"]'),
    ).toBeNull();
    const exiting = container.querySelector(
      '[data-slot="tool-approval-card"][data-exiting="true"]',
    );
    expect(exiting).not.toBeNull();
    expect(exiting?.getAttribute("aria-hidden")).toBe("true");

    act(() => {
      vi.advanceTimersByTime(125);
    });
    expect(container.querySelector('[data-slot="tool-approval-card"]')).toBeNull();

    // Switching sessions clears exiting cards immediately without leaking across sessions.
    act(() => {
      chat().addApprovalRequest("exit-s1", { ...approval, requestId: "ap-exit-2" });
    });
    expect(
      container.querySelector('[data-slot="tool-approval-card"][data-status="pending"]'),
    ).not.toBeNull();
    act(() => {
      chat().updateApprovalStatus("exit-s1", "ap-exit-2", "denied");
    });
    expect(
      container.querySelector('[data-slot="tool-approval-card"][data-exiting="true"]'),
    ).not.toBeNull();

    rerender(
      <main data-voice-dock-host="">
        <ChatJsonView sessionId="exit-s2" />
      </main>,
    );
    expect(container.querySelector('[data-slot="tool-approval-card"]')).toBeNull();
  });

  it("does not trigger entrance animation for cached live messages when switching sessions", () => {
    act(() => {
      chat().loadHistoryPage("cached-s1", {
        mode: "replace",
        messages: [],
        hasMore: false,
      });
      chat().appendAssistantText("cached-s1", "来自 s1");
      chat().loadHistoryPage("cached-s2", {
        mode: "replace",
        messages: [],
        hasMore: false,
      });
      chat().appendAssistantText("cached-s2", "来自 s2");
    });
    const { container, rerender } = render(
      <main data-voice-dock-host="">
        <ChatJsonView sessionId="cached-s1" />
      </main>,
    );
    expect(
      container.querySelector("[data-animate-enter]")?.getAttribute("data-animate-enter"),
    ).toBe("false");

    rerender(
      <main data-voice-dock-host="">
        <ChatJsonView sessionId="cached-s2" />
      </main>,
    );
    expect(
      container.querySelector("[data-animate-enter]")?.getAttribute("data-animate-enter"),
    ).toBe("false");
  });

  it("blurs the focused chat composer on touch tap or vertical swipe inside the message list", () => {
    const dispatchPointer = (
      target: Element,
      type: "pointerdown" | "pointermove" | "pointerup",
      init: { pointerType: string; pointerId: number; clientX: number; clientY: number },
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: init.clientX,
        clientY: init.clientY,
      });
      Object.defineProperty(event, "pointerType", { value: init.pointerType });
      Object.defineProperty(event, "pointerId", { value: init.pointerId });
      fireEvent(target, event);
    };

    const composerCard = document.createElement("div");
    composerCard.dataset.slot = "input-card";
    const textarea = document.createElement("textarea");
    composerCard.appendChild(textarea);
    document.body.appendChild(composerCard);

    try {
      const { list } = mount();
      const actionBtn = document.createElement("button");
      list.appendChild(actionBtn);

      // Non-touch mouse tap does not dismiss.
      textarea.focus();
      dispatchPointer(list, "pointerdown", {
        pointerType: "mouse",
        pointerId: 1,
        clientX: 100,
        clientY: 200,
      });
      dispatchPointer(list, "pointerup", {
        pointerType: "mouse",
        pointerId: 1,
        clientX: 100,
        clientY: 200,
      });
      expect(document.activeElement).toBe(textarea);

      // Touch tap on an interactive child does not dismiss.
      textarea.focus();
      dispatchPointer(actionBtn, "pointerdown", {
        pointerType: "touch",
        pointerId: 2,
        clientX: 100,
        clientY: 200,
      });
      dispatchPointer(actionBtn, "pointerup", {
        pointerType: "touch",
        pointerId: 2,
        clientX: 100,
        clientY: 200,
      });
      expect(document.activeElement).toBe(textarea);

      // Touch tap on blank message area blurs the composer.
      textarea.focus();
      dispatchPointer(list, "pointerdown", {
        pointerType: "touch",
        pointerId: 3,
        clientX: 100,
        clientY: 200,
      });
      dispatchPointer(list, "pointerup", {
        pointerType: "touch",
        pointerId: 3,
        clientX: 100,
        clientY: 202,
      });
      expect(document.activeElement).not.toBe(textarea);

      // Touch vertical swipe > 10px blurs even if starting on an interactive element.
      textarea.focus();
      dispatchPointer(actionBtn, "pointerdown", {
        pointerType: "touch",
        pointerId: 4,
        clientX: 100,
        clientY: 200,
      });
      dispatchPointer(actionBtn, "pointermove", {
        pointerType: "touch",
        pointerId: 4,
        clientX: 100,
        clientY: 220,
      });
      expect(document.activeElement).not.toBe(textarea);
    } finally {
      composerCard.remove();
    }
  });
});
