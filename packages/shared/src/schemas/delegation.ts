import { z } from "zod";
import { IdSchema } from "./id.js";

// Delegation uses an independent stream namespace on the shared /proxy-files socket.
export const DELEGATION_CHUNK_BYTES = 64 * 1024;
export const DELEGATION_ACK_BYTES = 256 * 1024;
export const DELEGATION_WINDOW_BYTES = 1024 * 1024;
export const DELEGATION_IDLE_MS = 30_000;
export const DELEGATION_STREAM_PREFIX = "delegate:";
export const DelegationStreamIdSchema = z.string().regex(/^delegate:[0-9a-f-]{36}$/u);
export const DelegationModeSchema = z.enum(["collaborative", "directive"]);
export type DelegationMode = z.infer<typeof DelegationModeSchema>;

export const DelegationTextSchema = z
  .string()
  .max(32 * 1024)
  // Tabs and line breaks are text. Other control bytes must never become terminal input.
  // eslint-disable-next-line no-control-regex
  .refine((text) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text))
  .transform((text) => text.trim());

export const DelegationFileSchema = z
  .object({
    fileName: z
      .string()
      .min(1)
      .max(240)
      .regex(/^[\p{L}\p{N}._-]+$/u),
    size: z.number().int().nonnegative().safe(),
    mtimeMs: z.number().finite(),
  })
  .strict();
export type DelegationFile = z.infer<typeof DelegationFileSchema>;

export const DelegationStatusSchema = z.enum([
  "delivered",
  "session_missing",
  "proxy_offline",
  "target_unavailable",
  "transfer_failed",
  "delivery_unknown",
]);

export const DelegationResultSchema = z.object({
  targetSessionId: IdSchema,
  status: DelegationStatusSchema,
  messageId: IdSchema.optional(),
});
export type DelegationResult = z.infer<typeof DelegationResultSchema>;
