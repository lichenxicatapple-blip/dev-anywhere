// Keep only a possible escape prefix across reads. ST itself starts with ESC, so
// a color query split before its final backslash can contain two ESC bytes.
function escapeTail(sequences: string[]) {
  const longest = Math.max(...sequences.map((seq) => seq.length));
  return (text: string) => {
    for (let i = Math.max(0, text.length - longest + 1); i < text.length; i++) {
      if (text[i] !== "\x1b") continue;
      const tail = text.slice(i);
      if (sequences.some((seq) => seq.length > tail.length && seq.startsWith(tail))) return tail;
    }
    return "";
  };
}

const colorQueries = ["\x1b]10;?\x07", "\x1b]11;?\x07", "\x1b]10;?\x1b\\", "\x1b]11;?\x1b\\"];
const queryTail = escapeTail(colorQueries);

// The worker or original terminal already answers OSC 10/11. Latin-1 gives a
// reversible byte-to-character mapping, including for split UTF-8 and binary data.
export function createAttachOutputFilter() {
  let pending = "";
  return (chunk: Buffer) => {
    if (!pending && chunk.at(-1) !== 0x1b && !chunk.includes("\x1b]")) return chunk;
    const text = pending + chunk.toString("latin1");
    pending = queryTail(text);
    let output = text.slice(0, text.length - pending.length);
    for (const query of colorQueries) output = output.replaceAll(query, "");
    return Buffer.from(output, "latin1");
  };
}

const kittyTail = escapeTail(["\x1b[93;5u", "\x1b[29;5u"]);
const paste = ["\x1b[200~", "\x1b[201~"];
const markerTail = escapeTail(paste);

export function createAttachInput(send: (data: string) => void, detach: () => void) {
  let pasting = false;
  let pasteTail = "";
  let pending = "";
  let timer: NodeJS.Timeout | undefined;

  function forward(data: string) {
    const text = pasteTail + data;
    // eslint-disable-next-line no-control-regex
    for (const match of text.matchAll(/\x1b\[(?:20[01]~|(?:93|29);5u)|\x1d/g)) {
      if (match[0] === paste[0]) pasting = true;
      else if (match[0] === paste[1]) pasting = false;
      else if (!pasting) {
        send(text.slice(pasteTail.length, match.index));
        return detach();
      }
    }
    pasteTail = markerTail(text);
    send(data);
  }

  return {
    write(data: string) {
      clearTimeout(timer);
      const text = pending + data;
      pending = kittyTail(text);
      // Only a possible Kitty chord needs lookahead. A standalone Esc must
      // still reach the program, and paste markers may span even slower reads.
      if (pending) {
        timer = setTimeout(() => {
          forward(pending);
          pending = "";
        }, 35);
      }
      forward(text.slice(0, text.length - pending.length));
    },
    close: () => clearTimeout(timer),
  };
}
