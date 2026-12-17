import { decodeLocalFileUri, FILE_URI_RE } from "@/lib/local-file-uri";
import { isLocalHtml } from "@/lib/visualize-file";

const PREFIX = "\ue200visualize";
const SEPARATOR = "\ue202";
const END = "\ue201";

export type Visualization = {
  path: string;
  mode: "regular" | "wide";
  title?: string;
};

export function parseVisualization(raw: string): Visualization | null {
  if (!raw.startsWith(PREFIX + SEPARATOR) || !raw.endsWith(END) || raw.length > 16_384) return null;
  try {
    const { path: input, mode = "regular", title } = JSON.parse(raw.slice(PREFIX.length + 1, -1));
    if (typeof input !== "string" || (mode !== "regular" && mode !== "wide")) return null;
    const path = FILE_URI_RE.test(input) ? decodeLocalFileUri(input) : input;
    if (!path || !isLocalHtml(path)) return null;
    if (
      title !== undefined &&
      (typeof title !== "string" || title.length > 250 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title))
    )
      return null;
    return { path, mode, title: title?.trim() || undefined };
  } catch {
    return null;
  }
}

// Only the micromark text context sees these delimiters. Consume the JSON as
// one leaf before GFM autolinks, Markdown escapes or our path linkifier can
// split it. In particular, backslashes in Windows paths must survive verbatim.
type Code = number | null;
type Step = (code: Code) => Step | undefined;
type Effects = {
  enter(type: string): void;
  consume(code: number): void;
  exit(type: string): void;
};

function tokenize(effects: Effects, ok: Step, nok: Step): Step {
  let index = 0;
  let inLine = false;
  const finish: Step = (code) => {
    if (inLine) effects.exit("visualizeLine");
    effects.exit("visualize");
    return ok(code);
  };
  const consume: Step = (code) => {
    // The text tokenizer is already bounded by its Markdown block. Keep
    // soft line breaks inside JSON so a streamed second line is never linked.
    if (code === null || (code < -2 && index < PREFIX.length)) return finish(code);
    if (index < PREFIX.length && code !== PREFIX.charCodeAt(index)) return nok(code);
    if (index >= PREFIX.length && code === PREFIX.charCodeAt(0)) return finish(code);
    index++;
    // Micromark splits its linked text chunks at a leaf for each line ending.
    if (!inLine) effects.enter("visualizeLine");
    effects.consume(code);
    inLine = code >= -2;
    if (!inLine) effects.exit("visualizeLine");
    return code === END.charCodeAt(0) ? finish : consume;
  };
  effects.enter("visualize");
  return consume;
}

type Token = { start: { offset: number } };
type Context = {
  sliceSerialize(token: Token): string;
  enter(node: object, token: Token): void;
  exit(token: Token): void;
};

export function remarkVisualize(this: { data(): object }) {
  const data = this.data() as {
    micromarkExtensions?: unknown[];
    fromMarkdownExtensions?: unknown[];
  };
  (data.micromarkExtensions ??= []).push({ text: { [PREFIX.charCodeAt(0)]: { tokenize } } });
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      visualize(this: Context, token: Token) {
        const raw = this.sliceSerialize(token);
        this.enter(
          {
            type: "visualize",
            data: {
              hName: "samp",
              hProperties: { dataVisualize: raw, dataOffset: token.start.offset },
            },
          },
          token,
        );
      },
    },
    exit: {
      visualize(this: Context, token: Token) {
        this.exit(token);
      },
    },
  });
}
