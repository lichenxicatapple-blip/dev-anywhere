import { z } from "zod";
import { IdSchema } from "./id.js";

const publicKey = z.string().regex(/^[A-Za-z0-9_-]{59}$/u);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/u);
export const E2eeDeviceSchema = z.strictObject({
  deviceId: IdSchema,
  ed25519PublicKey: publicKey,
  x25519PublicKey: publicKey,
  authEpoch: z.number().int().positive().safe(),
});

// The Relay creates binding IDs. Bound their wire representation independently
// of user-supplied request IDs (which may include arbitrary Unicode).
export const BindingIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
export const E2eeSelectionSchema = z.object({
  e2eeRequired: z.literal(true),
  networkId: IdSchema,
  proxyId: IdSchema,
  bindingId: BindingIdSchema,
  clientDeviceId: IdSchema,
  peerDevice: E2eeDeviceSchema,
});

const context = {
  networkId: IdSchema,
  proxyId: IdSchema,
  bindingId: BindingIdSchema,
  clientDeviceId: IdSchema,
  proxyDeviceId: IdSchema,
};
export const E2eeInitSchema = z.strictObject({
  type: z.literal("e2ee_init"),
  ...context,
  clientEphemeralX25519: publicKey,
  signature,
});
// Only Relay can attach a client identity to an init. Never use peer keys
// supplied by the initiating browser.
export const E2eeVerifiedInitSchema = E2eeInitSchema.extend({
  e2eeRequired: z.literal(true),
  clientId: IdSchema,
  peerDevice: E2eeDeviceSchema,
});
export const E2eeAckSchema = z.strictObject({
  type: z.literal("e2ee_ack"),
  ...context,
  clientEphemeralX25519: publicKey,
  proxyEphemeralX25519: publicKey,
  signature,
});
export const E2eeCloseSchema = z.strictObject({
  type: z.literal("e2ee_close"),
  bindingId: BindingIdSchema,
  proxyId: IdSchema,
});

export type E2eeDevice = z.infer<typeof E2eeDeviceSchema>;
export type E2eeSelection = z.infer<typeof E2eeSelectionSchema>;
export type E2eeInit = z.infer<typeof E2eeInitSchema>;
export type E2eeVerifiedInit = z.infer<typeof E2eeVerifiedInitSchema>;
export type E2eeAck = z.infer<typeof E2eeAckSchema>;
