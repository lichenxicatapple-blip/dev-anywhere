import { isUtf8 } from "node:buffer";
import { extname } from "node:path/posix";
import {
  SOURCE_CONTROL_MAX_FULL_TEXT_BYTES,
  SOURCE_CONTROL_MAX_FULL_TEXT_CHARS,
  SOURCE_CONTROL_MAX_IMAGE_SIDE_BYTES,
  SOURCE_CONTROL_MAX_PATCH_BYTES,
  type SourceControlFileDiff,
  type SourceControlImageMime,
  type SourceControlImageSide,
} from "@dev-anywhere/shared";
import { parseDiff, untrackedText } from "./diff-parser.js";
import type { Change } from "./git-records.js";
import { readBlob, readWorktreeFile, type FileContent, type Repository } from "./git-runner.js";

// SVG remains editable XML, never active image content.
const imageMimes: Record<string, SourceControlImageMime> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
};

function hasImageHeader(mime: SourceControlImageMime | undefined, file?: FileContent) {
  if (!file || !mime) return false;
  const header = file.bytes.toString("latin1", 0, 12);
  switch (mime) {
    case "image/png":
      return header.startsWith("\x89PNG\r\n\x1a\n");
    case "image/jpeg":
      return header.startsWith("\xff\xd8\xff");
    case "image/gif":
      return header.startsWith("GIF87a") || header.startsWith("GIF89a");
    case "image/webp":
      return header.startsWith("RIFF") && header.slice(8) === "WEBP";
    case "image/x-icon":
      return header.startsWith("\x00\x00\x01\x00");
    case "image/bmp":
      return header.startsWith("BM");
    case "image/avif":
      return header.slice(4) === "ftypavif" || header.slice(4) === "ftypavis";
    default:
      return false;
  }
}

function isBinary(file?: FileContent) {
  if (!file) return false;
  if (file.bytes.subarray(0, 8192).includes(0)) return true;
  if (file.bytes.length === file.size) return !isUtf8(file.bytes);
  // A bounded prefix may legitimately end partway through a UTF-8 codepoint.
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(file.bytes, { stream: true });
    return false;
  } catch {
    return true;
  }
}

function imageSide(file: FileContent, mimeType: SourceControlImageMime): SourceControlImageSide {
  const byteLength = file.size;
  return byteLength > SOURCE_CONTROL_MAX_IMAGE_SIDE_BYTES
    ? { mimeType, byteLength, oversized: true }
    : { mimeType, byteLength, base64: file.bytes.toString("base64") };
}

function fullText(file?: FileContent) {
  if (!file) return "";
  if (file.size > SOURCE_CONTROL_MAX_FULL_TEXT_BYTES || file.bytes.length !== file.size) return;
  const text = file.bytes.toString("utf8");
  if (text.length <= SOURCE_CONTROL_MAX_FULL_TEXT_CHARS) return text;
}

export async function fileDiff(
  repo: Repository,
  file: Change,
  worktree: boolean,
  patch: () => Promise<Buffer>,
): Promise<SourceControlFileDiff> {
  const { entry, oldMode, oldOid, newOid } = file;
  if (entry.submodule) {
    return parseDiff(worktree ? await patch() : "", {
      oldMode,
      newMode: file.newMode,
      oldOid: oldMode === "160000" ? oldOid : undefined,
      newOid: file.newMode === "160000" ? newOid : undefined,
      dirty: file.dirty ?? false,
    });
  }

  const untracked = entry.status === "untracked";
  const oldMime = imageMimes[extname(entry.oldPath ?? entry.path).toLowerCase()];
  const newMime = imageMimes[extname(entry.path).toLowerCase()];
  const limit =
    oldMime || newMime
      ? SOURCE_CONTROL_MAX_IMAGE_SIDE_BYTES
      : untracked
        ? SOURCE_CONTROL_MAX_PATCH_BYTES + 1
        : SOURCE_CONTROL_MAX_FULL_TEXT_BYTES;
  const [before, after] = await Promise.all([
    oldOid ? readBlob(repo, oldOid, limit) : undefined,
    worktree && (file.newMode || untracked)
      ? readWorktreeFile(repo, entry.path, limit)
      : newOid
        ? readBlob(repo, newOid, limit)
        : undefined,
  ]);
  const newMode = file.newMode ?? after?.mode;
  const meta = { oldMode, newMode, oldBytes: before?.size, newBytes: after?.size };
  const oldIsImage = hasImageHeader(oldMime, before);
  const newIsImage = hasImageHeader(newMime, after);
  let diff: SourceControlFileDiff;
  if (oldIsImage || newIsImage || isBinary(before) || isBinary(after)) {
    diff = { contentKind: "binary", ...meta };
  } else if (untracked && after && newMode) {
    diff = untrackedText(after.bytes, newMode);
  } else {
    diff = parseDiff(await patch(), meta);
  }
  if (diff.contentKind === "binary" && (!before || oldIsImage) && (!after || newIsImage)) {
    return {
      contentKind: "image",
      oldImage: before && imageSide(before, oldMime),
      newImage: after && imageSide(after, newMime),
    };
  }
  if (diff.contentKind !== "text" || diff.truncated) return diff;

  const oldText = fullText(before);
  const newText = fullText(after);
  if (oldText !== undefined && newText !== undefined) {
    const full = { ...diff, oldText, newText };
    // Escaped control characters can cost six bytes each on the wire.
    if (Buffer.byteLength(JSON.stringify(full)) <= 2 * 1024 * 1024) return full;
  }
  return diff;
}
