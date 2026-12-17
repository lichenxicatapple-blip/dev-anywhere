import type { FileHandle } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { canPreviewImageAsWebp, isUsefulImagePreview } from "@dev-anywhere/shared";

type SharpFactory = typeof import("sharp");
let sharpPromise: Promise<SharpFactory> | undefined;

function loadSharp(): Promise<SharpFactory> {
  if (!sharpPromise) {
    sharpPromise = import("sharp").then(
      (mod) => mod.default,
      (error) => {
        sharpPromise = undefined;
        throw error;
      },
    );
  }
  return sharpPromise;
}

const MAX_PIXELS = 16 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const MPF = Buffer.from("MPF\0");

// libpng exposes only the default image of an APNG to sharp. Validate chunk
// boundaries (including the end) rather than searching compressed pixel data.
function staticPng(data: Buffer): boolean {
  if (!data.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let offset = 8;
  let pixels = false;
  let afterPixels = false;
  for (let count = 0; count < 8192 && offset + 12 <= data.length; count++) {
    const length = data.readUInt32BE(offset);
    const end = offset + length + 8;
    if (end + 4 > data.length) return false;
    const type = data.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL" || type === "fcTL" || type === "fdAT") return false;
    if (!/^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(type)) return false;
    if (crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) return false;
    if ((count === 0) !== (type === "IHDR") || (type === "IHDR" && length !== 13)) return false;
    offset = end + 4;
    if (type === "IEND") return pixels && !length && offset === data.length;
    if (type === "IDAT") {
      if (afterPixels) return false;
      pixels = true;
    } else {
      if (pixels) afterPixels = true;
      if (/^[A-Z]/.test(type) && type !== "IHDR" && (type !== "PLTE" || pixels)) return false;
    }
  }
  return false;
}

function singleJpeg(data: Buffer): boolean {
  if (data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9)
    return false;
  // MPO and JPEG gain maps use an APP2 MPF directory before the scan.
  let offset = 2;
  let frame = false;
  while (offset + 4 <= data.length) {
    if (data[offset++] !== 0xff) return false;
    while (data[offset] === 0xff) offset++;
    if (offset + 3 > data.length) return false;
    const marker = data[offset++]!;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) return false;
    if (marker === 0xe2 && data.subarray(offset + 2, offset + 6).equals(MPF)) return false;
    if (marker === 0xda)
      return frame && data.indexOf(Buffer.from([0xff, 0xd9]), offset + length) === data.length - 2;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) frame = true;
    offset += length;
  }
  return false;
}

// The encoder is shared across all file channels in this process. Queue only
// descriptors, never source buffers. A full queue immediately serves originals.
let busy = false;
const waiting = new Set<() => void>();
function acquire(signal: AbortSignal): boolean | Promise<boolean> {
  if (!busy) {
    busy = true;
    return true;
  }
  if (waiting.size >= 2) return false;
  return new Promise((resolve) => {
    function cancel() {
      waiting.delete(start);
      resolve(false);
    }
    function start() {
      waiting.delete(start);
      signal.removeEventListener("abort", cancel);
      resolve(true);
    }
    waiting.add(start);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export async function encodeImagePreview(
  file: FileHandle,
  size: number,
  mimeType: string,
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  signal.throwIfAborted();
  if (!canPreviewImageAsWebp(mimeType, size) || !(await acquire(signal))) return;
  try {
    signal.throwIfAborted();
    const data = Buffer.allocUnsafe(size);
    for (let offset = 0; offset < size; ) {
      const { bytesRead } = await file.read(
        data,
        offset,
        Math.min(size - offset, 256 * 1024),
        offset,
      );
      signal.throwIfAborted();
      if (!bytesRead) return;
      offset += bytesRead;
    }
    if (!(mimeType === "image/png" ? staticPng(data) : singleJpeg(data))) return;
    try {
      const sharp = await loadSharp();
      signal.throwIfAborted();
      const image = sharp(data, { limitInputPixels: MAX_PIXELS, failOn: "warning" });
      const meta = await image.metadata();
      signal.throwIfAborted();
      if (
        (meta.pages ?? 1) !== 1 ||
        meta.space === "cmyk" ||
        meta.width > 16383 ||
        meta.height > 16383 ||
        meta.depth !== "uchar"
      )
        return;
      const preview = await image
        .autoOrient()
        .keepIccProfile()
        .webp({ quality: 95, smartSubsample: true, alphaQuality: 100 })
        .timeout({ seconds: 4 })
        .toBuffer();
      signal.throwIfAborted();
      if (isUsefulImagePreview(size, preview.length)) return preview;
    } catch {
      // Decoding/encoding is optional. Never downgrade cancellation into a read.
      signal.throwIfAborted();
    }
  } finally {
    // A cancelled native operation still owns the slot until libvips returns.
    const next = waiting.values().next().value;
    if (next) next();
    else busy = false;
  }
}
