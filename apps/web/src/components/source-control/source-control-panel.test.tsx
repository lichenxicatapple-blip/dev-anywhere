import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { SourceControlFileDiff, SourceControlImageSide } from "@dev-anywhere/shared";
import { useAppStore } from "@/stores/app-store";
import { usePreviewStore } from "@/stores/preview-store";
import { useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { useSourceControlStore } from "@/stores/source-control-store";
import type { RelayClient } from "@/services/relay-client";
import { SourceControlWorkspace } from "./source-control-workspace";

const { relay, copyText, success, error } = vi.hoisted(() => ({
  relay: {
    e2eeActive: true,
    getPreviewScope: vi.fn<RelayClient["getPreviewScope"]>(),
    requestSourceControlStatus: vi.fn<RelayClient["requestSourceControlStatus"]>(),
    requestSourceControlDiff: vi.fn<RelayClient["requestSourceControlDiff"]>(),
    requestSourceControlCommitFiles: vi.fn<RelayClient["requestSourceControlCommitFiles"]>(),
  },
  copyText: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@/hooks/use-relay-setup", () => ({ relayClientRef: relay, wsManagerRef: null }));
vi.mock("@/lib/copy-text", () => ({ copyText }));
vi.mock("@/components/toast", () => ({ toast: { success, error } }));

const scope = { proxyId: "p", bindingId: "binding-1" };
const commit = {
  oid: "fe0123456789",
  shortOid: "fe01234",
  subject: "修正重连",
  authorName: "小陈",
  authoredAt: Date.now(),
};
const status: Awaited<ReturnType<RelayClient["requestSourceControlStatus"]>> = {
  type: "source_control_status_response",
  requestId: "r",
  sessionId: "s",
  available: true,
  branch: { head: "feat/read", ahead: 1, behind: 2, detached: false },
  commits: [commit],
  staged: [{ path: "src/pages/a.ts", status: "modified", additions: 2, deletions: 1 }],
  unstaged: [{ path: "中文/b.ts", status: "renamed", oldPath: "旧.ts" }],
  totalChangedCount: 2,
};
const patch: Extract<SourceControlFileDiff, { contentKind: "text" }> = {
  contentKind: "text",
  additions: 2,
  deletions: 1,
  oldText: "first\nconst value = 1;\nend\nafter\n",
  newText: "first\nconst value = 2;\nmore\nend\nafter\n",
  hunks: [
    {
      oldStart: 2,
      newStart: 2,
      oldLines: 2,
      newLines: 3,
      header: "@@ -2,2 +2,3 @@",
      lines: [
        { type: "delete", text: "const value = 1;" },
        { type: "add", text: "const value = 2;" },
        { type: "add", text: "more" },
        { type: "context", text: "end" },
      ],
    },
  ],
};
const bitmap: SourceControlImageSide = {
  mimeType: "image/png",
  byteLength: 68,
  base64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvQewAAAABJRU5ErkJggg==",
};
const state = useSourceControlStore.getState;
const button = (name: string) => screen.getByRole("button", { name });
const slot = (name: string) =>
  document.querySelector<HTMLElement>('[data-slot="source-control-' + name + '"]');
let mobile = false;

function mount(
  children: ReactNode = <div data-slot="pty-keepalive-viewport" />,
  mode: "json" | "pty" = "json",
) {
  return render(
    <StrictMode>
      <main>
        <SourceControlWorkspace sessionId="s" enabled mode={mode}>
          {children}
        </SourceControlWorkspace>
        <div data-slot="pty-keepalive-layer" />
      </main>
    </StrictMode>,
  );
}
async function open(
  options: { phone?: boolean; pty?: boolean; diff?: SourceControlFileDiff } = {},
) {
  mobile = options.phone ?? false;
  if (mobile) vi.stubGlobal("innerWidth", 375);
  if (options.diff) relay.requestSourceControlDiff.mockResolvedValue(options.diff);
  mount(undefined, options.pty ? "pty" : "json");
  await act(async () => {
    state().setOpen("s", true);
  });
  return screen.findByRole("complementary", { name: "源代码管理" });
}
async function readFile() {
  await act(async () => fireEvent.click(button("src/pages/a.ts")));
}

beforeEach(() => {
  vi.clearAllMocks();
  mobile = false;
  vi.stubGlobal("innerWidth", 1320);
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    ...matchMedia(query),
    matches: mobile && (query.includes("max-width: 767.98px") || query.includes("pointer: coarse")),
  }));
  // jsdom has no layout. Give the real TanStack virtualizer a measurable
  // viewport and measured row height rather than replacing it with a mock.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains("sc-viewport")) return 480;
    return mobile ? 28 : 24;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(680);
  useSourceControlStore.setState(useSourceControlStore.getInitialState(), true);
  useChatStore.getState().clearSession("s");
  useSessionStore.setState({
    sessions: [
      {
        sessionId: "s",
        mode: "json",
        kind: "agent",
        cwd: "/repo",
        provider: "claude",
        lastActive: 1,
        state: "idle",
      },
    ],
  });
  usePreviewStore.getState().activateScope(scope);
  useAppStore.setState({ selectedProxyId: "p", connected: true, proxyOnline: true });
  relay.e2eeActive = true;
  relay.getPreviewScope.mockReturnValue(scope);
  relay.requestSourceControlStatus.mockReset().mockResolvedValue(status);
  relay.requestSourceControlDiff.mockReset().mockResolvedValue(patch);
  relay.requestSourceControlCommitFiles.mockReset().mockResolvedValue({
    type: "source_control_commit_files_response",
    requestId: "r",
    sessionId: "s",
    oid: commit.oid,
    files: [{ path: "index.ts", status: "added" }],
  });
  copyText.mockResolvedValue("clipboard");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("source control panel", () => {
  it("keeps the chat and PTY mounted, resizes by keyboard, maximizes, aligns rows and restores", async () => {
    const panel = await open({ pty: true });
    const viewport = document.querySelector('[data-slot="pty-keepalive-viewport"]');
    expect(panel).toHaveAttribute("data-overlay", "false");
    expect(panel.style.width).toBe("686px");
    expect(screen.getByText("feat/read")).toBeVisible();
    expect(screen.getByText("↑1")).toBeVisible();
    expect(screen.getByText("↓2")).toBeVisible();
    const handle = screen.getByRole("separator", { name: "调整源代码管理宽度" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(panel.style.width).toBe("702px");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(panel.style.width).toBe("686px");
    fireEvent.doubleClick(handle);
    expect(state().preferences.width).toBeUndefined();
    fireEvent.click(button("src/pages"));
    expect(screen.queryByRole("button", { name: "src/pages/a.ts" })).toBeNull();
    fireEvent.click(button("平铺列表"));
    expect(screen.getByText("src/pages")).toBeVisible();
    await readFile();
    expect(slot("text")).toHaveAttribute("data-layout", "split");
    expect(panel.querySelectorAll(".sc-viewport")).toHaveLength(2);
    expect(panel.querySelectorAll("mark")).toHaveLength(2);
    expect(panel.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(panel.querySelector(".hljs-number")).toHaveTextContent("1");
    fireEvent.click(button("单栏差异"));
    expect(slot("text")).toHaveAttribute("data-layout", "unified");
    fireEvent.click(button("双栏差异"));
    fireEvent.click(button("最大化"));
    expect(panel).toHaveAttribute("data-wide", "true");
    expect(panel).toHaveAttribute("data-maximized", "true");
    expect(screen.getByText("最近提交")).toBeVisible();
    const treeHandle = screen.getByRole("separator", { name: "调整文件树宽度" });
    fireEvent.keyDown(treeHandle, { key: "ArrowRight" });
    expect(treeHandle).toHaveAttribute("aria-valuenow", "272");
    fireEvent.doubleClick(treeHandle);
    expect(treeHandle).toHaveAttribute("aria-valuenow", "256");
    expect(document.querySelector('[data-slot="pty-keepalive-viewport"]')).toBe(viewport);
    expect(document.querySelector<HTMLElement>('[data-slot="pty-keepalive-layer"]')?.inert).toBe(
      true,
    );
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(panel).toHaveAttribute("data-maximized", "false");
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(slot("panel")).toBeNull();
    expect(document.querySelector('[data-slot="pty-keepalive-viewport"]')).toBe(viewport);
  });

  it("quotes a Shift range in the draft without replacing an existing quote, then navigates by keyboard", async () => {
    const panel = await open();
    useChatStore.getState().setInputDraft("s", "请检查");
    useChatStore.getState().setQuotedMessage("s", { from: "assistant", text: "保留" });
    await readFile();
    fireEvent.click(button("新文件第 4 行"));
    fireEvent.click(button("新文件第 2 行"), { shiftKey: true });
    fireEvent.click(button("引用到对话"));
    expect(useChatStore.getState().bySessionId.s).toMatchObject({
      inputDraft: "请检查\nsrc/pages/a.ts:L2-L4 ",
      quotedMessage: { text: "保留" },
    });
    await act(async () => fireEvent.keyDown(panel, { key: "j" }));
    expect(relay.requestSourceControlDiff).toHaveBeenLastCalledWith("s", {
      target: { kind: "unstaged" },
      path: "中文/b.ts",
      oldPath: "旧.ts",
      status: "renamed",
    });
    expect(state().bySessionId.s.selection).toBeUndefined();
    await act(async () => fireEvent.keyDown(panel, { key: "ArrowUp", altKey: true }));
    expect(state().bySessionId.s.selectedFile?.target.kind).toBe("staged");
    fireEvent.keyDown(document.body, { key: "j" });
    expect(state().bySessionId.s.selectedFile?.target.kind).toBe("staged");
  });

  it("fits a desktop squeezed by the sidebar and keeps long tokens literal", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    const text = 'const title = "' + "中".repeat(401) + '";';
    const panel = await open({
      diff: {
        ...patch,
        oldText: undefined,
        newText: undefined,
        hunks: [{ ...patch.hunks[0], lines: [{ type: "add", text }] }],
      },
    });
    expect(panel).toHaveAttribute("data-overlay", "true");
    expect(panel).toHaveAttribute("data-mobile", "false");
    expect(screen.queryByRole("separator")).toBeNull();
    await readFile();
    expect(slot("text")).toHaveAttribute("data-layout", "unified");
    expect(panel.querySelector(".sc-code")?.textContent).toBe(text);
    expect(panel.querySelector(".hljs-keyword")).toBeNull();
    expect(screen.queryByRole("button", { name: "展开全部上下文" })).toBeNull();
    await act(async () => fireEvent.click(button("复制路径")));
    expect(copyText).toHaveBeenCalledWith("src/pages/a.ts", { allowUserGestureFallback: true });
    expect(success).toHaveBeenCalledWith("已复制路径");
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(slot("panel")).toBeNull();
  });

  it("ignores Alt+Escape and closes in one Escape after a maximized desktop narrows", async () => {
    state().configure({ maximized: true });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    const panel = await open();
    expect(screen.queryByRole("button", { name: "还原" })).toBeNull();
    expect(fireEvent.keyDown(panel, { key: "Escape", altKey: true })).toBe(true);
    expect(state().preferences.maximized).toBe(true);
    expect(slot("panel")).toBe(panel);
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(slot("panel")).toBeNull();
  });

  it("remeasures paired and single wrapped rows without changing fixed row heights", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains("sc-viewport")) return 480;
      if (this.querySelector(".sc-gap")) return 34;
      return this.querySelectorAll(".sc-line").length > 1 ? 64 : 44;
    });
    const panel = await open();
    await readFile();
    const height = () => panel.querySelector<HTMLElement>(".sc-canvas")?.style.height;
    expect(height()).toBe(2 * 34 + 3 * 24 + "px");
    fireEvent.click(button("自动换行"));
    expect(height()).toBe(2 * 34 + 3 * 64 + "px");
    fireEvent.click(button("单栏差异"));
    expect(height()).toBe(2 * 34 + 4 * 44 + "px");
    fireEvent.click(button("自动换行"));
    expect(height()).toBe(2 * 34 + 4 * 24 + "px");
  });

  it("anchors the visible line across a split/unified switch, expansion and hunk jumps", async () => {
    const changes = Array.from({ length: 48 }, (_, i) => ({
      type: "context" as const,
      text: "row " + i,
    }));
    const diff = {
      ...patch,
      oldText: undefined,
      newText: Array.from({ length: 130 }, (_, i) => "row " + i).join("\n"),
      hunks: [
        {
          ...patch.hunks[0],
          lines: [...patch.hunks[0].lines, ...changes],
          oldLines: 50,
          newLines: 51,
        },
        {
          header: "@@ -80 +81 @@",
          oldStart: 80,
          newStart: 81,
          oldLines: 48,
          newLines: 48,
          lines: changes,
        },
      ],
    };
    const panel = await open({ diff });
    await readFile();
    const [left, right] = panel.querySelectorAll<HTMLElement>(".sc-viewport");
    Object.defineProperties(left, { scrollHeight: { value: 4000 }, clientHeight: { value: 480 } });
    left.scrollTop = 34 + 24 * 15;
    fireEvent.scroll(left);
    expect(right.scrollTop).toBe(left.scrollTop);
    fireEvent.click(button("单栏差异"));
    expect(left.scrollTop).toBe(34 + 24 * 16);
    fireEvent.click(button("展开全部上下文"));
    expect(left.scrollTop).toBe(24 * 17);
    fireEvent.click(button("收起上下文"));
    expect(left.scrollTop).toBe(34 + 24 * 16);
    left.scrollTo = vi.fn();
    fireEvent.keyDown(panel, { key: "]" });
    expect(left.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 34 * 2 + 24 * 52 }));
    fireEvent.keyDown(panel, { key: "[" });
    expect(left.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 34 }));
  });

  it("supports pointer resizing, clamps both edges and keeps focus when switching files", async () => {
    const panel = await open();
    const handle = screen.getByRole("separator", { name: "调整源代码管理宽度" });
    vi.stubGlobal("PointerEvent", MouseEvent);
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = () => true;
    handle.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(handle, { button: 0, clientX: 700 });
    fireEvent.pointerMove(handle, { clientX: 1200 });
    expect(panel.style.width).toBe("360px");
    await act(async () => fireEvent.pointerUp(handle, { clientX: 0 }));
    expect(panel.style.width).toBe("1000px");
    expect(panel).toHaveAttribute("data-wide", "true");
    expect(handle.setPointerCapture).toHaveBeenCalledOnce();
    expect(handle.releasePointerCapture).toHaveBeenCalledOnce();
    handle.hasPointerCapture = () => false;
    fireEvent.pointerDown(handle, { button: 0, clientX: 0 });
    fireEvent.pointerUp(handle, { clientX: 16 });
    expect(panel.style.width).toBe("984px");
    expect(handle.releasePointerCapture).toHaveBeenCalledOnce();
    expect(state().bySessionId.s.selectedFile?.file.path).toBe("src/pages/a.ts");
    expect(relay.requestSourceControlDiff).toHaveBeenCalledTimes(1);
    fireEvent.doubleClick(handle);
    button("下一个文件").focus();
    await act(async () => fireEvent.keyDown(button("下一个文件"), { key: "j" }));
    expect(panel).toHaveFocus();
    await act(async () => fireEvent.keyDown(panel, { key: "k" }));
    fireEvent.click(button("返回文件列表"));
    expect(button("src/pages/a.ts")).toHaveFocus();
  });

  it("uses phone overview → file → overview, one gutter, context controls and one-handed range quoting", async () => {
    const panel = await open({ phone: true });
    expect(panel).toHaveAttribute("data-mobile", "true");
    expect(panel).toHaveAttribute("data-overlay", "true");
    expect(screen.queryByRole("separator")).toBeNull();
    expect(screen.getByText("暂存")).toBeVisible();
    expect(button("更改 2")).toHaveAttribute("type", "button");
    expect(button("提交")).toHaveAttribute("type", "button");
    expect(screen.getByRole("button", { name: "更改 2" })).toHaveAttribute("aria-pressed", "true");
    await readFile();
    expect(slot("text")).toHaveAttribute("data-layout", "unified");
    expect(screen.queryByRole("button", { name: "双栏差异" })).toBeNull();
    expect(screen.getByText("1/2")).toBeVisible();
    expect(button("上一个文件")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "旧文件第 3 行" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "展开全部 1 行未改动代码" })[0]);
    expect(screen.getByText("first")).toBeVisible();
    fireEvent.keyDown(button("更多文件操作"), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "自动换行" }));
    expect(slot("text")).toHaveAttribute("data-wrap", "true");
    await act(async () => fireEvent.click(button("下一个文件")));
    expect(screen.getByText("2/2")).toBeVisible();
    fireEvent.click(button("返回文件列表"));
    expect(button("src/pages/a.ts")).toBeVisible();
    await readFile();
    fireEvent.click(button("新文件第 2 行"));
    fireEvent.click(button("新文件第 4 行"));
    expect(button("新文件第 3 行")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button("引用到对话"));
    expect(useChatStore.getState().bySessionId.s.inputDraft).toBe("src/pages/a.ts:L2-L4 ");
    expect(panel).toHaveAttribute("data-closing", "true");
    expect(panel).toHaveAttribute("aria-hidden", "true");
    await waitFor(() => expect(slot("panel")).toBeNull());
  });

  it("reverses mobile closing when reopened mid-exit and keeps the segmented thumb synced", async () => {
    const panel = await open({ phone: true });
    expect(panel.querySelector(".sc-tabs")).toHaveAttribute("data-section", "changes");
    fireEvent.click(button("提交"));
    expect(panel.querySelector(".sc-tabs")).toHaveAttribute("data-section", "commits");
    fireEvent.click(button("关闭源代码管理"));
    expect(panel).toHaveAttribute("data-closing", "true");
    await act(async () => state().setOpen("s", true));
    expect(panel).toHaveAttribute("data-closing", "false");
    expect(slot("panel")).toBe(panel);
    vi.useFakeTimers();
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(slot("panel")).toBe(panel);
  });

  it("handles mobile edge swipe-back with snap-back and dismiss threshold", async () => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    const panel = await open({ phone: true });
    panel.setPointerCapture = vi.fn();
    panel.hasPointerCapture = () => true;
    panel.releasePointerCapture = vi.fn();
    // Short drag cancels back to root without closing.
    fireEvent.pointerDown(panel, { button: 0, clientX: 10, clientY: 200, pointerId: 1 });
    fireEvent.pointerMove(panel, { clientX: 60, clientY: 202, pointerId: 1 });
    expect(panel).toHaveAttribute("data-swiping", "true");
    expect(panel.style.transform).toBe("translateX(50px)");
    fireEvent.pointerUp(panel, { clientX: 60, clientY: 202, pointerId: 1 });
    expect(panel).not.toHaveAttribute("data-swiping");
    expect(panel).toHaveAttribute("data-closing", "false");
    // Fast short flick closes the panel via velocity.
    const down = new MouseEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: 10,
      clientY: 200,
    });
    const move = new MouseEvent("pointermove", { bubbles: true, clientX: 70, clientY: 202 });
    const up = new MouseEvent("pointerup", { bubbles: true, clientX: 70, clientY: 202 });
    Object.defineProperty(down, "timeStamp", { value: 1000 });
    Object.defineProperty(move, "timeStamp", { value: 1040 });
    Object.defineProperty(up, "timeStamp", { value: 1080 });
    fireEvent(panel, down);
    fireEvent(panel, move);
    fireEvent(panel, up);
    expect(panel).toHaveAttribute("data-closing", "true");
    await waitFor(() => expect(slot("panel")).toBeNull());
  });

  it("copies PTY references for the selected commit and returns through the commit hierarchy", async () => {
    await open({ phone: true, pty: true });
    fireEvent.click(button("提交"));
    expect(screen.getByText(commit.shortOid)).toBeVisible();
    await act(async () => fireEvent.click(screen.getByText(commit.subject)));
    expect(relay.requestSourceControlCommitFiles).toHaveBeenCalledWith("s", commit.oid);
    await act(async () => fireEvent.click(button("index.ts")));
    expect(relay.requestSourceControlDiff).toHaveBeenCalledWith(
      "s",
      expect.objectContaining({ path: "index.ts", target: { kind: "commit", oid: commit.oid } }),
    );
    fireEvent.click(button("新文件第 3 行"));
    await act(async () => fireEvent.click(button("复制引用")));
    expect(copyText).toHaveBeenCalledWith("index.ts:L3", { allowUserGestureFallback: true });
    expect(success).toHaveBeenCalledWith("已复制引用");
    expect(useChatStore.getState().bySessionId.s?.inputDraft).toBeFalsy();
    fireEvent.click(button("返回文件列表"));
    fireEvent.click(button("返回提交列表"));
    expect(screen.getByText(commit.subject)).toBeVisible();
    expect(screen.queryByRole("button", { name: "index.ts" })).toBeNull();
  });

  it("retries a phone commit, reports clipboard errors and keeps the reader open", async () => {
    relay.requestSourceControlCommitFiles.mockRejectedValueOnce(new Error("提交加载失败"));
    copyText.mockResolvedValueOnce("failed");
    await open({ phone: true });
    fireEvent.click(button("提交"));
    await act(async () => fireEvent.click(screen.getByText(commit.subject)));
    expect(screen.getByRole("alert")).toHaveTextContent("提交加载失败");
    await act(async () => fireEvent.click(button("重试")));
    await act(async () => fireEvent.click(button("index.ts")));
    fireEvent.keyDown(button("更多文件操作"), { key: "Enter" });
    const copy = await screen.findByRole("menuitem", { name: "复制路径" });
    await act(async () => fireEvent.click(copy));
    expect(error).toHaveBeenCalledWith("复制失败");
    expect(slot("text")).toBeVisible();
  });

  it("keeps the count-only probe from announcing an empty commit history while loading", async () => {
    mobile = true;
    relay.requestSourceControlStatus.mockResolvedValueOnce({ ...status, commits: [] });
    mount();
    await act(async () => {
      await Promise.resolve();
    });
    let resolve!: (value: typeof status) => void;
    relay.requestSourceControlStatus.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await act(async () => state().setOpen("s", true));
    fireEvent.click(await screen.findByRole("button", { name: "提交" }));
    expect(screen.getByText("正在读取提交…")).toBeVisible();
    expect(screen.queryByText("暂无提交")).toBeNull();
    await act(async () => resolve(status));
    expect(screen.getByText(commit.subject)).toBeVisible();
  });

  it.each([
    [{ contentKind: "binary", oldBytes: 512, newBytes: 1024 }, "二进制文件"],
    [
      { contentKind: "submodule", oldOid: "12345678", newOid: "abcdef12", dirty: true },
      "12345678 → abcdef12",
    ],
    [{ ...patch, hunks: [] }, "没有文本更改"],
    [{ ...patch, truncated: true }, "差异过大，仅显示部分内容"],
    [{ contentKind: "image", newImage: { ...bitmap, oversized: true } }, "图片过大，无法预览"],
    [{ contentKind: "image", newImage: { ...bitmap, base64: "PHN2Zy8+" } }, "二进制文件，无法预览"],
    [
      {
        contentKind: "image",
        oldImage: { ...bitmap, mimeType: "image/svg+xml", base64: "PHN2Zy8+" },
      },
      "二进制文件，无法预览",
    ],
    [
      { contentKind: "image", newImage: { ...bitmap, base64: '<img src=x onerror="alert(1)">' } },
      "二进制文件，无法预览",
    ],
  ] as const)("renders non-text and exceptional content safely (%s)", async (diff, description) => {
    const panel = await open({ diff: diff as SourceControlFileDiff });
    await readFile();
    expect(screen.getByText(description, { exact: false })).toBeVisible();
    expect(panel.querySelector("img")).toBeNull();
  });
  it("renders an SVG text patch, escaped entities and markup only as literal text", async () => {
    const code = '<svg onload="bad()"><script>alert(1)</script>&amp;</svg>';
    const panel = await open({
      diff: { ...patch, hunks: [{ ...patch.hunks[0], lines: [{ type: "add", text: code }] }] },
    });
    await readFile();
    expect(panel.querySelector(".sc-code")?.textContent).toBe(code);
    expect(panel.querySelector(".sc-code :is(script,svg,img)")).toBeNull();
  });
  it("compares bitmaps side by side and follows the pointer on the curtain", async () => {
    await open({ phone: true, diff: { contentKind: "image", oldImage: bitmap, newImage: bitmap } });
    await readFile();
    const image = screen.getByRole("img", { name: "修改后" });
    Object.defineProperties(image, { naturalWidth: { value: 96 }, naturalHeight: { value: 128 } });
    fireEvent.load(image);
    expect(screen.getByText("96 × 128")).toBeVisible();
    expect(image).toHaveAttribute("src", "data:image/png;base64," + bitmap.base64);
    expect(button("并排对比")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button("滑块对比"));
    const slider = screen.getByRole("slider");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuenow", "51");
    slider.getBoundingClientRect = () => new DOMRect(15, 0, 300, 200);
    slider.setPointerCapture = vi.fn();
    slider.hasPointerCapture = () => true;
    slider.releasePointerCapture = vi.fn();
    vi.stubGlobal("PointerEvent", MouseEvent);
    fireEvent.pointerDown(slider, { button: 0, clientX: 45 });
    expect(slider).toHaveAttribute("aria-valuenow", "10");
    fireEvent.pointerMove(slider, { clientX: 240 });
    expect(slider).toHaveAttribute("aria-valuenow", "75");
    fireEvent.pointerUp(slider, { clientX: 320 });
    expect(slider).toHaveAttribute("aria-valuenow", "100");
    expect(slider.style.getPropertyValue("--sc-curtain")).toBe("100%");
    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider.style.getPropertyValue("--sc-curtain")).toBe("0%");
    expect(slider).toHaveAttribute("aria-valuenow", "0");
    fireEvent.click(button("并排对比"));
    expect(screen.queryByRole("slider")).toBeNull();
  });
  it("renders only the existing side for an addition", async () => {
    await open({ diff: { contentKind: "image", newImage: bitmap } });
    await readFile();
    expect(screen.getAllByRole("img")).toHaveLength(1);
    expect(screen.getByText("68 B")).toBeVisible();
    expect(screen.queryByRole("button", { name: "滑块对比" })).toBeNull();
  });

  it("recovers when a refresh replaces a damaged image without changing the path", async () => {
    await open({ diff: { contentKind: "image", newImage: { ...bitmap, base64: "iVBORw0KGgo=" } } });
    await readFile();
    fireEvent.error(screen.getByRole("img"));
    expect(screen.getByText("无法预览")).toBeVisible();
    relay.requestSourceControlDiff.mockResolvedValue({ contentKind: "image", newImage: bitmap });
    await act(async () => fireEvent.click(button("刷新")));
    expect(screen.getByRole("img")).toHaveAttribute(
      "src",
      "data:image/png;base64," + bitmap.base64,
    );
  });

  it("rejects an SVG filename even when the response claims a valid PNG", async () => {
    relay.requestSourceControlStatus.mockResolvedValue({
      ...status,
      staged: [{ path: "ICON.SVG", status: "added" }],
    });
    const panel = await open({ diff: { contentKind: "image", newImage: bitmap } });
    await act(async () => fireEvent.click(button("ICON.SVG")));
    expect(screen.getByText("二进制文件，无法预览")).toBeVisible();
    expect(panel.querySelector("img")).toBeNull();
  });

  it("shows clean, truncated, failed and unavailable repositories and supports retry", async () => {
    relay.requestSourceControlStatus.mockRejectedValue(new Error("无法读取仓库"));
    await open();
    expect(screen.getByRole("alert")).toHaveTextContent("无法读取仓库");
    relay.requestSourceControlStatus.mockResolvedValue({
      ...status,
      staged: [],
      unstaged: [],
      totalChangedCount: 0,
      truncatedFiles: true,
    });
    await act(async () => fireEvent.click(button("重试")));
    expect(screen.getByText("工作区干净")).toBeVisible();
    expect(screen.getByText("仅显示部分文件")).toBeVisible();
    relay.requestSourceControlStatus.mockResolvedValue({ ...status, available: false });
    await act(async () => fireEvent.click(button("刷新")));
    expect(screen.getByText("当前目录不是 Git 仓库")).toBeVisible();
  });
  it("recovers from a failed diff without hiding the selected file", async () => {
    relay.requestSourceControlDiff.mockRejectedValueOnce(new Error("读取失败"));
    await open();
    await readFile();
    expect(screen.getByRole("alert")).toHaveTextContent("读取失败");
    await act(async () => fireEvent.click(button("重试")));
    expect(slot("text")).toBeVisible();
  });
  it("virtualizes large patches and skips syntax work on large diffs", async () => {
    const lines = Array.from({ length: 1650 }, (_, index) => ({
      type: "add" as const,
      text: "const value = " + index,
    }));
    const panel = await open({
      diff: {
        ...patch,
        hunks: [{ header: "@@", newStart: 1, newLines: 1650, oldStart: 0, oldLines: 0, lines }],
      },
    });
    await readFile();
    expect(panel.querySelectorAll(".sc-line").length).toBeGreaterThan(1);
    expect(panel.querySelectorAll(".sc-line").length).toBeLessThan(100);
    expect(panel.querySelector(".hljs-keyword")).toBeNull();
  });
});

