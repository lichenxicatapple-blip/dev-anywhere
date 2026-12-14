// Only the micromark surface used by this plugin. The parser comes from react-markdown.
interface Token {
  type: string;
  start: { offset: number };
  end: { offset: number };
  _open?: boolean;
  _close?: boolean;
}

type TokenEvent = ["enter" | "exit", Token, TokenContext];
interface TokenContext {
  sliceSerialize(token: Token): string;
  parser: { constructs: { text: Record<number, Construct[]> } };
}
type Resolver = (events: TokenEvent[], context: TokenContext) => TokenEvent[];
interface Construct {
  name?: string;
  tokenize(this: TokenContext, effects: unknown, ok: unknown, nok: unknown): unknown;
  resolveAll?: Resolver;
}

const CJK_OR_EMOJI_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Extended_Pictographic}\u3000-\u303F\uFF00-\uFFEF]/u;
const PUNCT_OR_SYMBOL_RE = /[\p{P}\p{S}]/u;

function neighbor(events: TokenEvent[], index: number, step: -1 | 1) {
  const anchor = events[index][1];
  const before = step === -1;
  const boundary = before ? anchor.start.offset : anchor.end.offset;
  for (let i = index + step; i >= 0 && i < events.length; i += step) {
    const [kind, token, context] = events[i];
    if (kind !== (before ? "exit" : "enter") || token.start.offset === token.end.offset) continue;
    if ((before ? token.end.offset : token.start.offset) !== boundary) break;
    if (token.type === "lineEnding" || token.type === "space" || token.type === "whitespace")
      return " ";
    // Two UTF-16 units suffice for a complete code point, even beside a long paragraph.
    const text = context.sliceSerialize(token);
    return before ? Array.from(text.slice(-2)).at(-1) : Array.from(text.slice(0, 2))[0];
  }
}

const patchCjkFlanking: Resolver = (events) => {
  for (let i = 0; i < events.length; i++) {
    const [kind, token, context] = events[i];
    if (kind !== "enter" || (token._open && token._close)) continue;
    if (token.type === "attentionSequence") {
      if (context.sliceSerialize(token)[0] !== "*") continue;
    } else if (token.type === "strikethroughSequenceTemporary") {
      if (context.sliceSerialize(token)[0] !== "~") continue;
    } else continue;

    const prev = neighbor(events, i, -1);
    const next = neighbor(events, i, 1);
    if (!prev || !next) continue;
    if (!token._open && PUNCT_OR_SYMBOL_RE.test(next) && CJK_OR_EMOJI_RE.test(prev))
      token._open = true;
    if (!token._close && PUNCT_OR_SYMBOL_RE.test(prev) && CJK_OR_EMOJI_RE.test(next))
      token._close = true;
  }
  return events;
};

function wrapDelimiter(code: 42 | 126): Construct {
  const name = code === 42 ? "attention" : "strikethrough";
  const original = (context: TokenContext) =>
    context.parser.constructs.text[code].find((item) => item !== wrapper && item.name === name);
  const wrapper: Construct = {
    tokenize(effects, ok, nok) {
      const inner = original(this);
      return inner ? inner.tokenize.call(this, effects, ok, nok) : nok;
    },
    resolveAll(events, context) {
      patchCjkFlanking(events, context);
      return original(context)?.resolveAll?.(events, context) ?? events;
    },
  };
  return wrapper;
}

// Register after GFM. Link labels and nested spans run their own resolver pass.
export function remarkCjkFriendly(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  const extensions = (data.micromarkExtensions ??= []);
  // Both markers share one attention resolver. An earlier underscore would
  // otherwise resolve every star before we see it. Its flags stay untouched.
  const attention = wrapDelimiter(42);
  extensions.push({
    text: { 42: attention, 95: attention, 126: wrapDelimiter(126) },
    insideSpan: { null: [{ resolveAll: patchCjkFlanking }] },
  });
}
