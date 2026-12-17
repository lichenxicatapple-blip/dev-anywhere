import { z } from "zod";
import { ControlErrorCode } from "./constants/control-errors.js";
import { RemoteFileDirectRangeSchema } from "./remote-file-range.js";
import { IdSchema } from "./schemas/id.js";

export const FILE_PEER_STUN_SERVERS = [
  "stun:stun.chat.bilibili.com:3478",
  "stun:stun.douyucdn.cn:18000",
  "stun:stun.cloudflare.com:3478",
] as const;
export const FILE_PEER_LEASE_MS = 30_000;
export const FILE_PEER_SETUP_MS = 7_000;
export const MAX_ICE_CANDIDATES = 64;

// All peer connections carry a single SCTP m-line. Null ends this generation.
export const FileIceCandidateSchema = z
  .object({
    candidate: z
      .string()
      .min(1)
      .max(2048)
      .regex(/^candidate:[^\r\n]+$/u),
    sdpMid: z.string().min(1).max(64),
  })
  .nullable();
export type FileIceCandidate = z.infer<typeof FileIceCandidateSchema>;

/** One queue per negotiation, including the interval before the offer has arrived. */
export class RemoteIceCandidates {
  readonly counts = { host: 0, srflx: 0, prflx: 0 };
  private readonly seen = new Set<string>();
  private readonly pending: FileIceCandidate[] = [];
  private ended = false;
  private apply?: (candidate: FileIceCandidate) => void;

  add(value: FileIceCandidate): void {
    if (this.ended) return;
    if (value) {
      if (this.seen.has(value.candidate) || this.seen.size >= MAX_ICE_CANDIDATES) return;
      this.seen.add(value.candidate);
      const type = /\btyp\s+(host|srflx|prflx)\b/i.exec(value.candidate)?.[1]?.toLowerCase();
      if (type === "host" || type === "srflx" || type === "prflx") this.counts[type]++;
    } else {
      this.ended = true;
    }
    if (this.apply) this.apply(value);
    else this.pending.push(value);
  }

  activate(apply: (candidate: FileIceCandidate) => void): void {
    this.apply = apply;
    for (const candidate of this.pending.splice(0)) apply(candidate);
  }
}

const bytes = z.number().int().nonnegative().safe();
// Only version-pinned inline reads can request an alternative representation.
export function canPreviewImageAsWebp(mimeType: string | undefined, size: number): boolean {
  return (
    (mimeType === "image/png" || mimeType === "image/jpeg") &&
    size > 350 * 1024 &&
    size <= 32 * 1024 * 1024
  );
}

export function isUsefulImagePreview(originalBytes: number, previewBytes: number): boolean {
  return (
    Number.isSafeInteger(previewBytes) &&
    previewBytes > 0 &&
    previewBytes <= 8 * 1024 * 1024 &&
    previewBytes <= originalBytes * 0.8
  );
}

export const FileVersionSchema = z.object({ size: bytes, mtimeMs: z.number().finite() });
export type FileVersion = z.infer<typeof FileVersionSchema>;

export const FileUploadSchema = z.object({
  uploadId: z.string().uuid(),
  kind: z.enum(["clipboard_image", "file"]),
  fileName: z.string().max(4096).optional(),
  mimeType: z.string().min(1).max(512),
  size: bytes,
});
export type FileUpload = z.infer<typeof FileUploadSchema>;

const requestId = IdSchema;
const session = { requestId, sessionId: IdSchema };
const path = z.string().min(1).max(16384);
const transfer = z.discriminatedUnion("direction", [
  FileUploadSchema.extend({ direction: z.literal("upload") }),
  z.object({
    direction: z.literal("download"),
    path,
    version: FileVersionSchema,
    range: RemoteFileDirectRangeSchema.optional(),
  }),
]);
export type DirectTransfer = z.infer<typeof transfer>;

// Only the authenticated peer supplies scope and client identity. A file request
// on that peer cannot select a different binding or a different user.
export const FilePeerRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping"), requestId }),
  z.object({ type: z.literal("metadata"), ...session, path }),
  z.object({ type: z.literal("open"), ...session, transfer }),
  z.object({ type: z.literal("discard"), ...session, upload: FileUploadSchema }),
]);
export type FilePeerRequest = z.infer<typeof FilePeerRequestSchema>;
export const FilePeerResponseSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pong"), requestId }),
  z.object({
    type: z.literal("metadata"),
    requestId,
    path,
    version: FileVersionSchema,
    mimeType: z.string(),
  }),
  z.object({ type: z.literal("opened"), requestId, channelId: IdSchema }),
  z.object({ type: z.literal("discarded"), requestId }),
  z.object({
    type: z.literal("error"),
    requestId,
    error: z.string().max(4096),
    errorCode: z.nativeEnum(ControlErrorCode).optional(),
  }),
]);
export type FilePeerResponse = z.infer<typeof FilePeerResponseSchema>;
