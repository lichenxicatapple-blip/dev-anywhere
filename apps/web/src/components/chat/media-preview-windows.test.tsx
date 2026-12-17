import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { MediaPreviewHost, MediaPreviewProvider, useMediaPreview } from "./media-preview";

const { request, clearImages, info } = vi.hoisted(() => ({
  request: vi.fn(),
  clearImages: vi.fn(),
  info: vi.fn(),
}));
vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: { requestRemoteFileUrl: request, clearImages },
}));
vi.mock("@/components/toast", () => ({ toast: { info, error: vi.fn() } }));

const scope = { proxyId: "dev", bindingId: "first" };
let api: ReturnType<typeof useMediaPreview>;
function Probe() {
  api = useMediaPreview();
  return <textarea aria-label="terminal" className="xterm-helper-textarea" />;
}
function Fixture({
  session = "s1",
  binding = scope.bindingId,
  active = true,
}: {
  session?: string;
  binding?: string | null;
  active?: boolean;
}) {
  return (
    <MediaPreviewHost scope={binding ? { ...scope, bindingId: binding } : null} routeKey={session}>
      <MediaPreviewProvider sessionId={session} active={active}>
        <Probe />
      </MediaPreviewProvider>
    </MediaPreviewHost>
  );
}
const dialogs = () => screen.queryAllByRole("dialog");
const overlay = () => document.querySelector('[data-slot="dialog-overlay"]');
const pin = (view: HTMLElement) => fireEvent.click(within(view).getByLabelText("固定预览窗口"));
const unpin = (view: HTMLElement) =>
  fireEvent.click(within(view).getByLabelText("取消固定预览窗口"));
const header = (view: HTMLElement) =>
  view.querySelector<HTMLElement>('[data-slot="media-preview-header"]')!;
const handle = (view: HTMLElement, edge: string) =>
  view.querySelector<HTMLElement>(`[data-preview-drag="${edge}"]`)!;
