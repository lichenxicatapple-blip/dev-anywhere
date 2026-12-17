import { describe, expect, it } from "vitest";
import { resolvePtySelectionPathAction } from "./pty-selection-path-action";

describe("resolvePtySelectionPathAction", () => {
  it("keeps complete Windows paths available for selected downloads and previews", () => {
    expect(resolvePtySelectionPathAction(String.raw`C:\项目 文档\发布 说明.md`)).toEqual({
      kind: "file-download",
      path: String.raw`C:\项目 文档\发布 说明.md`,
    });
    expect(resolvePtySelectionPathAction(String.raw`.\1.png`)).toEqual({
      kind: "media-preview",
      path: String.raw`.\1.png`,
    });
    expect(resolvePtySelectionPathAction(String.raw`C:\项目\...\说明.md`)).toBeNull();
  });

  it.each([
    ["file:///C:/Users/cat/report.md:10:4", "file-download", "C:/Users/cat/report.md"],
    ["file://localhost/tmp/%E7%8C%AB%201.png#L10-L20", "media-preview", "/tmp/猫 1.png"],
  ])("maps selected local URI %s to its target", (text, kind, path) => {
    expect(resolvePtySelectionPathAction(text)).toEqual({ kind, path });
  });

  it("resolves a selected image path as preview action", () => {
    expect(resolvePtySelectionPathAction("b.jpg")).toEqual({
      kind: "media-preview",
      path: "b.jpg",
    });
  });

  it.each([
    "./demo.mp4",
    "/tmp/录音_1.opus",
    "~/voice wechat.m4a",
    "~/Movies/demo.mov",
    String.raw`C:\录屏 文件\demo.webm`,
  ])("previews the selected media %s instead of downloading it", (path) => {
    expect(resolvePtySelectionPathAction(path)).toEqual({ kind: "media-preview", path });
  });

  it("resolves a selected downloadable file path", () => {
    expect(resolvePtySelectionPathAction("@./build/out.tar.gz")).toEqual({
      kind: "file-download",
      path: "./build/out.tar.gz",
    });
  });

  it("resolves selected paths containing spaces and Unicode", () => {
    expect(resolvePtySelectionPathAction("/Users/cat/项目 素材/最终 截图.png")).toEqual({
      kind: "media-preview",
      path: "/Users/cat/项目 素材/最终 截图.png",
    });
    expect(resolvePtySelectionPathAction("docs/项目 文档/发布 说明.md")).toEqual({
      kind: "file-download",
      path: "docs/项目 文档/发布 说明.md",
    });
  });

  it("ignores selections that merely contain a path among other text", () => {
    expect(resolvePtySelectionPathAction("artifact ./build/out.tar.gz ready")).toBeNull();
  });

  it("does not treat selected bare domains or version numbers as files", () => {
    expect(resolvePtySelectionPathAction("example.com")).toBeNull();
    expect(resolvePtySelectionPathAction("5.0")).toBeNull();
  });

  it.each([
    "x.com/report.md",
    "x.com?download=report.md",
    "x.com/report.md?user=cat&download=report.txt",
    "x.com/image.png#preview.png",
    "[x.com/image.png]",
    "(x.com/report.md)",
    "https://x.com/report.md?user=cat",
    "ftp://cat@example.com/pub/report.md",
    "sftp://cat@server/report.md",
    "file:/tmp/image.png",
    "file:///tmp/x.png file:///tmp/y.png",
    "file://remote/C:/Users/cat/report.md",
    "file:////remote/cat/report.md",
    "file:///tmp/bad%0A.png",
    "file:///tmp/bad.png?next=/tmp/good.png",
    "file:///tmp/bad.png#invalid",
  ])("does not offer a local file action for the selected URL %s", (url) => {
    expect(resolvePtySelectionPathAction(url)).toBeNull();
  });

  it.each(["@x.com/report.md", "./x.com/report.md", "/tmp/x.com/report.md"])(
    "keeps explicitly local paths available: %s",
    (path) => {
      expect(resolvePtySelectionPathAction(path)).toEqual({
        kind: "file-download",
        path: path.replace(/^@/, ""),
      });
    },
  );
});
