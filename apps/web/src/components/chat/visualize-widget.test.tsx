import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/stores/app-store";
import { useChatStore, EMPTY_SLICE } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { MediaPreviewHost, MediaPreviewProvider } from "./media-preview";
import { MessageBubble } from "./message-bubble";
import { MarkdownView } from "./markdown-view";
import { parseVisualization } from "./remark-visualize";

const mocks = vi.hoisted(() => ({
  scope: { proxyId: "p", bindingId: "b" },
  request: vi.fn(),
  download: vi.fn(),
  send: vi.fn(),
  getScope: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    getPreviewScope: mocks.getScope,
    requestRemoteFileUrl: mocks.request,
    sendEnvelope: mocks.send,
  },
}));
vi.mock("./file-download-link", () => ({ useFileDownload: () => ({ download: mocks.download }) }));
vi.mock("@/components/toast", () => ({ toast: { error: mocks.error } }));

const html = "<div id='widget'>Test</div><script>window.example = 1;</script>";
const path = "/tmp/test.html";
function directive(options: unknown = { path }) {
  return "\ue200visualize\ue202" + JSON.stringify(options) + "\ue201";
}

function content(text = directive(), scope: typeof mocks.scope | null = mocks.scope) {
  return (
    <MediaPreviewHost scope={scope}>
      <MediaPreviewProvider sessionId="s">
        <MessageBubble
          message={{
            id: "m1",
            role: "assistant",
            text,
            isPartial: false,
            timestamp: 0,
            toolCalls: [],
          }}
        />
      </MediaPreviewProvider>
    </MediaPreviewHost>
  );
}

function frameConfig(frame: HTMLIFrameElement) {
  return JSON.parse(
    frame.srcdoc.match(/<script type="application\/json">(.*?)<\/script>/s)![1],
  ) as { channel: string; initial: string };
}
function post(
  frame: HTMLIFrameElement,
  data: Record<string, unknown>,
  origin = "null",
  source = frame.contentWindow,
) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { channel: frameConfig(frame).channel, ...data },
        origin,
        source,
      }),
    );
  });
}

