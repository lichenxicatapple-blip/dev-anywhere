import type { Socket } from "node:net";
import { z } from "zod";
import {
  IdSchema,
  DevicePreviewDirectInputSchema,
  DevicePreviewInputAckSchema,
  PreviewScopeSchema,
  RelayControlSchema,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { LineBuffer } from "./line-buffer.js";

// Independent of the npm version: compatible Serve upgrades reconnect to the same runtime.
export const PREVIEW_WORKER_PROTOCOL_VERSION = 2;

const requestTypes = [
  "preview_capability_request",
  "preview_static_inspect_request",
  "preview_create_request",
  "preview_list_request",
  "preview_rename_request",
  "preview_reconnect_request",
  "preview_close_request",
  "device_preview_capability_request",
  "device_preview_targets_request",
  "device_preview_create_request",
  "device_preview_list_request",
  "device_preview_rename_request",
  "device_preview_reconnect_request",
  "device_preview_close_request",
  "device_preview_shutdown_request",
  "device_preview_stream_start",
  "device_preview_stream_stop",
  "device_preview_input_revoke",
  "device_preview_input_grant",
  "device_preview_input_release",
  "device_preview_direct_attach",
  "device_preview_direct_detach",
  "device_preview_quality",
  "device_preview_input",
] as const;
export type PreviewControlRequest = Extract<
  RelayControlMessage,
  { type: (typeof requestTypes)[number] }
>;
const requests = new Set<string>(requestTypes);
export function isPreviewControlRequest(
  message: RelayControlMessage,
): message is PreviewControlRequest {
  return requests.has(message.type);
}

export const PreviewWorkerRelaySchema = z.object({
  relayUrl: z.string().min(1),
  supportsDirectPreview: z.boolean().optional(),
  proxyId: z.string().min(1),
  deviceAuth: z.boolean().optional(),
  connectionId: z.string().min(1).nullable(),
});
export type PreviewWorkerRelay = z.infer<typeof PreviewWorkerRelaySchema>;

const directIdentity = {
  connectionId: IdSchema,
  leaseId: IdSchema,
  clientId: IdSchema,
  scope: PreviewScopeSchema,
  peerId: IdSchema,
};
// Keep the complete relay union out of the generated IPC schema declaration.
// Both directions still run the shared validator and their original filters.
const requestMessage: z.ZodType<PreviewControlRequest> =
  RelayControlSchema.refine(isPreviewControlRequest);
const eventMessage: z.ZodType<RelayControlMessage> = RelayControlSchema.refine(
  (message) =>
    !isPreviewControlRequest(message) &&
    (message.type.startsWith("preview_") || message.type.startsWith("device_preview_")),
);

export const PreviewWorkerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("serve_preview_media_ack"),
    sequence: z.number().int().min(0).max(0xffffffff),
  }),
  z.object({
    type: z.literal("serve_preview_media_progress"),
    receivedBytes: z.number().int().positive().safe(),
  }),
  z.object({
    type: z.literal("serve_preview_media_resync"),
    sequence: z.number().int().min(0).max(0xffffffff),
  }),
  z
    .object({
      type: z.literal("serve_preview_media"),
      ...directIdentity,
    })
    .strict(),
  z.object({ type: z.literal("serve_preview_input"), ...directIdentity }).strict(),
  z
    .object({ type: z.literal("serve_preview_input_event"), event: DevicePreviewDirectInputSchema })
    .strict(),
  z
    .object({ type: z.literal("preview_worker_input_ack"), ack: DevicePreviewInputAckSchema })
    .strict(),
  z.object({
    type: z.literal("serve_preview_hello"),
    protocolVersion: z.number().int(),
    profile: z.string(),
  }),
  z.object({
    type: z.literal("preview_worker_hello"),
    protocolVersion: z.number().int(),
    profile: z.string(),
    pid: z.number().int().positive(),
  }),
  z.object({ type: z.literal("preview_worker_configure"), relay: PreviewWorkerRelaySchema }),
  z.object({
    type: z.literal("preview_worker_request"),
    message: requestMessage,
  }),
  z.object({
    type: z.literal("preview_worker_event"),
    message: eventMessage,
  }),
  z.object({ type: z.literal("preview_worker_error"), error: z.string() }),
]);
export type PreviewWorkerMessage = z.infer<typeof PreviewWorkerMessageSchema>;
export type DirectPreviewChannel = Omit<
  Extract<PreviewWorkerMessage, { type: "serve_preview_input" | "serve_preview_media" }>,
  "connectionId"
>;
export type PreviewMediaFeedback = Extract<
  PreviewWorkerMessage,
  {
    type: "serve_preview_media_ack" | "serve_preview_media_progress" | "serve_preview_media_resync";
  }
>;

export function writePreviewWorkerMessage(socket: Socket, message: PreviewWorkerMessage): void {
  socket.write(`${JSON.stringify(message)}\n`);
}

export function readPreviewWorkerMessages(
  socket: Socket,
  onMessage: (message: PreviewWorkerMessage) => void,
  onError: (error: Error) => void,
): void {
  const lines = new LineBuffer();
  socket.pipe(lines);
  lines.on("data", (line: Buffer) => {
    if (socket.destroyed) return;
    try {
      onMessage(PreviewWorkerMessageSchema.parse(JSON.parse(line.toString())));
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
      socket.destroy();
    }
  });
  socket.once("close", () => {
    socket.unpipe(lines);
    lines.destroy();
  });
}
