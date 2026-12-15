// Extend remark-math only in micromark's text context. Code spans, fences,
// link destinations and escaped delimiters keep their normal Markdown rules.
type Code = number | null;
type State = (code: Code) => State | undefined;
type Token = "mathText" | "mathTextData" | "mathTextSequence";
interface Effects {
  enter(type: Token): void;
  exit(type: Token): void;
  consume(code: number): void;
  check(construct: { tokenize: Tokenizer; partial: true }, ok: State, nok: State): State;
}
type Tokenizer = (this: { previous: Code }, effects: Effects, ok: State, nok: State) => State;

const DOLLAR = 36;
const BACKSLASH = 92;
const BACKTICK = 96;
const isWord = (code: Code) => code !== null && /\w/.test(String.fromCharCode(code));
const isSpace = (code: Code) =>
  code !== null && (code < 0 || /\s/u.test(String.fromCharCode(code)));

const tokenize: Tokenizer = function (effects, ok, nok) {
  let closing: number;
  let inData = false;
  const afterWord = isWord(this.previous);
  let hasOperation = false;
  const start: State = (code) => {
    if (code === null || (code === DOLLAR && this.previous === DOLLAR)) return nok(code);
    effects.enter("mathText");
    effects.enter("mathTextSequence");
    effects.consume(code);
    if (code === BACKSLASH) return bracket;
    closing = DOLLAR;
    return before;
  };
  const bracket: State = (code) => {
    if (code === 40)
      closing = 41; // \( ... \)
    else if (code === 91)
      closing = 93; // \[ ... \]
    else return nok(code);
    effects.consume(code);
    return before;
  };
  const before: State = (code) => {
    // Leave double-dollar delimiters to remark-math.
    if (closing === DOLLAR && (code === DOLLAR || isSpace(code))) return nok(code);
    effects.exit("mathTextSequence");
    return body(code);
  };
  const consume = (code: Code, next: State) => {
    if (code === null || code === BACKTICK || (closing === DOLLAR && code < 0)) return nok(code);
    if (closing === DOLLAR && !hasOperation && this.previous !== null) {
      // Require an operand too: a separator between $HOME and $PATH isn't math.
      hasOperation = /[=+*^-]/.test(String.fromCharCode(this.previous)) && isWord(code);
    }
    if (!inData) effects.enter("mathTextData");
    effects.consume(code);
    // Micromark splits a paragraph back into lines at the end of each leaf
    // token containing a line ending (CR/LF/CRLF are codes below -2).
    inData = code >= -2;
    if (!inData) effects.exit("mathTextData");
    return next;
  };
  const escaped: State = (code) => consume(code, body);
  const escape: State = (code) => consume(code, escaped);
  const checkClose: Tokenizer = (probe, match, miss) => () => {
    probe.enter("mathTextSequence");
    probe.consume(BACKSLASH);
    probe.exit("mathTextSequence");
    return (code) => (code === closing ? match(code) : miss(code));
  };
  const body: State = (code) => {
    if (code === BACKSLASH) {
      return closing === DOLLAR
        ? escape(code)
        : effects.check({ tokenize: checkClose, partial: true }, end, escape)(code);
    }
    if (closing === DOLLAR && code === DOLLAR) {
      if (isSpace(this.previous)) return nok(code);
      return end(code);
    }
    return escaped(code);
  };
  const end: State = (code) => {
    if (inData) effects.exit("mathTextData");
    effects.enter("mathTextSequence");
    if (closing !== DOLLAR) {
      effects.consume(BACKSLASH);
      return finish;
    }
    return finish(code);
  };
  const finish: State = () => {
    effects.consume(closing);
    effects.exit("mathTextSequence");
    effects.exit("mathText");
    return closing === DOLLAR ? boundary : ok;
  };
  const boundary: State = (next) => {
    // Never use a price or the start of another delimiter as the closing $.
    // Next to ASCII words require a mathematical operator (layer$n-2$ vs foo$bar$).
    if (next === DOLLAR || (next !== null && next >= 48 && next <= 57)) return nok(next);
    if (!hasOperation && (afterWord || isWord(next))) return nok(next);
    return ok(next);
  };
  return start;
};

interface Node {
  type: string;
  value?: string;
  lang?: string | null;
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hProperties?: { className: string[] } };
  children?: Node[];
}

function prepareMath(parent: Node, source: string) {
  if (!parent.children) return;
  for (const [index, node] of parent.children.entries()) {
    if (node.type === "code" && node.lang === "math") {
      // rehype-katex also recognizes fenced language-math. Keep examples as code.
      node.lang = "text";
    } else if (node.type === "inlineMath" || node.type === "math") {
      const raw = source.slice(node.position?.start.offset, node.position?.end.offset);
      if (node.type === "math") {
        // A streaming opening fence looks like a complete block to remark-math.
        if (!raw.includes("\n") || !raw.trimEnd().endsWith("$$")) {
          parent.children[index] = { type: "paragraph", children: [{ type: "text", value: raw }] };
        }
      } else if (node.data && (raw.startsWith("$$") || raw.startsWith("\\["))) {
        node.data.hProperties = { className: ["math-display"] };
      }
    } else {
      prepareMath(node, source);
    }
  }
}

export function remarkChatMath(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  (data.micromarkExtensions ??= []).push({
    text: { [DOLLAR]: { tokenize }, [BACKSLASH]: { tokenize } },
  });
  return (tree: Node, file: { toString(): string }) => prepareMath(tree, file.toString());
}
