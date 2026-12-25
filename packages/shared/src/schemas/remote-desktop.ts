import { z } from "zod";
import { IdSchema } from "./id.js";
import { PreviewScopeSchema } from "./preview-scope.js";

export const REMOTE_DESKTOP_VERSIONS = [6] as const;
export type DesktopVersion = (typeof REMOTE_DESKTOP_VERSIONS)[number];
const platform = z.enum(["darwin", "win32"]);
const authMethod = z.enum(["access_password", "system_password"]);
export type RemoteDesktopPlatform = z.infer<typeof platform>;
export type RemoteDesktopAuthMethod = z.infer<typeof authMethod>;

export function desktopVersion(
  relayOrProxy: readonly number[] | undefined,
  client?: readonly number[],
): DesktopVersion | undefined {
  return REMOTE_DESKTOP_VERSIONS.find((v) => relayOrProxy?.includes(v) && client?.includes(v));
}
export function desktopChannelId(leaseId: string, displayGeneration: number) {
  return leaseId + "." + displayGeneration;
}

const unicodeInput = z.enum(["ready", "permission_required", "unavailable"]);
export type RemoteDesktopUnicodeInput = z.infer<typeof unicodeInput>;

// Typing is a bounded, single-line edit. Newlines and tabs must never turn
// into submit/navigation. Explicit clipboard pastes have a separate budget.
export function validDesktopTyping(text: string) {
  return text.length > 0 && text.length <= 512 && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(text);
}
export function needsUnicodeInput(text: string) {
  return /[^\x20-\x7e]/u.test(text);
}

const utf8 = new TextEncoder();
export function validDesktopText(s: string) {
  return (
    s.length > 0 &&
    s.length <= 16384 &&
    !s.includes("\0") &&
    !/\p{Cs}/u.test(s) &&
    utf8.encode(s).length <= 16384
  );
}
// The data channel framing version is independent of the desktop protocol.
export const REMOTE_DESKTOP_MEDIA_PREFIX = "remote-desktop-v1:";
export const REMOTE_DESKTOP_INPUT_PREFIX = "remote-desktop-input-v1:";
export const RemoteDesktopVersions = z.array(z.number().int().min(1).max(65535)).max(16);
const epoch = z.number().int().positive().safe();
const quality = z.enum(["auto", "hd", "balanced", "smooth"]);
const symbol = z.number().int().min(1).max(0xffff);
const username = z
  .string()
  .min(1)
  .max(255)
  .regex(/^\P{Cc}+$/u);

const wheelDelta = z
  .number()
  .int()
  .min(-24)
  .max(24)
  .refine((n) => n !== 0);
// The wire unit is always a signed CSS pixel. Only the viewer knows the
// browser's deltaMode. The pointer fallback counts RFB wheel pulses.
export const DESKTOP_SCROLL_LIMIT = 480;
const pixelDelta = z.number().int().min(-DESKTOP_SCROLL_LIMIT).max(DESKTOP_SCROLL_LIMIT);
const pointerPosition = {
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  buttons: z.number().int().min(0).max(7),
};
const input = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("key"), keysym: symbol, down: z.boolean() }),
  z.strictObject({ kind: z.literal("shortcut"), keys: z.array(symbol).min(1).max(5) }),
  z.strictObject({
    kind: z.literal("pointer"),
    ...pointerPosition,
    wheel: wheelDelta.optional(),
    wheelX: wheelDelta.optional(),
  }),
  z.strictObject({ kind: z.literal("scroll"), ...pointerPosition, dx: pixelDelta, dy: pixelDelta }),
  z.strictObject({ kind: z.literal("release") }),
  z.strictObject({
    kind: z.literal("text"),
    text: z
      .string()
      .min(1)
      .max(16384)
      .refine((s) => !s.includes("\0")),
    clipboard: z.boolean(),
    syncId: epoch.optional(),
  }),
]);

function validInput({ input: data }: { input: z.infer<typeof input> }) {
  if (data.kind === "scroll") return data.dx !== 0 || data.dy !== 0;
  if (data.kind !== "text") return true;
  return data.clipboard
    ? data.syncId !== undefined && validDesktopText(data.text)
    : data.syncId === undefined && validDesktopTyping(data.text);
}

export const RemoteDesktopDirectInputSchema = z
  .strictObject({
    displayGeneration: epoch,
    inputSeq: epoch,
    grantEpoch: epoch,
    input,
  })
  .refine(validInput);
const lease = { leaseId: IdSchema };
const display = z.strictObject({ displayGeneration: epoch, locked: z.boolean(), unicodeInput });
const displayId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const dimension = z.number().int().min(2).max(65535);
const monitor = z.strictObject({
  id: displayId.refine((id) => id !== "all"),
  label: z
    .string()
    .min(1)
    .max(64)
    .regex(/^\P{Cc}+$/u),
  width: dimension,
  height: dimension,
  primary: z.boolean(),
});
export type RemoteDesktopDisplay = z.infer<typeof monitor>;
const layout = { displays: z.array(monitor).max(8), activeDisplayId: displayId };
function validLayout({
  displays,
  activeDisplayId,
}: {
  displays: RemoteDesktopDisplay[];
  activeDisplayId: string;
}) {
  const ids = new Set(displays.map((d) => d.id));
  return (
    ids.size === displays.length &&
    displays.filter((d) => d.primary).length === (displays.length ? 1 : 0) &&
    (activeDisplayId === "all" || ids.has(activeDisplayId))
  );
}
export const RemoteDesktopDisplaysSchema = z.strictObject(layout).refine(validLayout);
export type RemoteDesktopDisplays = z.infer<typeof RemoteDesktopDisplaysSchema>;
const grantedDisplay = display.extend(layout).refine(validLayout);

