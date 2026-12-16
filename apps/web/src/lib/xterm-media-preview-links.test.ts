import { describe, expect, it, vi } from "vitest";
import {
  findMediaPreviewPathMatches,
  registerMediaPreviewLinkProvider,
} from "./xterm-media-preview-links";

describe("xterm media preview links", () => {
  it("keeps the full audio filename clickable after a PTY mention", () => {
    const path = "/tmp/dev-anywhere/up-123/录音_1.flac";
    expect(findMediaPreviewPathMatches(`@${path} `)).toEqual([
      { path, startColumn: 1, endColumn: path.length + 3 },
    ]);
  });

  it("finds image path ranges with 1-based terminal columns", () => {
    expect(findMediaPreviewPathMatches("open @.dev-anywhere/clipboard/s1/shot.png now")).toEqual([
      {
        path: ".dev-anywhere/clipboard/s1/shot.png",
        startColumn: 6,
        endColumn: 41,
      },
    ]);
  });

  it("uses terminal display columns when wide CJK characters precede the path", () => {
    expect(
      findMediaPreviewPathMatches("可测路径，应该能直接点击： .dev-anywhere/preview-demo.png。"),
    ).toEqual([
      {
        path: ".dev-anywhere/preview-demo.png",
        startColumn: 28,
        endColumn: 57,
      },
    ]);
  });

  it("keeps a leading @ inside the terminal link range after CJK text", () => {
    expect(findMediaPreviewPathMatches("截图：@.dev-anywhere/clipboard/s1/shot.png")).toEqual([
      {
        path: ".dev-anywhere/clipboard/s1/shot.png",
        startColumn: 7,
        endColumn: 42,
      },
    ]);
  });

  it("keeps a leading home shortcut inside the terminal link range", () => {
    expect(findMediaPreviewPathMatches("open ~/MyApps/project/comparison.jpg")).toEqual([
      {
        path: "~/MyApps/project/comparison.jpg",
        startColumn: 6,
        endColumn: 36,
      },
    ]);
  });

  it.each(["png", "bmp", "mp4", "webm"])("provides each wrapped %s path segment", (extension) => {
    const providerRef: {
      current?: { provideLinks: (line: number, cb: (links: unknown) => void) => void };
    } = {};
    const first = "/Users/catli/MyApps/dev-anywhere/docs/assets/readme-mobile-create.";
    const lines = [
      { isWrapped: false, text: first },
      { isWrapped: true, text: extension },
    ];
    const term = {
      buffer: {
        active: {
          getLine: (index: number) => {
            const line = lines[index];
            if (!line) return undefined;
            return {
              isWrapped: line.isWrapped,
              translateToString: () => line.text,
            };
          },
        },
      },
      registerLinkProvider: vi.fn((provider) => {
        providerRef.current = provider;
        return { dispose: vi.fn() };
      }),
    };
    registerMediaPreviewLinkProvider(term as never, vi.fn());

    providerRef.current?.provideLinks(1, (links) => {
      const arr = links as
        | Array<{
            text: string;
            range: { start: { x: number; y: number }; end: { x: number; y: number } };
          }>
        | undefined;
      expect(arr).toHaveLength(1);
      expect(arr?.[0]?.text).toBe(`${first}${extension}`);
      expect(arr?.[0]?.range).toEqual({
        start: { x: 1, y: 1 },
        end: { x: 66, y: 1 },
      });
    });

    providerRef.current?.provideLinks(2, (links) => {
      const arr = links as
        | Array<{
            text: string;
            range: { start: { x: number; y: number }; end: { x: number; y: number } };
          }>
        | undefined;
      expect(arr).toHaveLength(1);
      expect(arr?.[0]?.text).toBe(`${first}${extension}`);
      expect(arr?.[0]?.range).toEqual({
        start: { x: 1, y: 2 },
        end: { x: extension.length, y: 2 },
      });
    });
  });

  function provideAndActivate(
    onPreview: (path: string) => void,
    event: { metaKey?: boolean; ctrlKey?: boolean; pointerType?: string } & Partial<
      Pick<MouseEvent, "type">
    > = {},
    path = "/tmp/shot.png",
  ): { text?: string } {
    const providerRef: {
      current?: { provideLinks: (line: number, cb: (links: unknown) => void) => void };
    } = {};
    const term = {
      buffer: {
        active: {
          getLine: () => ({
            translateToString: () => `artifact ${path}`,
          }),
        },
      },
      registerLinkProvider: vi.fn((provider) => {
        providerRef.current = provider;
        return { dispose: vi.fn() };
      }),
    };
    registerMediaPreviewLinkProvider(term as never, onPreview);

    const captured: { text?: string } = {};
    providerRef.current?.provideLinks(1, (links) => {
      const [link] = links as Array<{
        text: string;
        activate: (event: MouseEvent, text: string) => void;
      }>;
      captured.text = link.text;
      link.activate(event as MouseEvent, link.text);
    });
    return captured;
  }

  it("underlines and opens just the image path inside a tool call", () => {
    const path = "~/shots/batch_(3).jpg";
    const line = `Read(${path})`;
    expect(findMediaPreviewPathMatches(line)).toEqual([
      { path, startColumn: 6, endColumn: 5 + path.length },
    ]);
    const onPreview = vi.fn();
    provideAndActivate(onPreview, { metaKey: true }, line);
    expect(onPreview).toHaveBeenCalledWith(path);
  });

  // 单击太容易误触, cmd/ctrl+click 才触发预览。
  it("only triggers image preview when the user holds cmd or ctrl on click", () => {
    const onPreview = vi.fn();
    const captured = provideAndActivate(onPreview, { metaKey: true });
    expect(captured.text).toBe("/tmp/shot.png");
    expect(onPreview).toHaveBeenCalledWith("/tmp/shot.png");
  });

  it("also triggers on ctrl+click for non-mac users", () => {
    const onPreview = vi.fn();
    provideAndActivate(onPreview, { ctrlKey: true });
    expect(onPreview).toHaveBeenCalledWith("/tmp/shot.png");
  });

  it("ignores plain clicks without a modifier (anti-misclick)", () => {
    const onPreview = vi.fn();
    provideAndActivate(onPreview, {});
    expect(onPreview).not.toHaveBeenCalled();
  });

  it("opens a video with the same desktop and touch gates as images", () => {
    const onPreview = vi.fn();
    const path = "/tmp/demo.mp4";
    provideAndActivate(onPreview, {}, path);
    expect(onPreview).not.toHaveBeenCalled();
    provideAndActivate(onPreview, { ctrlKey: true }, path);
    expect(onPreview).toHaveBeenLastCalledWith(path);
    provideAndActivate(onPreview, { pointerType: "touch" }, path);
    expect(onPreview).toHaveBeenCalledTimes(2);
  });

  // 触屏设备 (pointer: coarse) 没修饰键, plain tap 即触发. 平板接外置键盘走修饰键
  // 路径也照样 work (两条路径并存).
  describe("touch surface (mobile / tablet without keyboard)", () => {
    function withTouchSurface<T>(fn: () => T): T {
      const spy = vi.spyOn(window, "matchMedia").mockImplementation(
        (query: string) =>
          ({
            matches: query.includes("pointer: coarse") || query.includes("hover: none"),
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          }) as unknown as MediaQueryList,
      );
      try {
        return fn();
      } finally {
        spy.mockRestore();
      }
    }

    it("triggers preview on plain tap (no modifier needed)", () => {
      withTouchSurface(() => {
        const onPreview = vi.fn();
        provideAndActivate(onPreview, {});
        expect(onPreview).toHaveBeenCalledWith("/tmp/shot.png");
      });
    });

    it("triggers preview on touch pointer events even without media-query support", () => {
      const onPreview = vi.fn();
      provideAndActivate(onPreview, { pointerType: "touch" });
      expect(onPreview).toHaveBeenCalledWith("/tmp/shot.png");
    });

    it("still triggers on cmd+click when tablet has keyboard attached", () => {
      withTouchSurface(() => {
        const onPreview = vi.fn();
        provideAndActivate(onPreview, { metaKey: true });
        expect(onPreview).toHaveBeenCalledWith("/tmp/shot.png");
      });
    });
  });
});
