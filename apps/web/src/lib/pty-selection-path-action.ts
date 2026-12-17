import { decodeLocalFileUri, FILE_URI_RE } from "./local-file-uri";
import { isScpLikeRemotePath } from "./scp-like-remote";
import { isRecognizedBareDomain } from "./bare-domain";
import { findUrlTextRanges } from "./url-text";
import { getMediaPreviewKind } from "./media-preview-path";

export type PtySelectionPathAction = {
  kind: "media-preview" | "file-download";
  path: string;
  fallbackPath?: string;
};

const FILE_EXT_RE = /\.[\p{L}\p{N}]{1,16}$/u;

function normalizeSelectionToken(value: string): string {
  return value
    .trim()
    .replace(/^@/, "")
    .replace(/^[([{]+/, "")
    .replace(/[)\].,;:!?，。；：！？、]+$/u, "");
}

function getSingleSelectedPath(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n")) return null;
  const path = normalizeSelectionToken(trimmed);
  if (!path) return null;
  if (FILE_URI_RE.test(path)) {
    const local = !trimmed.includes("?") && decodeLocalFileUri(path);
    return local && !local.split("/").includes("...") ? local : null;
  }
  if (
    !trimmed.startsWith("@") &&
    findUrlTextRanges(path).some((range) => range.start === 0 && range.end === path.length)
  )
    return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return null;
  if (isScpLikeRemotePath(path)) return null;
  if (path.split(/[\\/]/).includes("...")) return null;
  return path;
}

function isBareDomainLike(path: string): boolean {
  if (/[\\/]/.test(path)) return false;
  return isRecognizedBareDomain(path);
}

function hasPlausibleStem(path: string): boolean {
  const finalPathSegment = path.split(/[\\/]/).pop() ?? path;
  if (/^\d+(?:\.\d+)+$/.test(finalPathSegment)) return false;
  if (/[\\/]/.test(path)) return true;
  const stem = path.replace(FILE_EXT_RE, "");
  const finalSegment = stem.split(/[\\/]/).pop() ?? stem;
  return /[A-Za-z_-]/.test(finalSegment);
}

export function resolvePtySelectionPathAction(text: string): PtySelectionPathAction | null {
  const path = getSingleSelectedPath(text);
  if (!path || isBareDomainLike(path) || !hasPlausibleStem(path)) return null;

  if (getMediaPreviewKind(path)) return { kind: "media-preview", path };
  if (FILE_EXT_RE.test(path)) return { kind: "file-download", path };

  return null;
}
