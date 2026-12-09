import { z } from "zod";
import { IdSchema } from "./id.js";

export const DelegationTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(32 * 1024)
  // Tabs and line breaks are text. Other control bytes must never become terminal input.
  // eslint-disable-next-line no-control-regex
  .refine((text) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text));

export const DelegationStatusSchema = z.enum([
  "delivered",
  "session_missing",
  "proxy_offline",
  "target_unavailable",
  "delivery_unknown",
]);

export const DelegationResultSchema = z.object({
  targetSessionId: IdSchema,
  status: DelegationStatusSchema,
  messageId: IdSchema.optional(),
});
export type DelegationResult = z.infer<typeof DelegationResultSchema>;
