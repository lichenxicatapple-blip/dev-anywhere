import {
  SOURCE_CONTROL_MAX_DIFF_LINES,
  SOURCE_CONTROL_MAX_PATCH_BYTES,
  type SourceControlDiffHunk,
  type SourceControlDiffLine,
  type SourceControlFileDiff,
} from "@dev-anywhere/shared";
import { truncateGitText } from "./git-records.js";

interface DiffMetadata {
  oldMode?: string;
  newMode?: string;
  oldOid?: string;
  newOid?: string;
  dirty?: boolean;
  oldBytes?: number;
  newBytes?: number;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const MODE =
  /^(old mode|new mode|new file mode|deleted file mode|index [0-9a-f]+\.\.[0-9a-f]+) (\d{6})$/u;
const GITLINK = /^([-+])Subproject commit ([0-9a-f]{7,64})(-dirty)?$/u;

// Retain only complete lines when cutting a patch. Walking the buffer avoids
// allocating hundreds of thousands of strings for a file full of blank lines.
function* lines(bytes: Buffer) {
  let offset = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset);
    if (end < 0) {
      if (bytes.length <= SOURCE_CONTROL_MAX_PATCH_BYTES) yield bytes.toString("utf8", offset);
      return;
    }
    if (end >= SOURCE_CONTROL_MAX_PATCH_BYTES) return;
    yield bytes.toString("utf8", offset, end);
    offset = end + 1;
  }
}

export function parseDiff(input: Buffer | string, meta: DiffMetadata = {}): SourceControlFileDiff {
  const bytes = typeof input === "string" ? Buffer.from(input) : input;
  let { oldMode, newMode, oldOid, newOid, dirty } = meta;
  const hunks: SourceControlDiffHunk[] = [];
  let hunk: SourceControlDiffHunk | undefined;
  let additions = 0;
  let deletions = 0;
  let oldLine = 0;
  let newLine = 0;
  let count = 0;
  let truncated = bytes.length > SOURCE_CONTROL_MAX_PATCH_BYTES;
  for (const line of lines(bytes)) {
    if (line.startsWith("diff --git ")) {
      hunk = undefined;
      continue;
    }
    if (!hunk) {
      const mode = MODE.exec(line);
      if (mode) {
        const [, key, value] = mode;
        if (key === "old mode" || key === "deleted file mode") oldMode = value;
        else if (key === "new mode" || key === "new file mode") newMode = value;
        else {
          // Blob-to-blob patches (renames/copies) use a synthetic 100644.
          // The tree/index metadata still carries the actual modes.
          oldMode ??= value;
          newMode ??= value;
        }
        continue;
      }
      if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        return {
          contentKind: "binary",
          oldMode,
          newMode,
          oldBytes: meta.oldBytes,
          newBytes: meta.newBytes,
        };
      }
    }
    if (oldMode === "160000" || newMode === "160000") {
      const link = GITLINK.exec(line);
      if (link?.[1] === "-") oldOid = link[2];
      if (link?.[1] === "+") {
        newOid = link[2];
        dirty = Boolean(link[3]) || Boolean(dirty);
      }
      continue;
    }
    const header = HUNK.exec(line);
    if (header) {
      if (count >= SOURCE_CONTROL_MAX_DIFF_LINES) {
        truncated = true;
        break;
      }
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      hunk = {
        header: truncateGitText(line, 512),
        oldStart: oldLine,
        oldLines: Number(header[2] ?? 1),
        newStart: newLine,
        newLines: Number(header[4] ?? 1),
        lines: [],
      };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line === "\\ No newline at end of file") {
      const prev = hunk.lines.at(-1);
      if (prev) prev.noNewlineAtEof = true;
      continue;
    }
    const prefix = line[0];
    if (prefix !== "+" && prefix !== "-" && prefix !== " ") continue;
    if (count >= SOURCE_CONTROL_MAX_DIFF_LINES) {
      truncated = true;
      break;
    }
    const entry: SourceControlDiffLine = {
      type: prefix === "+" ? "add" : prefix === "-" ? "delete" : "context",
      text: line.slice(1).replace(/\r$/u, ""),
    };
    if (prefix !== "+") entry.oldLine = oldLine++;
    else additions++;
    if (prefix !== "-") entry.newLine = newLine++;
    else deletions++;
    hunk.lines.push(entry);
    count++;
  }
  if (oldMode === "160000" || newMode === "160000") {
    return { contentKind: "submodule", oldOid, newOid, dirty };
  }
  return { contentKind: "text", hunks, additions, deletions, oldMode, newMode, truncated };
}

export function untrackedText(bytes: Buffer, newMode: string): SourceControlFileDiff {
  const added: SourceControlDiffLine[] = [];
  let truncated = bytes.length > SOURCE_CONTROL_MAX_PATCH_BYTES;
  // Reserve the synthetic hunk header and the optional EOF marker.
  let remaining = SOURCE_CONTROL_MAX_PATCH_BYTES - 64;
  for (const line of lines(bytes)) {
    remaining -= Buffer.byteLength(line) + 2;
    if (remaining < 0 || added.length === SOURCE_CONTROL_MAX_DIFF_LINES) {
      truncated = true;
      break;
    }
    added.push({ type: "add", newLine: added.length + 1, text: line.replace(/\r$/u, "") });
  }
  const additions = added.length;
  if (additions && !truncated && bytes.at(-1) !== 10) added[additions - 1].noNewlineAtEof = true;
  const hunks: SourceControlDiffHunk[] = [];
  if (additions) {
    hunks.push({
      header: "@@ -0,0 +1," + additions + " @@",
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: additions,
      lines: added,
    });
  }
  return { contentKind: "text", hunks, additions, deletions: 0, newMode, truncated };
}
