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

export function pathTokenFromMatch(text: string, match: RegExpExecArray) {
  const raw = match[0];
  const end = match.index + raw.length;
  const offset = pathStart(raw, text[end] === ")");
  return { path: trimPathToken(raw.slice(offset)), start: match.index + offset, end };
}
