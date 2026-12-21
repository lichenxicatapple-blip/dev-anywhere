import { z } from "zod";
import { IdSchema } from "./id.js";
import { PreviewScopeSchema } from "./preview-scope.js";

export const REMOTE_DESKTOP_VERSION = 1;
export const REMOTE_DESKTOP_MEDIA_PREFIX = "remote-desktop-v1:";
export const REMOTE_DESKTOP_INPUT_PREFIX = "remote-desktop-input-v1:";
export const RemoteDesktopVersions = z.array(z.number().int().min(1).max(65535)).max(16);
const epoch = z.number().int().positive().safe();
const quality = z.enum(["auto", "smooth", "hd"]);
const symbol = z.number().int().min(1).max(0xffff);
const username = z
  .string()
  .min(1)
  .max(255)
  .regex(/^\P{Cc}+$/u);

/** A control character in a paste must never become a simulated key press. */
export function desktopTextMode(text: string, utf8: boolean) {
  if (Array.from(text).some((c) => c.codePointAt(0)! > 255))
    return utf8 ? "clipboard" : "unsupported";
  return text.length > 128 || /\p{Cc}/u.test(text) ? "clipboard" : "keys";
}
const input = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("key"), keysym: symbol, down: z.boolean() }),
  z.strictObject({ kind: z.literal("shortcut"), keys: z.array(symbol).min(1).max(5) }),
  z.strictObject({
    kind: z.literal("pointer"),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    buttons: z.number().int().min(0).max(7),
    wheel: z.union([z.literal(-1), z.literal(1)]).optional(),
  }),
  z.strictObject({ kind: z.literal("release") }),
  z.strictObject({
    kind: z.literal("text"),
    text: z
      .string()
      .min(1)
      .max(16384)
      .refine((s) => !s.includes("\0")),
    clipboard: z.boolean(),
  }),
]);

export const RemoteDesktopDirectInputSchema = z.strictObject({
  inputSeq: epoch,
  grantEpoch: epoch,
  input,
});
const lease = { leaseId: IdSchema };
export const RemoteDesktopFailure = z.enum([
  "unsupported",
  "platform_unsupported",
  "setup_required",
  "missing_tools",
  "compile_failed",
  "insecure",
  "unsupported_server",
  "auth_failed",
  "busy",
  "rate_limited",
  "locked",
  "disconnected",
  "encoder_unavailable",
  "frame_too_large",
  "protocol",
  "expired",
  "forbidden",
  "transport",
  "input_failed",
  "text_unsupported",
  "timeout",
]);
export const RemoteDesktopActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("probe") }),
  z.strictObject({ kind: z.literal("cancel_auth") }),
  z.strictObject({
    kind: z.literal("auth"),
    username,
    password: z
      .string()
      .min(1)
      .max(256)
      .refine((s) => !s.includes("\0")),
    quality,
  }),
  z.strictObject({ kind: z.literal("relay"), ...lease, failedPeerId: IdSchema.optional() }),
  z.strictObject({ kind: z.literal("input"), ...lease, ...RemoteDesktopDirectInputSchema.shape }),
  z.strictObject({ kind: z.literal("quality"), ...lease, quality }),
  ...(["pause", "resume", "claim", "disconnect", "resync", "ping"] as const).map((kind) =>
    z.strictObject({ kind: z.literal(kind), ...lease }),
  ),
]);
const grant = { controller: z.boolean(), grantEpoch: epoch };
export const RemoteDesktopResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("error"), code: RemoteDesktopFailure }),
  z.strictObject({
    kind: z.literal("probe"),
    username,
    state: z.enum([
      "ready",
      "setup_required",
      "missing_tools",
      "platform_unsupported",
      "unsupported_server",
    ]),
  }),
  z.strictObject({
    kind: z.literal("authorized"),
    ...lease,
    ...grant,
    utf8: z.boolean(),
    resumable: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("relay"), streamId: IdSchema, ticket: IdSchema }),
  z.strictObject({ kind: z.literal("ok") }),
]);
export const RemoteDesktopEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("closed"), code: RemoteDesktopFailure }),
  z.strictObject({ kind: z.literal("control"), ...grant }),
  z.strictObject({ kind: z.literal("clipboard"), utf8: z.boolean() }),
  z.strictObject({
    kind: z.literal("size"),
    width: epoch,
    height: epoch,
    sourceWidth: epoch,
    sourceHeight: epoch,
  }),
]);
export const RemoteDesktopInputAckSchema = z.strictObject({
  scope: PreviewScopeSchema,
  ...lease,
  inputSeq: epoch,
  grantEpoch: epoch,
  success: z.boolean(),
  code: RemoteDesktopFailure.optional(),
});

export type RemoteDesktopInput = z.infer<typeof input>;
export type RemoteDesktopDirectInput = z.infer<typeof RemoteDesktopDirectInputSchema>;
export type RemoteDesktopInputAck = z.infer<typeof RemoteDesktopInputAckSchema>;
export type RemoteDesktopAction = z.infer<typeof RemoteDesktopActionSchema>;
export type RemoteDesktopResult = z.infer<typeof RemoteDesktopResultSchema>;
export type RemoteDesktopEvent = z.infer<typeof RemoteDesktopEventSchema>;
export type RemoteDesktopErrorCode = z.infer<typeof RemoteDesktopFailure>;
export type RemoteDesktopQuality = z.infer<typeof quality>;