function connect(frame: HTMLIFrameElement) {
  const port = { postMessage: vi.fn(), close: vi.fn() };
  const ready = new MessageEvent("message", {
    data: { channel: frameConfig(frame).channel, type: "ready" },
    origin: "null",
    source: frame.contentWindow,
    ports: [port as unknown as MessagePort],
  });
  act(() => {
    window.dispatchEvent(ready);
  });
  return port;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getScope.mockReturnValue(mocks.scope);
  mocks.request.mockResolvedValue({
    success: true,
    sessionId: "s",
    path,
    size: html.length,
    mtimeMs: 1,
    url: "/api/remote-files/token",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(html)),
  );
  useAppStore.setState({
    selectedProxyId: "p",
    connected: true,
    proxyOnline: true,
    proxySwitchTarget: null,
  });
  useSessionStore.setState({
    sessions: [
      {
        sessionId: "s",
        kind: "agent",
        mode: "json",
        provider: "codex",
        state: "idle",
        cwd: "/tmp",
        lastActive: 1,
      },
    ],
  });
  useChatStore.setState({ bySessionId: { s: { ...EMPTY_SLICE, inputDraft: "untouched" } } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("data-theme");
});

describe("assistant visualize directives", () => {
  it("keeps soft line breaks in streamed JSON private, including an invalid final fragment", async () => {
    const raw = '\ue200visualize\ue202{\n  "path":"/tmp/test.html",\n  "title":"图 A"';
    const { container, rerender } = render(
      <MarkdownView text={raw} assistantMessageId="m" isPartial />,
    );
    expect(container.textContent).toBe("正在生成可视化组件…");
    rerender(<MarkdownView text={raw + "\n\n下一段"} assistantMessageId="m" />);
    expect(container.textContent).toBe("无法解析可视化组件\n下一段");
    expect(container.querySelector('[data-slot="inline-file-download-link"]')).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
    rerender(content(raw + "\n}\ue201\n正常正文"));
    await screen.findByLabelText("全屏查看");
    expect(container.querySelector("iframe")?.title).toBe("图 A");
    expect(container.textContent).toContain("正常正文");
  });

  it("keeps directive samples verbatim inside code, fences and user messages", () => {
    const text = directive({ path: "file:///tmp/example.html" });
    const { container, rerender } = render(
      <MarkdownView
        text={["`" + text + "`", "", "~~~text", text, "~~~"].join("\n")}
        assistantMessageId="m"
      />,
    );
    expect(container.querySelector('[data-slot="markdown-inline-code"]')?.textContent).toBe(text);
    expect(container.querySelector("pre")?.textContent?.trim()).toBe(text);
    expect(container.querySelector('[data-slot="inline-file-download-link"]')).toBeNull();
    rerender(<MarkdownView tone="on-primary" text={text} />);
    expect(container.querySelector('[data-slot="visualize-widget"]')).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("shows partial markers privately and consumes malformed or remote directives without linkifying their payload", () => {
    const { container, rerender } = render(
      <MarkdownView
        text={'前文\ue200visualize\ue202{"path":"/tmp/bad.html"'}
        assistantMessageId="m"
        isPartial
      />,
    );
    expect(container.textContent).toBe("前文正在生成可视化组件…");
    rerender(
      <MarkdownView
        text={
          "前文\ue200visualize\ue202{bad}\ue201后文 " +
          directive({ path: "https://bad.example/test.html" })
        }
        assistantMessageId="m"
      />,
    );
    expect(container.textContent).toBe("前文无法解析可视化组件后文 无法解析可视化组件");
    expect(container.querySelector("iframe,a,button,[role=button]")).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([
    "//host/a.htm",
    "\\\\remote\\a.html",
    "a.html\nbad.html",
    "evil:secret.html",
    "about:blank.html",
    "file://remote/page.html",
    "./a.md",
    "a.html?x.html",
    "/tmp/x.html#x.html",
    "",
  ])("refuses %s", (path) => {
    expect(parseVisualization(directive({ path }))).toBeNull();
  });

  it("keeps literal JSON through Markdown including windows escapes, code punctuation and titles", async () => {
    const input = "C:\\demo\\two__parts__\\[chart].htm";
    const title = "A `dashboard` and *B*";
    const { container } = render(
      content("前文 " + directive({ path: input, mode: "wide", title }) + " 后文"),
    );
    await screen.findByLabelText("全屏查看");
    const frame = container.querySelector("iframe")!;
    expect(frame.title).toBe(title);
    expect(frame.closest('[data-slot="visualize-widget"]')).toHaveAttribute("data-mode", "wide");
    expect(mocks.request).toHaveBeenCalledWith(
      "s",
      input,
      "download",
      undefined,
      expect.any(AbortSignal),
    );
    expect(container.textContent).not.toMatch(/[\ue200-\ue202]|"path"/);
    expect(container.querySelector('[data-slot="inline-file-download-link"]')).toBeNull();
    expect(container.textContent).toContain("后文");
    fireEvent.click(screen.getByLabelText("下载 HTML"));
    expect(mocks.download).toHaveBeenCalledWith(input);
    fireEvent.click(screen.getByLabelText("刷新"));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  });
});

async function mounted() {
  const view = render(content());
  await screen.findByLabelText("全屏查看");
  const frame = view.container.querySelector("iframe")!;
  return { ...view, frame, port: connect(frame) };
}

describe("sandboxed widgets", () => {
  it("loads lazily, offers download on failure, and retries without leaving chat", async () => {
    let near!: () => void;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback) {
          near = () =>
            cb([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
        }
        observe() {}
        disconnect() {}
      },
    );
    mocks.request.mockResolvedValueOnce({ success: false, error: "文件不存在" });
    render(content(directive({ path: "work/widget.htm" })));
    await screen.findByLabelText("正在加载可视化组件");
    expect(mocks.request).not.toHaveBeenCalled();
    act(near);
    await screen.findByText("文件不存在");
    fireEvent.click(screen.getByLabelText("下载 HTML"));
    expect(mocks.download).toHaveBeenCalledWith("work/widget.htm");
    fireEvent.click(screen.getByLabelText("重试"));
    await screen.findByLabelText("全屏查看");
    expect(mocks.request).toHaveBeenCalledTimes(2);
  });

  it("uses opaque srcdoc, ignores mismatched frames, tokens and origins, and clamps measured height", async () => {
    const { container, frame } = await mounted();
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("src")).toBeNull();
    expect(container.querySelector("#widget,script")).toBeNull();
    expect(frame.srcdoc).toContain(html);
    expect(frame.srcdoc.indexOf("Content-Security-Policy")).toBeLessThan(
      frame.srcdoc.indexOf(html),
    );
    for (const policy of [
      "default-src 'none'",
      "connect-src blob: data:",
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "https://persistent.oaistatic.com/plugins/visualize/",
    ])
      expect(frame.srcdoc).toContain(policy);
    const height = { type: "height", height: 455 };
    post(frame, { ...height, channel: "forged" });
    post(frame, height, "https://other.example");
    post(frame, height, "null", window);
    post(frame, { type: "height", height: NaN });
    expect(frame.style.height).toBe("180px");
    post(frame, { type: "initialLayout", height: 455 });
    expect(frame.style.height).toBe("455px");
    const source = frame.srcdoc;
    post(frame, { type: "height", height: 100000 });
    expect(frame.style.height).toBe("2400px");
    post(frame, { type: "height", height: -1 });
    expect(frame.style.height).toBe("120px");
    expect(frame.srcdoc).toBe(source);
  });

  it("sends theme updates to the original document only, without replacing the frame", async () => {
    const { frame, port, unmount } = await mounted();
    const outbound = vi.spyOn(frame.contentWindow!, "postMessage");
    const other = connect(frame);
    const source = frame.srcdoc;
    document.documentElement.dataset.theme = "dark";
    await waitFor(() => expect(frame.style.colorScheme).toBe("dark"));
    expect(port.postMessage).toHaveBeenLastCalledWith({
      channel: frameConfig(frame).channel,
      type: "theme",
      theme: "dark",
    });
    expect(other.postMessage).not.toHaveBeenCalled();
    expect(outbound).not.toHaveBeenCalled();
    expect(frame.srcdoc).toBe(source);
    unmount();
    expect(port.close).toHaveBeenCalledOnce();
  });

  it("preserves state in a portal with a separate channel, rejects large states and does not echo changes to their originator", async () => {
    const { frame, container, port } = await mounted();
    const first = JSON.stringify({
      modelContent: { line: "S" },
      privateContent: "</script><script>alert(1)</script>",
    });
    const spy = port.postMessage.mockClear();
    post(frame, { type: "state", json: first });
    post(frame, { type: "state", json: JSON.stringify({ privateContent: "多".repeat(6000) }) });
    post(frame, { type: "state", json: "{malformed" });
    expect(spy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("全屏查看"));
    const dialog = await screen.findByRole("dialog");
    const expanded = dialog.querySelector("iframe")!;
    connect(expanded);
    expect(container.contains(expanded)).toBe(false);
    expect(frameConfig(expanded).channel).not.toBe(frameConfig(frame).channel);
    expect(frameConfig(expanded).initial).toBe(first);
    expect(expanded.srcdoc).not.toContain("alert(1)</script>");
    const second = JSON.stringify({ modelContent: { line: "I" }, privateContent: null });
    post(expanded, { type: "state", json: second });
    expect(spy).toHaveBeenCalledWith({
      channel: frameConfig(frame).channel,
      type: "state",
      json: second,
    });
    post(expanded, { type: "escape" });
    expect(container.querySelector("iframe")).toBe(frame);
    expect(frame.isConnected).toBe(true);
  });

  it("tears down the expanded frame on disconnect and does not reuse source or state after a new binding", async () => {
    const { frame, rerender, container } = await mounted();
    post(frame, { type: "state", json: '{"privateContent":42}' });
    fireEvent.click(screen.getByLabelText("全屏查看"));
    expect(document.querySelectorAll("iframe")).toHaveLength(2);
    rerender(content(directive(), null));
    expect(document.querySelector("iframe")).toBeNull();
    const scope = { proxyId: "p", bindingId: "next" };
    mocks.getScope.mockReturnValue(scope);
    rerender(content(directive(), scope));
    await screen.findByLabelText("全屏查看");
    expect(frameConfig(container.querySelector("iframe")!).initial).toBe("null");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never sends without the user's explicit current-session confirmation and preserves drafts", async () => {
    const { frame } = await mounted();
    const data = { type: "followup", prompt: "<b>请解释 S 曲线</b>\n第二行", title: "选择", id: 1 };
    post(frame, { ...data, channel: "forged" });
    post(frame, data, "null", window);
    post(frame, { ...data, prompt: "a".repeat(8193) });
    post(frame, { ...data, title: "a".repeat(251) });
    expect(screen.queryByRole("dialog")).toBeNull();
    post(frame, data);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/解释 S/).textContent).toBe(data.prompt);
    expect(dialog.querySelector("b")).toBeNull();
    expect(mocks.send).not.toHaveBeenCalled();
    const cancel = within(dialog).getByText("取消");
    await waitFor(() => expect(cancel).toHaveFocus());
    fireEvent.click(cancel);
    post(frame, data);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.send).not.toHaveBeenCalled();
    post(frame, { ...data, id: 2 });
    fireEvent.click(screen.getByText("确认发送"));
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "user_input",
        sessionId: "s",
        payload: expect.objectContaining({ text: data.prompt }),
      }),
    );
    expect(useChatStore.getState().bySessionId.s.inputDraft).toBe("untouched");
    post(frame, { ...data, id: 3 });
    fireEvent.click(screen.getByText("确认发送"));
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().bySessionId.s.messages.at(-1)).toMatchObject({
      text: data.prompt,
      deliveryStatus: "queued",
    });
  });

  it("rechecks binding and approval status at confirmation time", async () => {
    const { frame } = await mounted();
    const data = { type: "followup", prompt: "继续", title: "", id: 1 };
    post(frame, data);
    mocks.getScope.mockReturnValue({ ...mocks.scope, bindingId: "next" });
    fireEvent.click(screen.getByText("确认发送"));
    mocks.getScope.mockReturnValue(mocks.scope);
    post(frame, { ...data, id: 2 });
    useSessionStore.getState().updateSessionState("s", "waiting_approval");
    fireEvent.click(screen.getByText("确认发送"));
    expect(mocks.error).toHaveBeenCalledTimes(2);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("will not jump another queued message, send during upload or leave a live confirmation after switching sessions", async () => {
    const { frame, port, rerender } = await mounted();
    const data = { type: "followup", prompt: "继续", title: "", id: 1 };
    post(frame, data);
    useChatStore.setState({ bySessionId: { s: { ...EMPTY_SLICE, pendingAttachmentUploads: 1 } } });
    fireEvent.click(screen.getByText("确认发送"));
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "result", id: 1, sent: false }),
    );
    post(frame, { ...data, id: 2 });
    useChatStore.setState({
      bySessionId: {
        s: {
          ...EMPTY_SLICE,
          messages: [
            {
              id: "earlier",
              role: "user",
              text: "earlier",
              isPartial: false,
              timestamp: 0,
              toolCalls: [],
              deliveryStatus: "queued",
            },
          ],
        },
      },
    });
    fireEvent.click(screen.getByText("确认发送"));
    expect(mocks.error).toHaveBeenCalledTimes(2);
    post(frame, { ...data, id: 3 });
    const old = screen.getByText("确认发送");
    rerender(
      <MediaPreviewHost scope={mocks.scope}>
        <MediaPreviewProvider sessionId="other">Other session</MediaPreviewProvider>
      </MediaPreviewHost>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(old);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(useChatStore.getState().bySessionId.s.messages).toHaveLength(1);
  });

  it("keeps the skeleton until initialLayout, reuses cached height on remount, and never lets fullscreen overwrite it", async () => {
    const view = render(
      <MediaPreviewHost scope={mocks.scope}>
        <MediaPreviewProvider sessionId="s">
          <MessageBubble
            message={{
              id: "m1",
              role: "assistant",
              text: directive(),
              isPartial: false,
              timestamp: 0,
              toolCalls: [],
            }}
          />
        </MediaPreviewProvider>
      </MediaPreviewHost>,
    );
    await screen.findByLabelText("全屏查看");
    const frame = view.container.querySelector("iframe")!;
    expect(frame).toHaveAttribute("data-revealed", "false");
    expect(frame).toHaveAttribute("inert");
    expect(frame.style.height).toBe("180px");
    connect(frame);
    post(frame, { type: "initialLayout", height: 420 });
    await waitFor(() => expect(frame).toHaveAttribute("data-revealed", "true"));
    expect(frame.style.height).toBe("420px");
    expect(frame).not.toHaveAttribute("inert");

    // Fullscreen dialog must not overwrite the cached inline height.
    fireEvent.click(screen.getByLabelText("全屏查看"));
    const frames = within(document.body).getAllByTitle("test.html");
    const expanded = frames.at(-1) as HTMLIFrameElement;
    connect(expanded);
    post(expanded, { type: "initialLayout", height: 900 });
    expect(frame.style.height).toBe("420px");

    // Refresh keeps the last measured height instead of falling back to 180px.
    fireEvent.click(screen.getByLabelText("退出全屏"));
    fireEvent.click(screen.getByLabelText("刷新"));
    const skeleton = await waitFor(() => {
      const node = view.container.querySelector<HTMLElement>('[data-slot="visualize-skeleton"]');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(skeleton.style.height).toBe("420px");
  });

  it("buffers early height reports before initialLayout so skeleton height does not jump", async () => {
    const view = render(content());
    await screen.findByLabelText("全屏查看");
    const frame = view.container.querySelector("iframe")!;
    connect(frame);
    post(frame, { type: "height", height: 120 });
    expect(frame.style.height).toBe("180px");
    expect(frame).toHaveAttribute("data-revealed", "false");
    post(frame, { type: "initialLayout", height: 640 });
    await waitFor(() => expect(frame).toHaveAttribute("data-revealed", "true"));
    expect(frame.style.height).toBe("640px");
  });
});
