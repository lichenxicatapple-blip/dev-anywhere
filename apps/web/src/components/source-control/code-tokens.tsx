import { memo, useMemo, type ReactNode } from "react";
import core from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

// Use the same ESM grammars as the Markdown viewer. Importing lib/common
// would bundle a second copy of the grammars via its CommonJS entry.
const hljs = core.newInstance();
for (const [name, grammar] of Object.entries({
  bash,
  c,
  cpp,
  csharp,
  css,
  go,
  java,
  javascript,
  json,
  kotlin,
  markdown,
  php,
  python,
  ruby,
  rust,
  sql,
  swift,
  typescript,
  xml,
  yaml,
})) {
  hljs.registerLanguage(name, grammar);
}

export function languageFor(path: string) {
  const extension = path.split(".").at(-1)?.toLowerCase();
  if (!extension || !path.includes(".")) return;
  if (["vue", "svelte", "svg"].includes(extension)) return "xml";
  if (["tsx", "mts", "cts"].includes(extension)) return "typescript";
  if (["jsx", "mjs", "cjs"].includes(extension)) return "javascript";
  if (hljs.getLanguage(extension)) return extension;
}

type Token = { end: number; className?: string };
function tokensFor(text: string, language?: string): Token[] {
  if (!language || text.length > 400 || !text.trim()) return [{ end: text.length }];
  // Only read scope names and offsets. File contents always come from the
  // original string as React text nodes, never from a parsed HTML document.
  const { value } = hljs.highlight(text, { language, ignoreIllegals: true });
  const classes: string[] = [];
  const tokens: Token[] = [];
  let end = 0;
  for (const [part, scope] of value.matchAll(/<span class="([\w-]+)[^"]*">|<\/span>|[^<]+/g)) {
    if (scope) classes.push(scope);
    else if (part === "</span>") classes.pop();
    else {
      end += part.replace(/&(?:amp|lt|gt|quot|#x27);/g, "_").length;
      tokens.push({ end, className: classes.at(-1) });
    }
  }
  return end === text.length ? tokens : [{ end: text.length }];
}

export const CodeTokens = memo(function CodeTokens({
  text,
  language,
  highlight,
}: {
  text: string;
  language?: string;
  highlight?: [number, number];
}) {
  const tokens = useMemo(() => tokensFor(text, language), [text, language]);
  let offset = 0;
  const nodes: ReactNode[] = [];
  for (const { end, className } of tokens) {
    const start = offset;
    offset = end;
    const left = Math.max(start, highlight?.[0] ?? end);
    const right = Math.min(end, highlight?.[1] ?? start);
    nodes.push(
      <span key={start} className={className}>
        {left < right ? (
          <>
            {text.slice(start, left)}
            <mark>{text.slice(left, right)}</mark>
            {text.slice(right, end)}
          </>
        ) : (
          text.slice(start, end)
        )}
      </span>,
    );
  }
  return <span className="sc-code hljs">{nodes}</span>;
});
