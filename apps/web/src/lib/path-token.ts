import { decodeLocalFileUri } from "./local-file-uri";

function pathStart(raw: string, followedByClose: boolean): number {
  if (!followedByClose && !raw.startsWith("(")) return 0;
  // Walk back from the extension, stepping over paired parentheses inside the path.
  const firstSeparator = raw.search(/[\\/@]/u);
  let depth = 0;
  for (let i = raw.length - 1; i >= 0; i--) {
    if (raw[i] === ")") {
      depth++;
    } else if (raw[i] === "(") {
      // Keep parentheses that already belong to an explicit path or a URL.
      if (depth > 0) depth--;
      else if (firstSeparator < 0 || i < firstSeparator) return i + 1;
    }
  }
  return 0;
}

export function trimPathToken(value: string): string {
  const token = value
    .replace(/^@/, "")
    .replace(/^[[{]+/, "")
    .replace(/[)\].,;:!?，。；：！？、]+$/u, "");
  return token.slice(pathStart(token, false));
}

function pathTokenFromMatch(text: string, match: RegExpExecArray) {
  const raw = match[0];
  const end = match.index + raw.length;
  const offset = pathStart(raw, text[end] === ")");
  return { path: trimPathToken(raw.slice(offset)), start: match.index + offset, end };
}

// Keep offsets in the original text. A decoded URI may have different width,
// contain whitespace, or point at the same file as a second, differently spelled URI.
export function* pathTokens(text: string, ...patterns: RegExp[]) {
  const urls: { start: number; end: number }[] = [];
  for (const match of text.matchAll(
    /(?<![\w:/.-])(?:file:|[a-z][a-z0-9+.-]*:\/\/)[^\s`"'<>|，。；：！？、“”‘’（）【】]+/giu,
  )) {
    const uri = match[0].replace(/[)\]}.,;!]+$/u, "");
    const start = match.index;
    const end = start + uri.length;
    urls.push({ start, end });
    const path = decodeLocalFileUri(uri);
    if (path) yield { path, start, end };
  }
  // Never re-interpret a suffix (e.g. @name.png or a query) of a rejected URL.
  for (const pattern of patterns) {
    let i = 0;
    for (const match of text.matchAll(pattern)) {
      const token = pathTokenFromMatch(text, match);
      while (urls[i] && urls[i].end <= token.start) i++;
      if (!urls[i] || urls[i].start >= token.end) yield token;
    }
  }
}