describe("routed source control refresh", () => {
  function finishTurn(state: "working" | "compacting") {
    const update = useSessionStore.getState().updateSessionState;
    update("s", state);
    update("s", "idle");
  }

  it("probes once under StrictMode, coalesces turn completions and drops pending refreshes on unmount", async () => {
    vi.useFakeTimers();
    const view = mount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(relay.requestSourceControlStatus).toHaveBeenCalledExactlyOnceWith("s", {
      includeStats: false,
      commitLimit: 0,
    });
    expect(slot("panel")).toBeNull();
    act(() => {
      finishTurn("working");
      finishTurn("compacting");
    });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(relay.requestSourceControlStatus).toHaveBeenCalledTimes(2);
    expect(relay.requestSourceControlStatus).toHaveBeenLastCalledWith("s", {
      includeStats: false,
      commitLimit: 0,
    });
    act(() => finishTurn("compacting"));
    view.unmount();
    await vi.advanceTimersByTimeAsync(2000);
    expect(relay.requestSourceControlStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps the current reader, scroll and selection on visibility and shows a note when the change disappears", async () => {
    await open();
    await readFile();
    const viewport = slot("text")!.querySelector<HTMLElement>(".sc-viewport")!;
    viewport.scrollLeft = 22;
    fireEvent.click(button("新文件第 3 行"));
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const calls = relay.requestSourceControlStatus.mock.calls.length;
    relay.requestSourceControlDiff.mockResolvedValue({ ...patch });
    act(() => {
      fireEvent(document, new Event("visibilitychange"));
      finishTurn("compacting");
    });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(relay.requestSourceControlStatus).toHaveBeenCalledTimes(calls + 1);
    expect(relay.requestSourceControlStatus).toHaveBeenLastCalledWith("s", {
      includeStats: true,
      commitLimit: 30,
    });
    expect(relay.requestSourceControlDiff).toHaveBeenCalledTimes(2);
    expect(button("新文件第 3 行")).toHaveAttribute("aria-pressed", "true");
    expect(slot("text")!.querySelector(".sc-viewport")).toBe(viewport);
    expect(viewport.scrollLeft).toBe(22);
    relay.requestSourceControlStatus.mockResolvedValue({ ...status, staged: [] });
    act(() => finishTurn("working"));
    await act(async () => vi.advanceTimersByTimeAsync(1300));
    expect(screen.getByText("文件已无更改，保留上次差异")).toBeVisible();
    expect(button("新文件第 3 行")).toBeVisible();
    expect(relay.requestSourceControlDiff).toHaveBeenCalledTimes(2);
  });

  it("drops queued and manual refreshes when an open panel loses encryption", async () => {
    await open();
    await readFile();
    const refresh = button("刷新");
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    relay.requestSourceControlStatus.mockClear();
    relay.requestSourceControlDiff.mockClear();
    act(() => finishTurn("working"));
    relay.e2eeActive = false;
    await act(async () => vi.advanceTimersByTimeAsync(500));
    fireEvent.click(refresh);
    const unpaired = { ...scope, bindingId: "unpaired" };
    relay.getPreviewScope.mockReturnValue(unpaired);
    act(() => usePreviewStore.getState().activateScope(unpaired));
    expect(slot("panel")).toBeNull();
    act(() => {
      fireEvent(document, new Event("visibilitychange"));
      finishTurn("compacting");
    });
    await act(async () => vi.advanceTimersByTimeAsync(10_500));
    expect(relay.requestSourceControlStatus).not.toHaveBeenCalled();
    expect(relay.requestSourceControlDiff).not.toHaveBeenCalled();
    expect(state().bySessionId.s.pending).toEqual({});
  });

  it("does not probe offline or poll non-repositories on each turn", async () => {
    vi.useFakeTimers();
    useAppStore.setState({ proxyOnline: false });
    relay.requestSourceControlStatus.mockResolvedValue({ ...status, available: false });
    const offline = mount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(relay.requestSourceControlStatus).not.toHaveBeenCalled();
    offline.unmount();
    useAppStore.setState({ proxyOnline: true });
    mount();
    await act(async () => {
      await Promise.resolve();
    });
    act(() => finishTurn("working"));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(relay.requestSourceControlStatus).toHaveBeenCalledTimes(1);
  });

  it("ignores a delayed probe when the same proxy reconnects on another binding", async () => {
    let resolve!: (value: typeof status) => void;
    relay.requestSourceControlStatus.mockReturnValueOnce(
      new Promise((yes) => {
        resolve = yes;
      }),
    );
    mount();
    await act(async () => {
      await Promise.resolve();
    });
    const next = { ...scope, bindingId: "binding-2" };
    relay.getPreviewScope.mockReturnValue(next);
    await act(async () => usePreviewStore.getState().activateScope(next));
    expect(relay.requestSourceControlStatus).toHaveBeenCalledTimes(2);
    await act(async () => resolve({ ...status, totalChangedCount: 99 }));
    expect(state().bySessionId.s.status?.totalChangedCount).toBe(2);
  });

  it("hides the worktree switcher for single repos and qualifies citations for external worktrees", async () => {
    const first = await open();
    expect(first.querySelector('[data-slot="source-control-worktree-trigger"]')).toBeNull();
    cleanup();

    const worktrees = [
      { path: "/repo", name: "repo", branch: "main", current: true },
      { path: "/repo.wt/feat-wt", name: "feat-wt", branch: "feat/wt" },
    ];
    relay.requestSourceControlStatus
      .mockResolvedValueOnce({ ...status, repoRoot: "/repo", worktrees })
      .mockResolvedValueOnce({
        ...status,
        repoRoot: "/repo.wt/feat-wt",
        branch: { head: "feat/wt", ahead: 0, behind: 0, detached: false },
        worktrees,
      });

    useSourceControlStore.setState(useSourceControlStore.getInitialState(), true);
    await open();
    const trigger = await screen.findByRole("button", { name: "切换 worktree" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    const option = await screen.findByRole("menuitem", { name: /feat\/wt/ });
    await act(async () => fireEvent.click(option));

    await waitFor(() =>
      expect(relay.requestSourceControlStatus).toHaveBeenLastCalledWith("s", {
        includeStats: true,
        commitLimit: 30,
        worktreePath: "/repo.wt/feat-wt",
      }),
    );

    await readFile();
    fireEvent.click(button("复制路径"));
    expect(copyText).toHaveBeenCalledWith("/repo.wt/feat-wt/src/pages/a.ts", {
      allowUserGestureFallback: true,
    });
    const lineButton = await screen.findByRole("button", { name: "新文件第 2 行" });
    fireEvent.click(lineButton);
    fireEvent.click(button("引用到对话"));
    expect(useChatStore.getState().bySessionId.s?.inputDraft).toBe(
      "/repo.wt/feat-wt/src/pages/a.ts:L2 ",
    );
  });

  it("shows aggregated additions and deletions on file groups and commit headers", async () => {
    relay.requestSourceControlStatus.mockResolvedValueOnce({
      ...status,
      staged: [
        { path: "src/pages/a.ts", status: "modified", additions: 10, deletions: 3 },
        { path: "src/pages/b.ts", status: "added", additions: 5, deletions: 0 },
      ],
      unstaged: [{ path: "bin.dat", status: "modified", binary: true }],
      totalChangedCount: 3,
    });
    relay.requestSourceControlCommitFiles.mockResolvedValueOnce({
      type: "source_control_commit_files_response",
      requestId: "c",
      sessionId: "s",
      oid: commit.oid,
      commit: { ...commit, parentOids: [] },
      files: [
        { path: "src/a.ts", status: "modified", additions: 7, deletions: 2 },
        { path: "src/b.ts", status: "deleted", additions: 0, deletions: 9 },
      ],
    });

    await open();
    const groupStats = document.querySelectorAll('[data-slot="source-control-group-stats"]');
    expect(groupStats).toHaveLength(1);
    expect(groupStats[0].textContent).toBe("+15-3");

    fireEvent.click(button("提交"));
    await act(async () => fireEvent.click(screen.getByText(commit.subject)));
    const commitStats = await waitFor(() => {
      const node = document.querySelector('[data-slot="source-control-commit-stats"]');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(commitStats.textContent).toBe("+7-11");
  });
});
