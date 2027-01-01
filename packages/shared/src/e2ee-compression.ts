import { RELAY_JSON_MESSAGE_MAX_BYTES } from "./constants/wire-limits.js";

export const E2EE_DEFLATE_MAGIC = 0x00;
export const E2EE_DEFLATE_RAW_CODEC = 0x01;
export const E2EE_DEFLATE_HEADER_BYTES = 6;
export const E2EE_DEFLATE_THRESHOLD_BYTES = 2 * 1024;

// Non-strict request messages that every client sends over E2EE (including before
// the first PTY snapshot or history fetch). Old Proxies strip unknown fields.
export const E2EE_DEFLATE_NEGOTIATION_TYPES = new Set([
  "agent_status_request",
  "session_subscribe",
  "session_resources_request",
  "session_messages_request",
]);

let cachedSupport: boolean | undefined;

export function supportsE2eeDeflateRaw(): boolean {
  if (cachedSupport !== undefined) return cachedSupport;
  if (typeof CompressionStream !== "function" || typeof DecompressionStream !== "function") {
    cachedSupport = false;
    return false;
  }
  try {
    new CompressionStream("deflate-raw");
    new DecompressionStream("deflate-raw");
    cachedSupport = true;
  } catch {
    cachedSupport = false;
  }
  return cachedSupport;
}

export function isCompressedE2eeJson(bytes: Uint8Array): boolean {
  return bytes.length >= 1 && bytes[0] === E2EE_DEFLATE_MAGIC;
}

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(bytes);
}

async function runTransform(
  transform: TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>,
  input: Uint8Array,
  maxOutputBytes: number,
  exactOutputBytes?: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();
  let aborted = false;

  const writePromise = (async () => {
    try {
      await writer.write(toArrayBufferView(input));
      await writer.close();
    } catch (error) {
      if (!aborted) throw error;
    }
  })();

  const readPromise = (async (): Promise<Uint8Array<ArrayBuffer> | null> => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxOutputBytes || (exactOutputBytes !== undefined && total > exactOutputBytes)) {
        aborted = true;
        await Promise.allSettled([
          reader.cancel("E2EE payload limit exceeded"),
          writer.abort("E2EE payload limit exceeded"),
        ]);
        return null;
      }
      chunks.push(value);
    }
    if (exactOutputBytes !== undefined && total !== exactOutputBytes) {
      throw new Error("E2EE decompressed length mismatch");
    }
    return concatChunks(chunks, total);
  })();

  const [output] = await Promise.all([readPromise, writePromise]);
  return output;
}

/**
 * Compresses JSON plaintext before AES-GCM encryption when compression saves space.
 * Returns null when compression is unsupported, below threshold, or does not shrink the frame.
 * Frame format inside E2EE kind=0 plaintext:
 *   [0x00][0x01 deflate-raw][rawLength u32be][deflate-raw payload]
 */
export async function compressE2eeJson(
  bytes: Uint8Array,
  maxBytes = RELAY_JSON_MESSAGE_MAX_BYTES,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!supportsE2eeDeflateRaw()) return null;
  if (bytes.byteLength < E2EE_DEFLATE_THRESHOLD_BYTES || bytes.byteLength > maxBytes) return null;
  const maxCompressedBytes = bytes.byteLength - E2EE_DEFLATE_HEADER_BYTES - 1;
  if (maxCompressedBytes < 1) return null;
  const compressed = await runTransform(
    new CompressionStream("deflate-raw"),
    bytes,
    maxCompressedBytes,
  );
  if (!compressed || compressed.byteLength + E2EE_DEFLATE_HEADER_BYTES >= bytes.byteLength) {
    return null;
  }
  const packed = new Uint8Array(new ArrayBuffer(E2EE_DEFLATE_HEADER_BYTES + compressed.byteLength));
  packed[0] = E2EE_DEFLATE_MAGIC;
  packed[1] = E2EE_DEFLATE_RAW_CODEC;
  new DataView(packed.buffer).setUint32(2, bytes.byteLength, false);
  packed.set(compressed, E2EE_DEFLATE_HEADER_BYTES);
  return packed;
}

export async function decompressE2eeJson(
  bytes: Uint8Array,
  maxBytes = RELAY_JSON_MESSAGE_MAX_BYTES,
): Promise<Uint8Array<ArrayBuffer>> {
  if (bytes.byteLength <= E2EE_DEFLATE_HEADER_BYTES) {
    throw new Error("Truncated compressed E2EE frame");
  }
  if (bytes[0] !== E2EE_DEFLATE_MAGIC || bytes[1] !== E2EE_DEFLATE_RAW_CODEC) {
    throw new Error("Unsupported compressed E2EE codec");
  }
  if (!supportsE2eeDeflateRaw()) {
    throw new Error("Compressed E2EE frames unsupported");
  }
  const rawLength = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    E2EE_DEFLATE_HEADER_BYTES,
  ).getUint32(2, false);
  if (rawLength < 1 || rawLength > maxBytes) {
    throw new Error("Invalid compressed E2EE payload size");
  }
  const inflated = await runTransform(
    new DecompressionStream("deflate-raw"),
    bytes.subarray(E2EE_DEFLATE_HEADER_BYTES),
    maxBytes,
    rawLength,
  );
  if (!inflated) {
    throw new Error("Compressed E2EE payload exceeded limit");
  }
  return inflated;
}
