export const FILE_URI_RE = /^file:/i;
const LINE_FRAGMENT_RE = /#L?\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;
const LINE_SUFFIX_RE = /:\d+(?::\d+)?$/;

export function stripLocalSourceLocation(path: string): string {
  return path.replace(LINE_FRAGMENT_RE, "").replace(LINE_SUFFIX_RE, "");
}

// Parse the authority before any URL normalization can turn a drive, backslash
// or extra slash into a local path, or erase invalid bytes in a dot segment.
export function decodeLocalFileUri(uri: string): string | null {
  const authority = /^file:\/\/(?:localhost)?(?=\/(?![\\/]))/i.exec(uri);
  if (!authority || /[?\\\s\p{Cc}]/u.test(uri)) return null;
  const hash = uri.indexOf("#");
  if (hash >= 0 && uri.match(LINE_FRAGMENT_RE)?.index !== hash) return null;
  const raw = uri.slice(authority[0].length, hash < 0 ? undefined : hash);
  try {
    const path = decodeURIComponent(raw).replace(LINE_SUFFIX_RE, "");
    if (!/^\/(?!\/)/.test(path) || /[\\\p{Cc}\p{Zl}\p{Zp}]/u.test(path)) return null;
    return /^\/[a-z]:\//i.test(path) ? path.slice(1) : path;
  } catch {
    return null;
  }
}
