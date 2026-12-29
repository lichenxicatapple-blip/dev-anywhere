import { z } from "zod";
import { IdSchema } from "./schemas/id.js";
import { RemoteDesktopVersions } from "./schemas/remote-desktop.js";
import type { ControlMessage } from "./index.js";

// These fields are the only part of a desktop operation the lease/flow-control
// state machine may observe. In particular, no input type, display labels, pixel
// dimensions, user name, credential or clipboard content is a routing field.
const epoch = z.number().int().positive().safe();
const lease = { leaseId: IdSchema };
const generation = { displayGeneration: epoch };
const display = { ...generation, locked: z.boolean() };
const grant = { controller: z.boolean(), grantEpoch: epoch };
const action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["auth", "cancel_auth", "probe"]) }),
  z.strictObject({
    kind: z.literal("relay"),
    ...lease,
    ...generation,
    failedPeerId: IdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("background"),
    ...lease,
    revision: epoch,
    immediate: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal("foreground"), ...lease, revision: epoch }),
  z.strictObject({
    kind: z.enum(["select_display", "request_unicode_access"]),
    ...lease,
    ...generation,
    grantEpoch: epoch,
  }),
  z.strictObject({
    kind: z.literal("input"),
    ...lease,
    ...generation,
    grantEpoch: epoch,
    clipboardSyncId: epoch.optional(),
  }),
  z.strictObject({
    kind: z.literal("clipboard_sync"),
    ...lease,
    ...generation,
    grantEpoch: epoch,
    syncId: epoch,
    enabled: z.boolean(),
  }),
  z.strictObject({ kind: z.enum(["feedback", "display_ack"]), ...lease, ...generation }),
  z.strictObject({ kind: z.enum(["quality", "claim", "disconnect", "resync", "ping"]), ...lease }),
]);
const result = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["probe", "ok", "error"]) }),
  z.strictObject({
    kind: z.literal("authorized"),
    ...lease,
    ...grant,
    display: z.strictObject(display),
  }),
]);
const event = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("held"), revision: epoch }),
  z.strictObject({ kind: z.enum(["displays", "size", "unicode_input"]), ...generation }),
  z.strictObject({ kind: z.literal("display"), ...display }),
  z.strictObject({
    kind: z.literal("clipboard_text"),
    ...generation,
    grantEpoch: epoch,
    syncId: epoch,
  }),
  z.strictObject({ kind: z.literal("control"), ...grant }),
  z.strictObject({ kind: z.enum(["closed", "clipboard"]) }),
]);

export const DesktopRouteSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("request"),
    requestId: IdSchema,
    remoteDesktopVersions: RemoteDesktopVersions.optional(),
    action,
  }),
  z.strictObject({ type: z.literal("result"), requestId: IdSchema, result }),
  z.strictObject({ type: z.literal("event"), ...lease, event }),
]);
export type DesktopRoute = z.infer<typeof DesktopRouteSchema>;
type Message = ControlMessage<
  "remote_desktop_request" | "remote_desktop_result" | "remote_desktop_event"
>;

export function desktopRoute(msg: Message): DesktopRoute {
  if (msg.type === "remote_desktop_request") {
    const { action: a, requestId, remoteDesktopVersions } = msg;
    const { kind } = a;
    const request = { type: "request" as const, requestId, remoteDesktopVersions };
    switch (kind) {
      case "auth":
      case "probe":
      case "cancel_auth":
        return { ...request, action: { kind } };
      case "input":
        return {
          ...request,
          action: {
            kind,
            leaseId: a.leaseId,
            displayGeneration: a.displayGeneration,
            grantEpoch: a.grantEpoch,
            clipboardSyncId:
              a.input.kind === "text" && a.input.clipboard ? a.input.syncId : undefined,
          },
        };
      case "foreground":
        return { ...request, action: { kind, leaseId: a.leaseId, revision: a.revision } };
      case "select_display":
      case "request_unicode_access":
        return {
          ...request,
          action: {
            kind,
            leaseId: a.leaseId,
            displayGeneration: a.displayGeneration,
            grantEpoch: a.grantEpoch,
          },
        };
      case "feedback":
      case "display_ack":
        return {
          ...request,
          action: { kind, leaseId: a.leaseId, displayGeneration: a.displayGeneration },
        };
      case "relay":
        return {
          ...request,
          action: {
            kind,
            leaseId: a.leaseId,
            displayGeneration: a.displayGeneration,
            failedPeerId: a.failedPeerId,
          },
        };
      case "background":
        return {
          ...request,
          action: { kind, leaseId: a.leaseId, revision: a.revision, immediate: a.immediate },
        };
      case "clipboard_sync":
        return {
          ...request,
          action: {
            kind,
            leaseId: a.leaseId,
            displayGeneration: a.displayGeneration,
            grantEpoch: a.grantEpoch,
            syncId: a.syncId,
            enabled: a.enabled,
          },
        };
      default:
        return { ...request, action: { kind, leaseId: a.leaseId } };
    }
  }
  if (msg.type === "remote_desktop_result") {
    const { result: r, requestId } = msg;
    if (r.kind === "relay") throw new Error("Only the Relay can grant a stream ticket");
    return {
      type: "result",
      requestId,
      result:
        r.kind === "authorized"
          ? {
              kind: r.kind,
              leaseId: r.leaseId,
              controller: r.controller,
              grantEpoch: r.grantEpoch,
              display: { displayGeneration: r.display.displayGeneration, locked: r.display.locked },
            }
          : { kind: r.kind },
    };
  }
  const { event: e, leaseId } = msg;
  const { kind } = e;
  const base = { type: "event" as const, leaseId };
  switch (kind) {
    case "held":
      return { ...base, event: { kind, revision: e.revision } };
    case "closed":
    case "clipboard":
      return { ...base, event: { kind } };
    case "display":
      return { ...base, event: { kind, displayGeneration: e.displayGeneration, locked: e.locked } };
    case "control":
      return { ...base, event: { kind, controller: e.controller, grantEpoch: e.grantEpoch } };
    case "clipboard_text":
      return {
        ...base,
        event: {
          kind,
          displayGeneration: e.displayGeneration,
          grantEpoch: e.grantEpoch,
          syncId: e.syncId,
        },
      };
    default:
      return { ...base, event: { kind, displayGeneration: e.displayGeneration } };
  }
}

export function verifyDesktopRoute(msg: Message, route: DesktopRoute | undefined) {
  if (
    !route ||
    JSON.stringify(DesktopRouteSchema.parse(desktopRoute(msg))) !== JSON.stringify(route)
  )
    throw new Error("E2EE desktop route mismatch");
}
