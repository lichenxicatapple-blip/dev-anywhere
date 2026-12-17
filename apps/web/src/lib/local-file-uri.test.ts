import { describe, expect, it, vi } from "vitest";
import type { ILink, Terminal } from "@xterm/xterm";
import { decodeLocalFileUri } from "./local-file-uri";
import { findInlinePathLinks } from "./inline-path-links";
import { registerMediaPreviewLinkProvider } from "./xterm-media-preview-links";
import { registerFileDownloadLinkProvider } from "./xterm-file-download-links";

describe("local file URIs", () => {
  it.each([
    "file:/tmp/img.png",
    "file:img.png",
    "file://localhost:8888/img.png",
    "file://user@localhost/img.png",
    "file:///tmp/%00/../img.png",
    "file:///tmp/bad%0B.txt",
    "file:///tmp/x.png#L4#L6",
    "file://host/img.png",
    "file://remote/@img.png",
    "file:////share/a.txt",
    "file://C:/foo.txt",
    "file:///%2Fhost/a.png",
    "file:///%5chost/a.png",
    "file:///bad%zz.png",
    "file:///tmp/bad%00.png",
    "file:///tmp/a%0d%0ab.png",
    "file:///tmp/a%7f.txt",
    "file:///tmp/a.png?x=next.png",
    "file:///tmp/a.png?",
    "file:///a.txt#other",
    "https://server/?next=file:///tmp/shot.png",
    "sftp://server/data/shot.png",
    "ftp://cat@server/home/shot.png",
  ])("does not recover a local path from %s", (text) => {
    expect(decodeLocalFileUri(text)).toBeNull();
    expect(findInlinePathLinks(text)).toEqual([]);
  });

  it("does not reinterpret encoded delimiters or decode twice", () => {
    expect(decodeLocalFileUri("FILE://localhost/tmp/%2520%23%3F.mp3#L20")).toBe("/tmp/%20#?.mp3");
    expect(decodeLocalFileUri("file:///bad\npath.png")).toBeNull();
  });

  it.each([
    [
      registerMediaPreviewLinkProvider,
      "file:///Users/cat/.codex/generated_images/exec-%E7%8C%AB%201.png#L10-L20",
      "/Users/cat/.codex/generated_images/exec-猫 1.png",
    ],
    [
      registerFileDownloadLinkProvider,
      "file://localhost/C:/Users/cat/a%20b.md:10:4",
      "C:/Users/cat/a b.md",
    ],
  ] as const)(
    "keeps raw columns and activates a decoded path across soft wraps",
    (register, uri, path) => {
      const first = "截图：" + uri.slice(0, 16);
      const lines = [first, uri.slice(16) + "。"];
      const term = {
        buffer: {
          active: {
            getLine: (i: number) =>
              lines[i] && { isWrapped: i === 1, translateToString: () => lines[i] },
          },
        },
        registerLinkProvider: () => ({ dispose: vi.fn() }),
      } as unknown as Terminal;
      const action = vi.fn();
      const { provider } = register(term, action);
      const links: ILink[] = [];
      for (const y of [1, 2]) provider.provideLinks(y, (items) => links.push(...(items ?? [])));
      expect(links.map((l) => l.range)).toEqual([
        { start: { x: 7, y: 1 }, end: { x: 22, y: 1 } },
        { start: { x: 1, y: 2 }, end: { x: uri.length - 16, y: 2 } },
      ]);
      links[1].activate(new MouseEvent("click", { ctrlKey: true }), links[1].text);
      expect(action).toHaveBeenCalledWith(path);
    },
  );
});
