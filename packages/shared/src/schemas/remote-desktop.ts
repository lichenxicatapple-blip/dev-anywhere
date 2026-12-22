import { z } from "zod";
import { IdSchema } from "./id.js";
import { PreviewScopeSchema } from "./preview-scope.js";

export const REMOTE_DESKTOP_VERSIONS = [1, 2, 3, 4, 5] as const;
export type DesktopVersion = (typeof REMOTE_DESKTOP_VERSIONS)[number];

// A v1 request has no advertisement. Only send extensions after the current
// Relay and the current Proxy have both advertised the requested version.
export function desktopVersion(
  relayOrProxy: readonly number[] | undefined,
  client: readonly number[] = [1],
) {
  return REMOTE_DESKTOP_VERSIONS.filter((v) => relayOrProxy?.includes(v) && client.includes(v)).at(
    -1,
  );
}
export function desktopChannelId(leaseId: string, displayGeneration?: number) {
  return displayGeneration === undefined ? leaseId : leaseId + "." + displayGeneration;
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

/** Legacy v1 only. v2 never infers a paste from the contents of an edit. */
export function desktopTextMode(text: string, utf8: boolean) {
  if (Array.from(text).some((c) => c.codePointAt(0)! > 255))
    return utf8 ? "clipboard" : "unsupported";
  return text.length > 128 || /\p{Cc}/u.test(text) ? "clipboard" : "keys";
}
const wheelDelta = z
  .number()
  .int()
  .min(-24)
  .max(24)
  .refine((n) => n !== 0);
// The v5 wire unit is always a signed CSS pixel. Only the viewer knows the
// browser's deltaMode. Legacy pointer.wheel remains a count of RFB pulses.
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

function validInput({
  input: data,
  displayGeneration,
}: {
  input: z.infer<typeof input>;
  displayGeneration?: number;
}) {
  if (data.kind === "scroll")
    return displayGeneration !== undefined && (data.dx !== 0 || data.dy !== 0);
  if (data.kind !== "text") return true;
  if (displayGeneration === undefined) return data.syncId === undefined;
  return data.clipboard
    ? data.syncId !== undefined && validDesktopText(data.text)
    : data.syncId === undefined && validDesktopTyping(data.text);
}

export const RemoteDesktopDirectInputSchema = z
  .strictObject({
    displayGeneration: epoch.optional(),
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
const grantedDisplay = display
  .extend({
    displays: layout.displays.optional(),
    activeDisplayId: displayId.optional(),
  })
  .refine(({ displays, activeDisplayId }) =>
    displays === undefined
      ? activeDisplayId === undefined
      : activeDisplayId !== undefined && validLayout({ displays, activeDisplayId }),
  );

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
  z.strictObject({
    kind: z.literal("relay"),
    ...lease,
    failedPeerId: IdSchema.optional(),
    displayGeneration: epoch.optional(),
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
      "desktop_login_required",
      "setup_required",
      "missing_tools",
      "platform_unsupported",
      "unsupported_server",
    ]),
  }),
  z
    .strictObject({
      kind: z.literal("authorized"),
      desktopVersion: z.literal([3, 4, 5]).optional(),
      preciseScroll: z.literal(true).optional(),
      ...lease,
      ...grant,
      utf8: z.boolean(),
      resumable: z.boolean(),
      display: grantedDisplay.optional(),
    })
    .refine((g) => !g.preciseScroll || (g.desktopVersion === 5 && !!g.display)),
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
  z
    .strictObject({
      kind: z.literal("size"),
      width: epoch,
      height: epoch,
      sourceWidth: epoch,
      sourceHeight: epoch,
      displayGeneration: epoch.optional(),
      activeDisplayId: displayId.optional(),
    })
    .refine(
      (size) => (size.displayGeneration === undefined) === (size.activeDisplayId === undefined),
    ),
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
export function usesDesktopV4Input(data: RemoteDesktopInput) {
  return (
    data.kind === "pointer" &&
    (data.wheelX !== undefined || (data.wheel !== undefined && Math.abs(data.wheel) > 1))
  );
}
export function supportsDesktopInput(
  input: RemoteDesktopInput,
  version: DesktopVersion,
  preciseScroll?: boolean,
) {
  if (input.kind === "scroll") return version >= 5 && preciseScroll === true;
  return version >= 4 || !usesDesktopV4Input(input);
}
export type RemoteDesktopDirectInput = z.infer<typeof RemoteDesktopDirectInputSchema>;
export type RemoteDesktopInputAck = z.infer<typeof RemoteDesktopInputAckSchema>;
export type RemoteDesktopAction = z.infer<typeof RemoteDesktopActionSchema>;
export type RemoteDesktopResult = z.infer<typeof RemoteDesktopResultSchema>;
export type RemoteDesktopEvent = z.infer<typeof RemoteDesktopEventSchema>;
export type RemoteDesktopErrorCode = z.infer<typeof RemoteDesktopFailure>;
export type RemoteDesktopQuality = z.infer<typeof quality>;