const source = z.enum(["p2p", "relay"]);
const count = z.number().int().min(0).safe();
const receipt = { ...lease, displayGeneration: epoch, source, sequence: epoch };
export const RemoteDesktopFailure = z.enum([
  "unsupported",
  "platform_unsupported",
  "desktop_login_required",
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
  "permission_required",
  "timeout",
]);
export const RemoteDesktopActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("probe") }),
  z.strictObject({ kind: z.literal("cancel_auth") }),
  z
    .strictObject({
      kind: z.literal("auth"),
      method: authMethod,
      username: username.optional(),
      password: z
        .string()
        .min(1)
        .max(256)
        .refine((s) => !s.includes("\0")),
      quality,
    })
    .refine((a) => a.method !== "system_password" || !!a.username?.trim()),
  z.strictObject({
    kind: z.literal("relay"),
    ...lease,
    failedPeerId: IdSchema.optional(),
    displayGeneration: epoch,
  }),
  z.strictObject({
    kind: z.literal("background"),
    ...lease,
    revision: epoch,
    immediate: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal("foreground"),
    ...lease,
    revision: epoch,
    continuity: z
      .strictObject({
        displayGeneration: epoch,
        locked: z.boolean(),
        source,
        first: epoch,
        sequence: epoch,
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("select_display"),
    ...lease,
    displayId,
    displayGeneration: epoch,
    grantEpoch: epoch,
  }),
  z.strictObject({ kind: z.literal("display_ack"), ...receipt }),
  z.strictObject({
    kind: z.literal("feedback"),
    ...receipt,
    receivedBytes: count,
    receivedFrames: count,
    paintedFrames: count,
    queuedFrames: count.max(65535),
    rttMs: count.max(10000),
  }),
  z.strictObject({
    kind: z.literal("clipboard_sync"),
    ...lease,
    displayGeneration: epoch,
    grantEpoch: epoch,
    syncId: epoch,
    enabled: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("request_unicode_access"),
    ...lease,
    displayGeneration: epoch,
    grantEpoch: epoch,
  }),
  z
    .strictObject({ kind: z.literal("input"), ...lease, ...RemoteDesktopDirectInputSchema.shape })
    .refine(validInput),
  z.strictObject({ kind: z.literal("quality"), ...lease, quality }),
  ...(["claim", "disconnect", "resync", "ping"] as const).map((kind) =>
    z.strictObject({ kind: z.literal(kind), ...lease }),
  ),
]);
const grant = { controller: z.boolean(), grantEpoch: epoch };
export const RemoteDesktopResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("error"), code: RemoteDesktopFailure }),
  z
    .strictObject({
      kind: z.literal("probe"),
      platform,
      username,
      authMethods: z.array(authMethod).min(1).max(2),
      state: z.enum([
        "ready",
        "desktop_login_required",
        "setup_required",
        "missing_tools",
        "platform_unsupported",
        "unsupported_server",
      ]),
    })
    .refine(
      (p) =>
        new Set(p.authMethods).size === p.authMethods.length &&
        (p.platform === "win32" ||
          (p.authMethods.length === 1 && p.authMethods[0] === "system_password")),
    ),
  z.strictObject({
    kind: z.literal("authorized"),
    platform,
    desktopVersion: z.literal(REMOTE_DESKTOP_VERSIONS[0]),
    preciseScroll: z.literal(true).optional(),
    ...lease,
    ...grant,
    utf8: z.boolean(),
    resumable: z.boolean(),
    display: grantedDisplay,
  }),
  z.strictObject({ kind: z.literal("relay"), streamId: IdSchema, ticket: IdSchema }),
  z.strictObject({ kind: z.literal("ok") }),
]);
export const RemoteDesktopEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("held"), revision: epoch }),
  z
    .strictObject({ kind: z.literal("displays"), displayGeneration: epoch, ...layout })
    .refine(validLayout),
  z.strictObject({ kind: z.literal("display"), ...display.shape }),
  z.strictObject({ kind: z.literal("unicode_input"), displayGeneration: epoch, unicodeInput }),
  z.strictObject({
    kind: z.literal("clipboard_text"),
    displayGeneration: epoch,
    grantEpoch: epoch,
    syncId: epoch,
    text: z.string().max(16384).refine(validDesktopText),
  }),
  z.strictObject({ kind: z.literal("closed"), code: RemoteDesktopFailure }),
  z.strictObject({ kind: z.literal("control"), ...grant }),
  z.strictObject({ kind: z.literal("clipboard"), utf8: z.boolean() }),
  z.strictObject({
    kind: z.literal("size"),
    width: epoch,
    height: epoch,
    sourceWidth: epoch,
    sourceHeight: epoch,
    displayGeneration: epoch,
    activeDisplayId: displayId,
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
export function supportsDesktopInput(input: RemoteDesktopInput, preciseScroll?: boolean) {
  return input.kind !== "scroll" || preciseScroll === true;
}
export type RemoteDesktopDirectInput = z.infer<typeof RemoteDesktopDirectInputSchema>;
export type RemoteDesktopInputAck = z.infer<typeof RemoteDesktopInputAckSchema>;
export type RemoteDesktopAction = z.infer<typeof RemoteDesktopActionSchema>;
export type RemoteDesktopResult = z.infer<typeof RemoteDesktopResultSchema>;
export type RemoteDesktopEvent = z.infer<typeof RemoteDesktopEventSchema>;
export type RemoteDesktopErrorCode = z.infer<typeof RemoteDesktopFailure>;
export type RemoteDesktopQuality = z.infer<typeof quality>;
