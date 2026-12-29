import { z } from "zod";
import { FileUploadSchema } from "./file-peer.js";
import { IdSchema } from "./schemas/id.js";

// The entire record, including the file metadata and offset, is the plaintext
// of one c2pBinary AEAD operation. One outstanding chunk per upload bounds
// buffering and lets interactive controls interleave with large pastes.
export const CLIPBOARD_CHUNK_BYTES = 256 * 1024;
const ClipboardRequestSchema = FileUploadSchema.extend({
  sessionId: IdSchema,
  requestId: IdSchema,
  offset: z.number().int().nonnegative().safe(),
  action: z.enum(["append", "finish", "discard"]),
}).strict();
export type ClipboardRequest = z.infer<typeof ClipboardRequestSchema>;

function check(request: ClipboardRequest, length: number) {
  if (
    request.offset > request.size ||
    length > CLIPBOARD_CHUNK_BYTES ||
    length > request.size - request.offset ||
    (request.action === "append") !== length > 0 ||
    (request.action === "finish" && request.offset !== request.size)
  )
    throw new Error("Invalid clipboard chunk");
}
export function encodeClipboardChunk(request: ClipboardRequest, data = new Uint8Array(0)) {
  const header = new TextEncoder().encode(JSON.stringify(ClipboardRequestSchema.parse(request)));
  check(request, data.length);
  if (header.length > 65535) throw new Error("Clipboard header too large");
  const body = new Uint8Array(2 + header.length + data.length);
  new DataView(body.buffer).setUint16(0, header.length);
  body.set(header, 2);
  body.set(data, 2 + header.length);
  return body;
}
export function decodeClipboardChunk(body: Uint8Array) {
  const length = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint16(0);
  if (length + 2 > body.length) throw new Error("Truncated clipboard header");
  const request = ClipboardRequestSchema.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(2, 2 + length))),
  );
  const data = body.subarray(2 + length);
  check(request, data.length);
  return { request, data };
}