const open = async (path: string) => {
  await act(async () => api.openMediaPreview(path));
  return screen.getByTitle(path).closest<HTMLElement>('[role="dialog"]')!;
};
const box = (view: HTMLElement) => {
  const match = /translate3d\((-?\d+(?:\.\d+)?)px,\s*(-?\d+(?:\.\d+)?)px/i.exec(
    view.style.transform,
  );
  return [
    match ? Number(match[1]) : parseFloat(view.style.left),
    match ? Number(match[2]) : parseFloat(view.style.top),
    parseFloat(view.style.width),
    parseFloat(view.style.height),
  ];
};
function pointer(target: Element | Window, type: string, x: number, y: number) {
  const event = new MouseEvent(type, {
    button: 0,
    clientX: x,
    clientY: y,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "pointerId", { value: 27 });
  fireEvent(target, event);
}
function drag(from: HTMLElement, dx: number, dy: number) {
  pointer(from, "pointerdown", 100, 100);
  pointer(window, "pointermove", 100 + dx, 100 + dy);
  pointer(window, "pointerup", 100 + dx, 100 + dy);
}
function resize(width: number, height: number) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", height);
  fireEvent(window, new Event("resize"));
}
const ticket = (path: string, url = "/ticket", mtimeMs = 1, size = 50) => ({
  success: true,
  path,
  url,
  size,
  mtimeMs,
});
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resize(1440, 1000);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  request
    .mockReset()
    .mockImplementation(async (_session: string, path: string) =>
      ticket(path, `/ticket/${request.mock.calls.length}`),
    );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("media preview host", () => {
  it("keeps DOM order and playback across pinning, focus changes and route changes, replacing only the temporary", async () => {
    const { rerender } = render(<Fixture />);
    const first = await open("/a.mp4");
    const video = first.querySelector("video")!;
    video.currentTime = 36;
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-modal", "true");
    expect(overlay()).toBeInTheDocument();
    pin(first);
    expect(overlay()).toBeNull();
    expect(first).not.toHaveAttribute("aria-modal");
    expect(within(first).getByLabelText("取消固定预览窗口")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(document.body.style.pointerEvents).toBe("");
    expect(document.body.style.overflow).toBe("");
    const second = await open("/b.mp4");
    expect(overlay()).toBeNull();
    expect(box(second).slice(0, 2)).toEqual([172, 148]);
    pin(second);
    const parent = first.parentNode;
    const observer = new MutationObserver(() => {});
    observer.observe(parent!, { childList: true });
    fireEvent.pointerDown(first);
    expect(Number(first.style.zIndex)).toBeGreaterThan(Number(second.style.zIndex));
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
    expect(dialogs()[0]).toBe(first);
    expect(dialogs()[1]).toBe(second);
    unpin(first);
    pin(first);
    rerender(<Fixture session="s2" />);
    expect(first.parentNode).toBe(parent);
    expect(first.querySelector("video")).toBe(video);
    expect(video.currentTime).toBe(36);
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    const third = await open("/c.mp3");
    const fourth = await open("/d.mp3");
    expect(third).not.toBeInTheDocument();
    expect(dialogs()).toEqual([first, second, fourth]);
    rerender(<Fixture session="s3" />);
    expect(dialogs()).toEqual([first, second]);
    await open("/e.mp3");
    unpin(second);
    expect(dialogs()).toEqual([first, second]);
    expect(second).toHaveAttribute("data-pinned", "false");
    fireEvent.pointerDown(screen.getByLabelText("terminal"));
    expect(dialogs()).toEqual([first]);
    unpin(first);
    expect(first.querySelector("video")).toBe(video);
    fireEvent.click(overlay()!);
    expect(dialogs()).toHaveLength(0);
  });

  it("does not trap focus, Escape, selection or scrolling in the terminal behind a pinned window", async () => {
    render(<Fixture />);
    const terminal = screen.getByLabelText<HTMLTextAreaElement>("terminal");
    terminal.focus();
    const view = await open("/a.mp4");
    terminal.focus();
    expect(view).toHaveFocus();
    pin(view);
    terminal.focus();
    expect(terminal).toHaveFocus();
    fireEvent.change(terminal, { target: { value: "plan B" } });
    terminal.setSelectionRange(0, 4);
    const key = vi.fn();
    terminal.addEventListener("keydown", key);
    expect(fireEvent.keyDown(terminal, { key: "Escape" })).toBe(true);
    expect(key).toHaveBeenCalledOnce();
    expect(terminal.selectionEnd).toBe(4);
    expect(fireEvent.wheel(terminal, { deltaY: 200 })).toBe(true);
    expect(dialogs()).toEqual([view]);
    fireEvent.pointerDown(view);
    expect(view).toHaveFocus();
    expect(fireEvent.keyDown(view, { key: "Escape" })).toBe(false);
    expect(dialogs()).toHaveLength(0);
    await act(async () => {});
    expect(terminal).toHaveFocus();
  });

  it("coalesces pending opens, merges canonical aliases and rechecks both version fields without replaying on a hit", async () => {
    const { rerender } = render(<Fixture />);
    const path = "/work/intro.mp4";
    let resolve!: (result: ReturnType<typeof ticket>) => void;
    request.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    act(() => {
      api.openMediaPreview("intro.mp4");
      api.openMediaPreview("intro.mp4");
    });
    expect(request).toHaveBeenCalledOnce();
    await act(async () => resolve(ticket(path, "/v1")));
    const first = screen.getByRole("dialog");
    pin(first);
    const player = first.querySelector("video")!;
    player.currentTime = 18;
    rerender(<Fixture session="s2" />);
    const second = await open("/other.mp3");
    pin(second);
    request.mockResolvedValueOnce(ticket(path, "/v1-renewed"));
    await act(async () => api.openMediaPreview("./intro.mp4"));
    expect(request).toHaveBeenLastCalledWith(
      "s2",
      "./intro.mp4",
      "inline",
      undefined,
      expect.any(AbortSignal),
    );
    expect(dialogs()).toEqual([first, second]);
    expect(first).toHaveFocus();
    expect(first.querySelector("video")).toBe(player);
    expect(player.currentTime).toBe(18);
    expect(player).toHaveAttribute("src", "/v1");
    request.mockResolvedValueOnce(ticket(path, "/v2", 1.25));
    expect(await open(path)).toBe(first);
    expect(first.querySelector("video")).toHaveAttribute("src", "/v2");
    request.mockResolvedValueOnce(ticket(path, "/v3", 1.25, 56));
    expect(await open(path)).toBe(first);
    expect(first.querySelector("video")).toHaveAttribute("src", "/v3");
    expect(first).toHaveAttribute("data-pinned", "true");
  });

  it("retires pending tickets, cards, playback and the image loader on disconnect or binding replacement", async () => {
    const { rerender } = render(<Fixture />);
    const first = await open("/work/a.mp4");
    pin(first);
    const terminal = screen.getByLabelText("terminal");
    const video = first.querySelector("video")!;
    let late!: (result: ReturnType<typeof ticket>) => void;
    request.mockReturnValue(
      new Promise((done) => {
        late = done;
      }),
    );
    const card = api.requestMediaPreviewUrl("/thumb.png").catch((e) => e);
    act(() => api.openMediaPreview("/loading.jpg"));
    const signals = request.mock.calls.slice(1).map((call) => call[4] as AbortSignal);
    expect(signals).toHaveLength(2);
    rerender(<Fixture binding="new" />);
    expect(clearImages).toHaveBeenCalledWith(scope);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(video).not.toHaveAttribute("src");
    expect(screen.getByLabelText("terminal")).toBe(terminal);
    await act(async () => late(ticket("/loading.jpg")));
    expect(await card).toMatchObject({ name: "AbortError" });
    expect(dialogs()).toHaveLength(0);
    request.mockResolvedValue(ticket("/a.mp3"));
    pin(await open("/a.mp3"));
    rerender(<Fixture binding={null} />);
    expect(dialogs()).toHaveLength(0);
    act(() => api.openMediaPreview("/forbidden.mp4"));
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("ignores retained callbacks from inactive or replaced sessions", async () => {
    const { rerender } = render(<Fixture />);
    const old = api;
    rerender(<Fixture active={false} />);
    act(() => old.openMediaPreview("/hidden.mp4"));
    rerender(<Fixture session="s2" />);
    act(() => old.openMediaPreview("/stale.mp4"));
    const previousBinding = api;
    rerender(<Fixture session="s2" binding="changed" />);
    act(() => previousBinding.openMediaPreview("/old-proxy.mp4"));
    await expect(previousBinding.requestMediaPreviewUrl("/stale.png")).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(request).not.toHaveBeenCalled();
    expect(dialogs()).toHaveLength(0);
    await open("/current.mp4");
    expect(request).toHaveBeenCalledOnce();
  });

  it("prevents a late canonical recheck from undoing a newer alias resolution", async () => {
    render(<Fixture />);
    const path = "/work/film.mp4";
    const view = await open(path);
    pin(view);
    let late!: (result: ReturnType<typeof ticket>) => void;
    request.mockReturnValueOnce(
      new Promise((done) => {
        late = done;
      }),
    );
    act(() => api.openMediaPreview(path));
    const stale = request.mock.calls.at(-1)![4] as AbortSignal;
    request.mockResolvedValueOnce(ticket(path, "/new", 3));
    await act(async () => api.openMediaPreview("./film.mp4"));
    expect(stale.aborted).toBe(true);
    await act(async () => late(ticket(path, "/old", 2)));
    expect(dialogs()).toEqual([view]);
    expect(view.querySelector("video")).toHaveAttribute("src", "/new");
  });

  it("allows six pins, refuses a seventh pin, and still lets the unpinned seventh move freely", async () => {
    render(<Fixture />);
    for (let i = 0; i < 6; i++) pin(await open(`/${i}.mp4`));
    const seventh = await open("/7.mp4");
    pin(seventh);
    expect(info).toHaveBeenCalledWith("最多同时固定 6 个预览窗口");
    expect(seventh).toHaveAttribute("data-pinned", "false");
    const before = box(seventh);
    pointer(header(seventh), "pointerdown", 40, 50);
    pointer(window, "pointermove", 55, 65);
    pointer(window, "pointermove", 69, 87);
    pointer(window, "pointerup", 69, 87);
    expect(seventh).toHaveAttribute("data-pinned", "false");
    expect(box(seventh)).toEqual([before[0] + 29, before[1] + 37, before[2], before[3]]);
    expect(info).toHaveBeenCalledTimes(1);
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    fireEvent.keyDown(seventh, { key: "Escape" });
    expect(dialogs()).toHaveLength(6);
  });
});

describe("floating media geometry", () => {
  it("reuses a vacant cascade position without covering an existing player", async () => {
    render(<Fixture />);
    const a = await open("/a.mp4");
    pin(a);
    const b = await open("/b.mp4");
    pin(b);
    const c = await open("/c.mp4");
    pin(c);
    const position = box(b);
    fireEvent.click(within(b).getByLabelText("关闭视频预览"));
    const d = await open("/d.mp4");
    expect(box(d)).toEqual(position);
    expect(box(d)).not.toEqual(box(c));
    expect(box(d)).not.toEqual(box(a));
  });

  it("keeps the title and close control inside the visible viewport on pan or zoom", async () => {
    const visual = Object.assign(new EventTarget(), {
      width: 1000,
      height: 700,
      offsetLeft: 25,
      offsetTop: 80,
    });
    vi.stubGlobal("visualViewport", visual);
    render(<Fixture />);
    const view = await open("/demo.mp4");
    pin(view);
    expect(box(view)).toEqual([33, 88, 984, 684]);
    Object.assign(visual, { width: 540, height: 366, offsetLeft: 480, offsetTop: 152 });
    visual.dispatchEvent(new Event("resize"));
    expect(box(view)).toEqual([488, 160, 524, 350]);
    visual.offsetLeft = 240;
    visual.dispatchEvent(new Event("scroll"));
    expect(box(view)).toEqual([248, 160, 524, 350]);
  });

  it("moves only beyond four pixels without auto-pinning and keeps pointer capture, the player and a reachable title bar", async () => {
    render(<Fixture />);
    const view = await open("/demo.mp4");
    const bar = header(view);
    const media = view.querySelector("video");
    const capture = vi.fn();
    bar.setPointerCapture = capture;
    drag(bar, 4, 0);
    expect(view).toHaveAttribute("data-pinned", "false");
    expect(box(view)).toEqual([144, 120, 1152, 760]);
    pointer(bar, "pointerdown", 100, 100);
    pointer(window, "pointermove", 105, 98);
    expect(view).toHaveAttribute("data-pinned", "false");
    expect(header(view)).toBe(bar);
    expect(capture).toHaveBeenCalledWith(27);
    expect(box(view)).toEqual([149, 118, 1152, 760]);
    pointer(window, "pointermove", 170, 175);
    pointer(window, "pointercancel", 170, 175);
    pointer(window, "pointermove", 400, 400);
    expect(box(view)).toEqual([214, 195, 1152, 760]);
    drag(bar, -2000, -4000);
    expect(box(view).slice(0, 2)).toEqual([8, 8]);
    drag(bar, 2000, 4000);
    expect(box(view).slice(0, 2)).toEqual([280, 232]);
    resize(690, 440);
    expect(box(view)).toEqual([8, 8, 674, 424]);
    expect(view.querySelector("video")).toBe(media);
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
  });

  it.each(["n", "e", "s", "w", "nw", "ne", "se", "sw"])(
    "resizes from %s with the opposite edge fixed",
    async (edge) => {
      render(<Fixture />);
      const view = await open("/demo.mp4");
      const video = view.querySelector("video");
      expect(view.querySelectorAll('[data-slot="media-preview-resize"]')).toHaveLength(8);
      drag(handle(view, edge), 52, 32);
      expect(view).toHaveAttribute("data-pinned", "false");
      expect(box(view)).toEqual([
        edge.includes("w") ? 196 : 144,
        edge.includes("n") ? 152 : 120,
        edge.includes("e") ? 1204 : edge.includes("w") ? 1100 : 1152,
        edge.includes("s") ? 792 : edge.includes("n") ? 728 : 760,
      ]);
      expect(view.querySelector("video")).toBe(video);
      expect(video).toHaveAttribute("src", "/ticket/1");
      expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    },
  );

  it("clamps stale or corrupt saved sizes, remembers manual sizes independently and restricts audio to width", async () => {
    const key = STORAGE_KEYS.mediaPreviewSize;
    localStorage.setItem(key + ".video", "{");
    localStorage.setItem(key + ".audio", JSON.stringify({ width: 8000, height: 200 }));
    render(<Fixture />);
    const first = await open("/one.mp4");
    drag(handle(first, "se"), -500, -250);
    expect(box(first)).toEqual([144, 120, 652, 510]);
    fireEvent.click(screen.getByLabelText("关闭视频预览"));
    const audio = await open("/two.mp3");
    const song = audio.querySelector("audio")!;
    song.currentTime = 2.4;
    expect(audio.querySelectorAll('[data-slot="media-preview-resize"]')).toHaveLength(2);
    expect(audio.style.width).toBe("1424px");
    drag(handle(audio, "e"), -2000, 150);
    expect(audio.style.width).toBe("304px");
    expect(audio.style.height).toBe("");
    expect(audio.querySelector("audio")).toBe(song);
    expect(song.currentTime).toBe(2.4);
    fireEvent.click(screen.getByLabelText("关闭音频预览"));
    expect((await open("/next.mp3")).style.width).toBe("304px");
    expect(box(await open("/next.mp4")).slice(2)).toEqual([652, 510]);
    const image = await open("/sample.png");
    drag(handle(image, "se"), -2000, -1000);
    expect(box(image).slice(2)).toEqual([384, 268]);
    fireEvent.click(screen.getByLabelText("关闭图片预览"));
    expect(box(await open("/next.png")).slice(2)).toEqual([384, 268]);
  });

  it("preserves the top player when compacting, releases the others and hides desktop controls below 640px", async () => {
    render(<Fixture />);
    const first = await open("/movie.mp4");
    const video = first.querySelector("video")!;
    pin(first);
    const second = await open("/music.mp3");
    pin(second);
    const audio = second.querySelector("audio")!;
    fireEvent.pointerDown(first);
    resize(640, 720);
    expect(dialogs()).toHaveLength(2);
    resize(639, 720);
    expect(dialogs()).toEqual([first]);
    expect(first.querySelector("video")).toBe(video);
    expect(audio).not.toHaveAttribute("src");
    expect(first).toHaveAttribute("aria-modal", "true");
    expect(first.style.left).toBe("");
    expect(first.style.transform).toBe("");
    expect(first.style.width).toBe("");
    expect(first).toHaveClass("inset-0", "h-dvh");
    expect(first.querySelector("[data-preview-drag]")).toBeNull();
    expect(first.querySelector('[data-slot="media-preview-pin"]')).toBeNull();
    const single = await open("/other.mp3");
    expect(dialogs()).toEqual([single]);
    expect(single.querySelector("[data-preview-drag]")).toBeNull();
  });
});
