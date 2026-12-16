import { describe, expect, it } from "vitest";
import { findInlinePathLinks } from "./inline-path-links";

describe("inline path link detection", () => {
  it.each([
    [
      "Read",
      "~/.gemini/antigravity-cli/brain/dbe011c9-d069-49cf-85f3-5467442ea58d/scratch/kf_vlm_audit/batch_3.jpg",
      "image",
    ],
    ["查看", "~/shots/batch_(3).jpg", "image"],
    ["试听", "/tmp/dev-anywhere/up-p9/声音_记录.mp3", "audio"],
    ["Open", "docs/(draft)/report(2).txt", "file"],
    ["", "(first).png", "image"],
    ["", "~/draft(report.txt", "file"],
  ])("links only the path in %s(%s)", (label, path, kind) => {
    const prefix = label ? label + "(" : "";
    const text = prefix + path + (label ? ")" : "");
    expect(findInlinePathLinks(text)).toEqual([
      { kind, path, start: prefix.length, end: prefix.length + path.length },
    ]);
  });

  it("keeps remote URLs out of local file actions when parentheses are present", () => {
    expect(findInlinePathLinks("Open(https://example.com/a.jpg)")).toEqual([]);
    expect(findInlinePathLinks("https://example.com/album(first.jpg)")).toEqual([]);
  });

  it("classifies a video as a single preview action alongside images and files", () => {
    const text = "demo.mp4 ./shot.png README.md";
    expect(findInlinePathLinks(text)).toEqual([
      { kind: "video", path: "demo.mp4", start: 0, end: 8 },
      { kind: "image", path: "./shot.png", start: 9, end: 19 },
      { kind: "file", path: "README.md", start: 20, end: 29 },
    ]);
  });

  it("classifies file and image paths in source order", () => {
    expect(findInlinePathLinks("see README.md and .dev-anywhere/clipboard/s1/shot.png")).toEqual([
      { kind: "file", path: "README.md", start: 4, end: 13 },
      { kind: "image", path: ".dev-anywhere/clipboard/s1/shot.png", start: 18, end: 53 },
    ]);
  });

  it("normalizes leading @ and trims trailing punctuation", () => {
    expect(findInlinePathLinks("open @/tmp/report.json, then @./screens/a.png.")).toEqual([
      { kind: "file", path: "/tmp/report.json", start: 5, end: 22 },
      { kind: "image", path: "./screens/a.png", start: 29, end: 45 },
    ]);
  });

  it("keeps Unicode image and file paths without whitespace as complete inline actions", () => {
    const image = "/Users/cat/项目素材/最终截图.png";
    const file = "docs/项目文档/发布说明.md";
    const text = `see ${image} and ${file}`;
    expect(findInlinePathLinks(text)).toEqual([
      { kind: "image", path: image, start: 4, end: 4 + image.length },
      {
        kind: "file",
        path: file,
        start: text.indexOf(file),
        end: text.indexOf(file) + file.length,
      },
    ]);
  });

  it("keeps consecutive lines as separate link candidates", () => {
    const first = "/tmp/first.log";
    const second = "/tmp/second.png";
    const text = `${first}\n${second}`;
    expect(findInlinePathLinks(text)).toEqual([
      { kind: "file", path: first, start: 0, end: first.length },
      {
        kind: "image",
        path: second,
        start: first.length + 1,
        end: text.length,
      },
    ]);
  });

  it("rejects URLs, version-shaped tokens, and display-truncated paths", () => {
    expect(
      findInlinePathLinks("https://example.com/file.txt Node 22.4.0 apps/web/.../x.test.ts"),
    ).toEqual([]);
  });

  it("rejects bare domains while keeping bare filenames", () => {
    expect(findInlinePathLinks("check status.claude.com and dev-anywhere.vita-tools.top")).toEqual(
      [],
    );
    expect(findInlinePathLinks("check README.md and package.json")).toEqual([
      { kind: "file", path: "README.md", start: 6, end: 15 },
      { kind: "file", path: "package.json", start: 20, end: 32 },
    ]);
  });

  it("does not turn dotted code identifiers into download actions", () => {
    expect(findInlinePathLinks("schema + json.loads")).toEqual([]);
    expect(findInlinePathLinks("call os.path.join, then inspect pathlib.Path")).toEqual([]);
  });

  it("does not split scp-like git remotes into file links", () => {
    expect(
      findInlinePathLinks("git@github.com:lichenxicatapple-blip/llm-proxy-client.git"),
    ).toEqual([]);
    expect(findInlinePathLinks("remote github.com:org/repo.git")).toEqual([]);
  });
});
