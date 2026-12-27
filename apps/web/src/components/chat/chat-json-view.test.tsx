import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/stores/app-store";
import { useChatStore } from "@/stores/chat-store";
import { ChatJsonView } from "./chat-json-view";

const rows = vi.hoisted(() => ({
  height: 1000,
  getTotalSize: () => rows.height,
  getVirtualItems: () => [{ index: 0, key: "row", start: 0 }],
  measureElement: vi.fn(),
  measure: vi.fn(),
  scrollToIndex: vi.fn(),
}));
vi.mock("@tanstack/react-virtual", () => ({ useVirtualizer: () => rows }));
vi.mock("@/hooks/use-relay-setup", () => ({ relayClientRef: null }));
vi.mock("./message-bubble", () => ({
  MessageBubble: ({
    message,
    waitingApproval,
  }: {
    message: { text: string };
    waitingApproval: boolean;
  }) => <div data-waiting={waitingApproval}>{message.text}</div>,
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
      "max-h-[55%]",
      "overflow-y-auto",
      "bg-transparent",
    );
    expect(tray.style.bottom).toContain("--dev-voice-dock-clearance");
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
});
