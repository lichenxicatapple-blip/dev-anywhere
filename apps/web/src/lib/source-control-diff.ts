import type {
  SourceControlDiffLine,
  SourceControlFileDiff,
  SourceControlFileStatus,
} from "@dev-anywhere/shared";

export type TextDiff = Extract<SourceControlFileDiff, { contentKind: "text" }>;
export type ExpandedGaps = Record<number, "all" | { top: number; bottom: number }>;
export type DiffSide = "old" | "new";
export type LineRange = { side: DiffSide; anchor: number; end: number };
export type DiffLine = SourceControlDiffLine & { highlight?: [number, number] };

export type DiffRow =
  | { kind: "line"; old?: DiffLine; new?: DiffLine }
  | { kind: "gap"; index: number; count: number; header: string; expandable: boolean };

export const fileStatus = {
  modified: ["M", "modified", "已修改"],
  typechange: ["M", "modified", "类型更改"],
  added: ["A", "added", "已添加"],
  untracked: ["U", "added", "未跟踪"],
  deleted: ["D", "deleted", "已删除"],
  renamed: ["R", "moved", "已重命名"],
  copied: ["C", "moved", "已复制"],
  conflicted: ["!", "deleted", "冲突"],
} satisfies Record<SourceControlFileStatus, [string, string, string]>;

export function formatLineReference(path: string, { anchor, end }: LineRange) {
  const first = Math.min(anchor, end);
  const last = Math.max(anchor, end);
  return path + ":L" + first + (first === last ? "" : "-L" + last);
}

// Linear, bounded intraline comparison. Keep offsets in UTF-16 for token slicing,
// but compare complete code points so two different emoji never split in half.
function alignChanges(previous: DiffLine, next: DiffLine) {
  if (previous.text.length > 500 || next.text.length > 500 || previous.text === next.text) return;
  const a = Array.from(previous.text);
  const b = Array.from(next.text);
  let i = 0;
  let start = 0;
  while (i < a.length && a[i] === b[i]) start += a[i++].length;
  let j = a.length - 1;
  let k = b.length - 1;
  let suffix = 0;
  while (j >= i && k >= i && a[j] === b[k]) {
    suffix += a[j--].length;
    k--;
  }
  if (previous.text.length - suffix > start)
    previous.highlight = [start, previous.text.length - suffix];
  if (next.text.length - suffix > start) next.highlight = [start, next.text.length - suffix];
}

function textLines(text: string | undefined) {
  if (text === undefined) return;
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function expandGap(
  gaps: ExpandedGaps,
  index: number,
  direction: "top" | "bottom" | "all",
  limit = 20,
): ExpandedGaps {
  const gap = gaps[index] ?? { top: 0, bottom: 0 };
  if (gap === "all" || direction === "all") return { ...gaps, [index]: "all" };
  return { ...gaps, [index]: { ...gap, [direction]: gap[direction] + limit } };
}

export function buildDiffRows(diff: TextDiff, layout: "unified" | "split", expanded: ExpandedGaps) {
  const rows: DiffRow[] = [];
  const hunkStarts: number[] = [];
  const contextGaps: number[] = [];
  let hasHiddenContext = false;
  let patchLines = 0;
  const oldText = textLines(diff.oldText);
  const newText = textLines(diff.newText);
  let oldLine = 1;
  let newLine = 1;
  let maxColumns = 0;
  let maxLine = 1;
  const split = layout === "split";
  function append(old?: DiffLine, next?: DiffLine) {
    rows.push({ kind: "line", old, new: next });
    maxLine = Math.max(maxLine, old?.oldLine ?? 0, next?.newLine ?? 0);
    for (const line of [old, next]) {
      if (!line) continue;
      // Estimate horizontal extent once, including off-screen rows. A virtual
      // list must not shrink its scrollbar while scrolling past a long line.
      const columns = line.text.replace(/\t/g, "    ").replace(/[\u0100-\uffff]/g, "xx").length;
      maxColumns = Math.max(maxColumns, columns);
      if (old === next) break;
    }
  }
  function gap(index: number, count: number, header: string) {
    if (count <= 0) return;
    const source = newText && newLine - 1 + count <= newText.length ? newText : oldText;
    const start = (source === newText ? newLine : oldLine) - 1;
    if (!source || start + count > source.length) {
      rows.push({ kind: "gap", index, count, header, expandable: false });
      return;
    }
    contextGaps.push(index);
    const expansion = expanded[index];
    const top = expansion === "all" ? count : Math.min(count, expansion?.top ?? 0);
    const bottom = expansion === "all" ? 0 : Math.min(count - top, expansion?.bottom ?? 0);
    function context(from: number, to: number) {
      for (let offset = from; offset < to; offset++) {
        const line: DiffLine = {
          type: "context",
          oldLine: oldLine + offset,
          newLine: newLine + offset,
          text: source![start + offset],
        };
        append(line, line);
      }
    }
    context(0, top);
    if (count - top - bottom > 0) {
      hasHiddenContext = true;
      rows.push({ kind: "gap", index, count: count - top - bottom, header, expandable: true });
    }
    context(count - bottom, count);
  }

  for (const [index, hunk] of diff.hunks.entries()) {
    patchLines += hunk.lines.length;
    // A zero-length side points at the line *before* the insertion/deletion.
    const oldStart = hunk.oldStart + Number(hunk.oldLines === 0);
    const newStart = hunk.newStart + Number(hunk.newLines === 0);
    gap(index, Math.min(oldStart - oldLine, newStart - newLine), hunk.header);
    oldLine = oldStart;
    newLine = newStart;
    hunkStarts.push(rows.length);
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    function flush() {
      for (let i = 0; i < Math.max(removed.length, added.length); i++) {
        if (removed[i] && added[i]) alignChanges(removed[i], added[i]);
        if (split) append(removed[i], added[i]);
      }
      if (!split) {
        for (const line of removed) append(line);
        for (const line of added) append(undefined, line);
      }
      removed.length = added.length = 0;
    }
    for (const source of hunk.lines) {
      const line: DiffLine = { ...source };
      if (line.type !== "add") {
        line.oldLine ??= oldLine;
        oldLine = line.oldLine + 1;
      }
      if (line.type !== "delete") {
        line.newLine ??= newLine;
        newLine = line.newLine + 1;
      }
      if (line.type === "context") {
        flush();
        append(line, line);
      } else if (line.type === "delete") {
        if (added.length) flush();
        removed.push(line);
      } else added.push(line);
    }
    flush();
  }
  if (diff.hunks.length && !diff.truncated) {
    const remaining = Math.min(
      oldText ? oldText.length - oldLine + 1 : Infinity,
      newText ? newText.length - newLine + 1 : Infinity,
    );
    if (Number.isFinite(remaining)) gap(diff.hunks.length, remaining, "");
  }
  return {
    rows,
    hunkStarts,
    maxColumns,
    maxLine,
    contextGaps,
    hasHiddenContext,
    syntax: Math.max(patchLines, rows.length) <= 1500,
  };
}
