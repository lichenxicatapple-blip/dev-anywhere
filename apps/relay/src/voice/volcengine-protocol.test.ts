import { gzipSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { packConnectionFrame, packSessionFrame, unpackServerFrame } from "./volcengine-protocol.js";

function number(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value);
  return buf;
}

function block(bytes: Buffer): Buffer {
  return Buffer.concat([number(bytes.length), bytes]);
}

describe("Volcengine v3 binary frames", () => {
  it.each([1, 2])("packs connection event %i without a session ID", (event) => {
    const frame = packConnectionFrame(event);
    expect(frame.subarray(0, 8)).toEqual(Buffer.from([0x11, 0x14, 0x11, 0, 0, 0, 0, event]));
    expect(frame.readUInt32BE(8)).toBe(frame.length - 12);
    expect(gunzipSync(frame.subarray(12)).toString()).toBe("{}");
  });

  it.each([100, 101, 102, 200])("packs session event %i with UTF-8 byte lengths", (event) => {
    const id = Buffer.from("会话");
    const data = { text: "你好" };
    const buf = packSessionFrame(event, id.toString(), data);
    expect(buf.subarray(0, 4)).toEqual(Buffer.from([0x11, 0x14, 0x11, 0]));
    expect(buf.readUInt32BE(4)).toBe(event);
    expect(buf.readUInt32BE(8)).toBe(id.length);
    expect(buf.subarray(12, 12 + id.length)).toEqual(id);
    expect(buf.readUInt32BE(12 + id.length)).toBe(buf.length - 16 - id.length);
    expect(gunzipSync(buf.subarray(16 + id.length))).toEqual(Buffer.from(JSON.stringify(data)));
  });

  it.each([0, 1])("reads event, audio and error frames with compression %i", (compression) => {
    const body = (data: Buffer) => block(compression ? gzipSync(data) : data);
    const id = block(Buffer.from("id"));
    const event = Buffer.concat([
      Buffer.from([0x11, 0x94, 0x10 | compression, 0]),
      number(150),
      id,
      body(Buffer.from('{"content":"嗯。"}')),
    ]);
    const pcm = Buffer.from([0, 0xff, 8]);
    const audio = Buffer.concat([
      Buffer.from([0x11, 0xb4, compression, 0]),
      number(352),
      id,
      body(pcm),
    ]);
    const error = Buffer.concat([
      Buffer.from([0x11, 0xf0, compression, 0]),
      number(403),
      body(Buffer.from("denied")),
    ]);
    expect(unpackServerFrame(event)).toEqual({
      kind: "event",
      event: 150,
      id: "id",
      payload: { content: "嗯。" },
    });
    expect(unpackServerFrame(audio)).toEqual({ kind: "audio", event: 352, id: "id", payload: pcm });
    expect(unpackServerFrame(error)).toEqual({ kind: "error", errorCode: 403, message: "denied" });
    for (const buf of [event, audio, error]) {
      for (let n = 0; n < buf.length; n++) {
        expect(unpackServerFrame(buf.subarray(0, n))).toBeNull();
      }
    }
  });

  it.each([1, 3])("skips a sequence after extended headers for flags %i", (flag) => {
    expect(
      unpackServerFrame(
        Buffer.concat([
          Buffer.from([0x12, 0x90 | flag, 0x10, 0]),
          number(42),
          number(0xfffffff0),
          block(Buffer.from("{}")),
        ]),
      ),
    ).toEqual({ kind: "event", event: 0, id: "", payload: {} });
  });

  it("rejects forged lengths, corrupt gzip, invalid JSON and extra bytes without throwing", () => {
    const header = Buffer.from([0x11, 0x94, 0x10, 0]);
    for (const frame of [
      [header, number(150), number(0xffffffff), number(0)],
      [header, number(150), number(0), number(0xffffffff)],
      [header, number(150), number(0), number(0), number(0)],
      [header, number(150), number(0), block(Buffer.from("oops"))],
      [header, number(150), number(0), block(Buffer.from("[]"))],
      [Buffer.from([0x11, 0xf0, 1, 0]), number(401), block(Buffer.from("bad gzip"))],
      [Buffer.from([0x1f, 0x94, 0x10, 0])],
      [Buffer.from([0x10, 0x94, 0x10, 0])],
    ]) {
      expect(unpackServerFrame(Buffer.concat(frame))).toBeNull();
    }
  });
});
