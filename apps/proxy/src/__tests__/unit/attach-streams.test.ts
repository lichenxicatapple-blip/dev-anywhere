import { describe, expect, it } from "vitest";
import { createAttachOutputFilter } from "#src/terminal/attach-streams.js";

describe("attach mirror query filtering", () => {
  it("strips both probe endings at every byte split without damaging binary, UTF-8 or status data", () => {
    const before = Buffer.from([0xff, 0, 0x80]);
    const keep = "你好\x1b]7501;state=working\x1b\\\x1b]11;#abc\x07\x1b]7501;?x\x07\x1b[6n";
    const probes = [7501, 10, 11]
      .map((id) => "\x1b]" + id + ";?\x1b\\\x1b]" + id + ";?\x07")
      .join("");
    const input = Buffer.concat([before, Buffer.from(probes + keep + probes)]);
    const expected = Buffer.concat([before, Buffer.from(keep)]);
    for (let i = 0; i <= input.length; i++) {
      const filter = createAttachOutputFilter();
      expect(Buffer.concat([filter(input.subarray(0, i)), filter(input.subarray(i))])).toEqual(
        expected,
      );
    }
    const filter = createAttachOutputFilter();
    expect(Buffer.concat(Array.from(input, (byte) => filter(Buffer.from([byte]))))).toEqual(
      expected,
    );
  });
});
