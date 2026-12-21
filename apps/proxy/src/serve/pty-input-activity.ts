// All of these replies can travel through xterm's onData channel. Match only
// complete reports at the current offset. Unknown sequences, mixed input and
// bracketed paste must protect a draft just like a regular keypress.
/* eslint-disable no-control-regex */
const reports = [
  /\x1b\[[IO]/y, // focus
  /\x1b\[M[\x20-\xff]{3}/y, // X10
  /\x1b\[(?:<\d+;\d+;\d+[Mm]|\d+;\d+;\d+M)/y, // SGR, urxvt
  /\x1b\[\??\d+;\d+R/y, // cursor position
  /\x1b\[[?>=]\d+(?:;\d+)*c/y, // device attributes
  /\x1bP!\|[\da-f]{8}\x1b\\/iy, // tertiary device ID
  /\x1b\[(?:[03]|\?(?:1[013589]|2[017]|5[03]|70))n/y, // device status
  /\x1b\[\??\d+;[0-4]\$y/y, // DECRPM
  /\x1b\[[468];\d+;\d+t/y, // window or cell size
  /\x1b\](?:4;\d{1,3}|1[012]);rgb:[\da-f]{1,4}\/[\da-f]{1,4}\/[\da-f]{1,4}(?:\x07|\x1b\\)/iy,
  /\x1bP(?:0\$r|1\$r\d+(?:[;:]\d+)*(?:[mrs]|"[pq]| q))\x1b\\/y, // DECRQSS
  /\x1bP(?:0\+r|[01]\+r(?:[\da-fA-F]{2})+(?:=(?:[\da-fA-F]{2})*)?(?:;(?:[\da-fA-F]{2})+(?:=(?:[\da-fA-F]{2})*)?)*)\x1b\\/y, // XTGETTCAP
  /\x1bP>\|[a-zA-Z0-9][a-zA-Z0-9 ._()+/-]{0,127}\x1b\\/y, // XTVERSION
];
/* eslint-enable no-control-regex */

export function isPtyUserInput(data: string): boolean {
  let offset = 0;
  while (offset < data.length) {
    if (data[offset] !== "\x1b") return true;
    const report = reports.find((pattern) => {
      pattern.lastIndex = offset;
      return pattern.test(data);
    });
    if (!report) return true;
    offset = report.lastIndex;
  }
  return false;
}
