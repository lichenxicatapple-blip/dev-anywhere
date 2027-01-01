import { describe, expect, it } from "vitest";
import {
  buildDiffRows,
  expandGap,
  formatLineReference,
  fileStatus,
  type TextDiff,
} from "./source-control-diff";

const diff: TextDiff = {
  contentKind: "text",
  additions: 2,
  deletions: 1,
  oldText: "1\r\n2\r\n3\r\nold\r\n5\r\n6\r\n7\r\n8\r\n9\r\n10\r\n",
  newText: "1\n2\n3\nnew\nsecond\n5\n6\n7\n8\n9\n10",
  hunks: [
    {
      header: "@@ -3,2 +3,3 @@",
      oldStart: 3,
      oldLines: 2,
      newStart: 3,
      newLines: 3,
      lines: [
        { type: "context", text: "3" },
        { type: "delete", text: "old" },
        { type: "add", text: "new" },
        { type: "add", text: "second" },
      ],
    },
    {
      header: "@@ -8 +9 @@",
      oldStart: 8,
      oldLines: 1,
      newStart: 9,
      newLines: 1,
      lines: [{ type: "context", text: "8", oldLine: 8, newLine: 9 }],
    },
  ],
};

describe("source control diff", () => {
  it("numbers unified patch rows, headers and trailing lines without adding an EOF sentinel", () => {
    const { rows, hunkStarts, maxLine } = buildDiffRows(diff, "unified", {});
    expect(hunkStarts).toEqual([1, 6]);
    expect(maxLine).toBe(9);
    expect(rows).toMatchObject([
      { kind: "gap", count: 2, expandable: true, index: 0 },
      { kind: "line", old: { oldLine: 3 }, new: { newLine: 3 } },
      { kind: "line", old: { oldLine: 4 }, new: undefined },
      { kind: "line", old: undefined, new: { newLine: 4 } },
      { kind: "line", old: undefined, new: { newLine: 5 } },
      { kind: "gap", count: 3, index: 1 },
      { kind: "line", old: { oldLine: 8 }, new: { newLine: 9 } },
      { kind: "gap", count: 2, index: 2 },
    ]);
    expect(diff.hunks[0].lines[1]).toEqual({ type: "delete", text: "old" });
  });

  it("expands from both ends, keeps asymmetric offsets and never repeats an overlapping slice", () => {
    const top = expandGap({}, 1, "top", 1);
    const partial = expandGap(top, 1, "bottom", 1);
    const { rows } = buildDiffRows(diff, "split", partial);
    expect(rows.slice(4, 7)).toMatchObject([
      { old: { text: "5", oldLine: 5 }, new: { text: "5", newLine: 6 } },
      { kind: "gap", count: 1 },
      { old: { text: "7", oldLine: 7 }, new: { text: "7", newLine: 8 } },
    ]);
    const expanded = expandGap(expandGap(expandGap(partial, 0, "all"), 1, "top"), 2, "all");
    const result = buildDiffRows({ ...diff, newText: undefined }, "unified", expanded);
    expect(result.rows.flatMap((r) => (r.kind === "line" && r.new ? [r.new.text] : []))).toEqual(
      diff.newText!.split("\n"),
    );
    expect(result.maxLine).toBe(11);
    expect(buildDiffRows({ ...diff, oldText: undefined }, "unified", expanded).rows).toEqual(
      result.rows,
    );
  });

  it("doesn't manufacture missing context or infer unchanged trailing code from truncated patches", () => {
    const { rows } = buildDiffRows({ ...diff, newText: undefined, oldText: undefined }, "split", {
      0: "all",
    });
    expect(rows[0]).toMatchObject({ kind: "gap", expandable: false, header: diff.hunks[0].header });
    expect(rows.at(-1)).toMatchObject({ kind: "line", new: { text: "8" } });
    expect(buildDiffRows({ ...diff, truncated: true }, "split", {}).rows.at(-1)?.kind).toBe("line");
    expect(buildDiffRows({ ...diff, hunks: [] }, "split", {}).rows).toHaveLength(0);
  });

  it("respects the preceding-line origin on zero-count sides of insertions and deletions", () => {
    const { rows } = buildDiffRows(
      {
        ...diff,
        oldText: "A\nB\nC\n",
        newText: "A\nX\nB\n",
        hunks: [
          {
            header: "@@ -1,0 +2 @@",
            oldStart: 1,
            oldLines: 0,
            newStart: 2,
            newLines: 1,
            lines: [{ type: "add", text: "X" }],
          },
          {
            header: "@@ -3 +3,0 @@",
            oldStart: 3,
            oldLines: 1,
            newStart: 3,
            newLines: 0,
            lines: [{ type: "delete", text: "C", noNewlineAtEof: true }],
          },
        ],
      },
      "split",
      { 0: "all", 1: "all" },
    );
    expect(rows).toMatchObject([
      { old: { oldLine: 1 }, new: { newLine: 1 } },
      { old: undefined, new: { newLine: 2 } },
      { old: { oldLine: 2 }, new: { newLine: 3 } },
      { old: { oldLine: 3, noNewlineAtEof: true }, new: undefined },
    ]);
  });

  it("pairs only adjacent changes, preserves excess rows and bounds character work", () => {
    const long = "x".repeat(501);
    const input: TextDiff = {
      ...diff,
      oldText: undefined,
      newText: undefined,
      hunks: [
        {
          header: "@@",
          oldStart: 1,
          newStart: 1,
          oldLines: 4,
          newLines: 3,
          lines: [
            { type: "delete", text: "let x = '😀';" },
            { type: "delete", text: "unused" },
            { type: "add", text: "let x = '😁';" },
            { type: "context", text: "same" },
            { type: "delete", text: long },
            { type: "add", text: long + "2" },
          ],
        },
      ],
    };
    const { rows } = buildDiffRows(input, "split", {});
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ old: { highlight: [9, 11] }, new: { highlight: [9, 11] } });
    expect(rows[1]).toMatchObject({ old: { text: "unused" }, new: undefined });
    expect(rows[3]).not.toHaveProperty("old.highlight");
    expect(rows[3]).not.toHaveProperty("new.highlight");
    expect(buildDiffRows(input, "unified", {}).rows[2]).toMatchObject({
      new: { highlight: [9, 11] },
    });
  });

  it("formats forward, reverse and single references and maps Git statuses", () => {
    expect(formatLineReference("目录/x.ts", { side: "new", anchor: 12, end: 12 })).toBe(
      "目录/x.ts:L12",
    );
    expect(formatLineReference("x", { side: "old", anchor: 18, end: 12 })).toBe("x:L12-L18");
    expect(formatLineReference("x", { side: "new", anchor: 12, end: 18 })).toBe("x:L12-L18");
    expect(Object.values(fileStatus).map(([symbol]) => symbol)).toEqual([
      "M",
      "M",
      "A",
      "U",
      "D",
      "R",
      "C",
      "!",
    ]);
  });
});
