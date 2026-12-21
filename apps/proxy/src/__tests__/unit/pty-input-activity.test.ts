import { describe, expect, it } from "vitest";
import { isPtyUserInput } from "#src/serve/pty-input-activity.js";

const reports = [
  "\x1b[I",
  "\x1b[O",
  "\x1b[M !!",
  "\x1b[M\u00a1\u00f2\u00e4",
  "\x1b[<0;12;1M",
  "\x1b[<0;12;1m",
  "\x1b[35;1;5M",
  "\x1b[24;80R",
  "\x1b[?24;80R",
  "\x1b[?1;2c",
  "\x1b[>0;276;0c",
  "\x1bP!|0000abCD\x1b\\",
  "\x1b[0n",
  "\x1b[?13n",
  "\x1b[?2004;1$y",
  "\x1b[4;2$y",
  "\x1b[4;400;720t",
  "\x1b[6;12;8t",
  "\x1b[8;50;90t",
  "\x1b]4;120;rgb:ac/ad/ae\x07",
  "\x1b]10;rgb:FFFF/0000/8888\x1b\\",
  "\x1b]11;rgb:ff/ea/00\x07",
  "\x1b]12;rgb:a/b/c\x1b\\",
  "\x1bP1$r0m\x1b\\",
  "\x1bP1$r1;12r\x1b\\",
  '\x1bP1$r61;1"p\x1b\\',
  "\x1bP1$r4 q\x1b\\",
  "\x1bP0$r\x1b\\",
  "\x1bP0+r544e\x1b\\",
  "\x1bP1+r544e=787465726d;436f=323536\x1b\\",
  "\x1bP>|XTerm(389)\x1b\\",
];

describe("PTY activity classifier", () => {
  it("ignores only complete, known terminal reports, including batched replies", () => {
    expect(isPtyUserInput("")).toBe(false);
    for (const report of reports)
      expect(isPtyUserInput(report), JSON.stringify(report)).toBe(false);
    expect(isPtyUserInput(reports.join(""))).toBe(false);
  });

  it("counts ordinary keys, paste, shortcuts and anything mixed with a reply", () => {
    for (const input of [
      " ",
      "\r",
      "\n",
      "\t",
      "\x03",
      "\x7f",
      "\x1b[Z",
      "\x1b[A",
      "\x1bOR",
      "汉字",
      "\x1b[200~\x1b[I\x1b[201~",
      "\x1b[200~pasted text\x1b[201~",
    ]) {
      expect(isPtyUserInput(input)).toBe(true);
      expect(isPtyUserInput("\x1b[I" + input + "\x1b[O")).toBe(true);
    }
  });

  it("does not swallow a truncated reply, arbitrary ANSI, OSC or DCS", () => {
    for (const input of [
      "\x1b",
      "\x1b[M !",
      "\x1b[1;2",
      "\x1b[?2;1$",
      "\x1b[<1;2;3",
      "\x1b[1;2;3m",
      "\x1b[200~",
      "\x1b[2J",
      "\x1b[31m",
      "\x1b[1;2t",
      "\x1b[?6n",
      "\x1b]11;rgb:aa/bb/cc",
      "\x1b]10;?\x07",
      "\x1b]0;title\x07",
      "\x1bP1$ranything\x1b\\",
      "\x1bP1+rnot-a-capability\x1b\\",
      "\x1bP>|test\n\x1b\\",
      "\x1bP>|xterm",
      "\x1b]10;rgb:aa/bb/cc\x1b\\\r",
    ])
      expect(isPtyUserInput(input), JSON.stringify(input)).toBe(true);
  });
});
