import { describe, expect, it } from "vitest";
import {
  RELAY_JSON_MESSAGE_MAX_BYTES,
  SOURCE_CONTROL_MAX_DIFF_LINES,
  SOURCE_CONTROL_MAX_PATCH_BYTES,
  SourceControlFileDiffSchema,
} from "@dev-anywhere/shared";
import { parseDiff, untrackedText } from "#src/serve/source-control/diff-parser.js";

function text(patch: string) {
  const result = SourceControlFileDiffSchema.parse(parseDiff(patch));
  if (result.contentKind !== "text") throw new Error("Expected text diff");
  return result;
}

describe("unified Git patches", () => {
  it("tracks both line counters across separate hunks, empty lines, header-like text and EOF markers", () => {
    const diff = text(
      "diff --git a/f b/f\nindex 1234567..abcdef1 100644\n--- a/f\n+++ b/f\n" +
        "@@ -1,3 +1,4 @@ top\n same\n--- old\n+++ new\n+\n \n" +
        "@@ -101 +102 @@ end\n-tail\n\\ No newline at end of file\n" +
        "+尾\n\\ No newline at end of file\n",
    );
    expect(diff).toMatchObject({
      oldMode: "100644",
      newMode: "100644",
      additions: 3,
      deletions: 2,
      truncated: false,
    });
    expect(diff.hunks).toEqual([
      {
        header: "@@ -1,3 +1,4 @@ top",
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 4,
        lines: [
          { type: "context", oldLine: 1, newLine: 1, text: "same" },
          { type: "delete", oldLine: 2, text: "-- old" },
          { type: "add", newLine: 2, text: "++ new" },
          { type: "add", newLine: 3, text: "" },
          { type: "context", oldLine: 3, newLine: 4, text: "" },
        ],
      },
      {
        header: "@@ -101 +102 @@ end",
        oldStart: 101,
        oldLines: 1,
        newStart: 102,
        newLines: 1,
        lines: [
          { type: "delete", oldLine: 101, text: "tail", noNewlineAtEof: true },
          { type: "add", newLine: 102, text: "尾", noNewlineAtEof: true },
        ],
      },
    ]);
  });

  it("recognizes new and deleted files, renames, copies and mode-only changes", () => {
    expect(text("new file mode 100755\n@@ -0,0 +1 @@\n+x\n")).toMatchObject({
      newMode: "100755",
      additions: 1,
      deletions: 0,
      hunks: [{ oldLines: 0, newLines: 1, lines: [{ type: "add", newLine: 1 }] }],
    });
    expect(text("deleted file mode 100644\n@@ -1 +0,0 @@\n-x\n")).toMatchObject({
      oldMode: "100644",
      additions: 0,
      deletions: 1,
      hunks: [{ oldLines: 1, newLines: 0, lines: [{ type: "delete", oldLine: 1 }] }],
    });
    for (const op of ["rename", "copy"]) {
      expect(text("similarity index 100%\n" + op + " from a\n" + op + " to b\n")).toMatchObject({
        hunks: [],
        additions: 0,
        deletions: 0,
      });
    }
    expect(text("old mode 100644\nnew mode 100755\n")).toMatchObject({
      oldMode: "100644",
      newMode: "100755",
      hunks: [],
    });
  });

  it("counts context toward the global line cap and keeps a marker at the exact limit", () => {
    const patch =
      "@@ -1,2999 +1,3000 @@\n" +
      " a\n".repeat(SOURCE_CONTROL_MAX_DIFF_LINES - 1) +
      "+x\n\\ No newline at end of file\n";
    const exact = text(patch);
    expect(exact.truncated).toBe(false);
    expect(exact.hunks[0].lines.at(-1)?.noNewlineAtEof).toBe(true);
    const cut = text(patch + "@@ -5000 +5000 @@\n-b\n+c\n");
    expect(cut.truncated).toBe(true);
    expect(cut.hunks).toHaveLength(1);
    expect(cut.hunks[0].lines).toHaveLength(SOURCE_CONTROL_MAX_DIFF_LINES);
    expect(cut.additions).toBe(1);
  });

  it("enforces the byte cap on UTF-8, handles very long headers, and fits even escaped lines on the wire", () => {
    const head = "@@ -0,0 +1,2 @@ " + "文".repeat(520) + "\n+你好\n+";
    const cut = text(head + "🙂".repeat(SOURCE_CONTROL_MAX_PATCH_BYTES / 4) + "\n");
    expect(cut.truncated).toBe(true);
    expect(cut.hunks[0].header).toHaveLength(512);
    expect(cut.hunks[0].lines).toEqual([{ type: "add", newLine: 1, text: "你好" }]);
    const prefix = "@@ -0,0 +1 @@\n+";
    const exact =
      prefix + "\u0001".repeat(SOURCE_CONTROL_MAX_PATCH_BYTES - prefix.length - 1) + "\n";
    const escaped = text(exact);
    expect(escaped.truncated).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(escaped))).toBeLessThan(RELAY_JSON_MESSAGE_MAX_BYTES);
    expect(text(exact + "+").truncated).toBe(true);
  });

  it("constructs bounded all-add hunks without a phantom line after the final newline", () => {
    expect(untrackedText(Buffer.from("a\r\n\n尾"), "100644")).toMatchObject({
      additions: 3,
      deletions: 0,
      hunks: [
        {
          oldStart: 0,
          newStart: 1,
          lines: [
            { type: "add", newLine: 1, text: "a" },
            { type: "add", newLine: 2, text: "" },
            { type: "add", newLine: 3, text: "尾", noNewlineAtEof: true },
          ],
        },
      ],
    });
    expect(untrackedText(Buffer.alloc(0), "100644")).toMatchObject({ additions: 0, hunks: [] });
    expect(untrackedText(Buffer.from("x\n"), "100644")).toMatchObject({ additions: 1 });
    expect(
      untrackedText(Buffer.from("x\n".repeat(SOURCE_CONTROL_MAX_DIFF_LINES + 1)), "100644"),
    ).toMatchObject({ truncated: true, additions: SOURCE_CONTROL_MAX_DIFF_LINES });
    expect(
      untrackedText(Buffer.alloc(SOURCE_CONTROL_MAX_PATCH_BYTES + 1, 65), "100644"),
    ).toMatchObject({ truncated: true });
  });

  it("distinguishes gitlinks, binary patches and ordinary text resembling a gitlink", () => {
    expect(
      parseDiff("index aaaaaaa..bbbbbbb 100644\nBinary files a/f and b/f differ\n", {
        oldBytes: 4,
        newBytes: 8,
      }),
    ).toMatchObject({
      contentKind: "binary",
      oldMode: "100644",
      newMode: "100644",
      oldBytes: 4,
      newBytes: 8,
    });
    expect(parseDiff("new file mode 100644\nGIT binary patch\nliteral 16\n").contentKind).toBe(
      "binary",
    );
    const link = "@@ -1 +1 @@\n-Subproject commit aaaaaaa\n+Subproject commit bbbbbbb-dirty\n";
    expect(parseDiff("index aaaaaaa..bbbbbbb 160000\n" + link)).toEqual({
      contentKind: "submodule",
      oldOid: "aaaaaaa",
      newOid: "bbbbbbb",
      dirty: true,
    });
    expect(text(link).additions).toBe(1);
  });
});
