import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { extname, resolve } from "node:path";

const EXT_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".ts": "application/typescript",
  ".tsx": "application/typescript",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".weba": "audio/webm",
};

export function guessMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return EXT_MIME_MAP[ext] ?? "application/octet-stream";
}

export function resolveRemoteFilePath(rawPath: string, cwd: string): string {
  const isHomePath =
    rawPath === "~" ||
    rawPath.startsWith("~/") ||
    (process.platform === "win32" && rawPath.startsWith("~\\"));
  const expandedPath = isHomePath ? resolve(homedir(), rawPath.slice(2)) : rawPath;
  // Passing cwd also supplies the drive for Windows root-relative paths (\file).
  // Fully qualified paths still replace it according to the native path rules.
  const candidate = resolve(cwd, expandedPath);
  return realpathSync(candidate);
}
