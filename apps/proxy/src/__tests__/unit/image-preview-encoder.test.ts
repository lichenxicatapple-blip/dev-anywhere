import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeImagePreview } from "#src/serve/image-preview-encoder.js";

const create = { width: 460, height: 320, channels: 3 as const, background: "tomato" };
function chunk(name: string, data: Buffer) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length);
  out.write(name, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}
describe("art preview admission", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "art-codec-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  async function encode(bytes: Buffer, mimeType = "image/png") {
    const path = join(dir, "source");
    writeFileSync(path, bytes);
    const file = await open(path, "r");
    try {
      return await encodeImagePreview(file, bytes.length, mimeType, new AbortController().signal);
    } finally {
      await file.close();
    }
  }

  it("detects animation beyond a large ancillary chunk and rejects incomplete or corrupt PNG", async () => {
    const png = await sharp({ create }).png({ compressionLevel: 0 }).toBuffer();
    const delay = chunk(
      "tEXt",
      Buffer.concat([Buffer.from("note\0acTL"), Buffer.alloc(70000, 65)]),
    );
    const insert = (...chunks: Buffer[]) =>
      Buffer.concat([png.subarray(0, 33), delay, ...chunks, png.subarray(33)]);
    expect(await encode(insert())).toBeDefined();
    const animated = insert(chunk("acTL", Buffer.from("0000000200000000", "hex")));
    expect(await encode(animated)).toBeUndefined();
    expect(await encode(insert(chunk("fcTL", Buffer.alloc(26))))).toBeUndefined();
    expect(await encode(png.subarray(0, -1))).toBeUndefined();
    expect(await encode(png, "image/jpeg")).toBeUndefined();
    expect(await encode(png, "image/webp")).toBeUndefined();
    expect(await encode(png, "image/gif")).toBeUndefined();
    const corrupt = insert();
    corrupt[45] ^= 1;
    expect(await encode(corrupt)).toBeUndefined();
  });

  it("keeps EXIF orientation without resizing a JPEG and skips MPO", async () => {
    const jpeg = await sharp({ create }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const comment = Buffer.alloc(62002);
    comment.writeUInt16BE(0xfffe, 0);
    comment.writeUInt16BE(62000, 2);
    const source = Buffer.concat([
      jpeg.subarray(0, 2),
      ...Array<Buffer>(6).fill(comment),
      jpeg.subarray(2),
    ]);
    const webp = await encode(source, "image/jpeg");
    expect(webp).toBeDefined();
    expect(await sharp(webp!).metadata()).toMatchObject({
      width: 320,
      height: 460,
      format: "webp",
    });
    const mpo = Buffer.concat([
      source.subarray(0, 2),
      Buffer.from("ffe200064d504600", "hex"),
      source.subarray(2),
    ]);
    expect(await encode(mpo, "image/jpeg")).toBeUndefined();
    expect(await encode(Buffer.concat([source, jpeg]), "image/jpeg")).toBeUndefined();
    expect(await encode(jpeg, "image/jpeg")).toBeUndefined();
  });

  it("keeps the original when Q95 would inflate an already compressed JPEG", async () => {
    const jpeg = await sharp(randomBytes(960 * 960 * 3), {
      raw: { width: 960, height: 960, channels: 3 },
    })
      .jpeg({ quality: 65 })
      .toBuffer();
    expect(jpeg.length).toBeGreaterThan(350 * 1024);
    expect(await encode(jpeg, "image/jpeg")).toBeUndefined();
  });

  it("queues at most two descriptors, cancels waiting reads and never prefetches on overflow", async () => {
    const bytes = await sharp({ create }).png({ compressionLevel: 0 }).toBuffer();
    const path = join(dir, "image.png");
    writeFileSync(path, bytes);
    const file = await open(path, "r");
    try {
      const read = vi.spyOn(file, "read");
      const run = (controller = new AbortController()) =>
        encodeImagePreview(file, bytes.length, "image/png", controller.signal);
      const first = new AbortController(),
        waiting = new AbortController();
      const active = run(first);
      const cancelled = run(waiting);
      const queued = run();
      const bypass = run();
      expect(read).not.toHaveBeenCalled();
      waiting.abort();
      first.abort();
      await expect(bypass).resolves.toBeUndefined();
      await expect(cancelled).resolves.toBeUndefined();
      await expect(active).rejects.toMatchObject({ name: "AbortError" });
      expect(await queued).toBeDefined();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      await file.close();
    }
  });
});
