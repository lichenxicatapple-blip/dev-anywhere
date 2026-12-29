import { IdSchema, proxyTicketText } from "@dev-anywhere/shared";
import { z } from "zod";
import { InvalidIdentity, relayTarget, signText, type DeviceIdentity } from "./device-identity.js";

export class RelayAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Relay HTTP ${status} (${code})`);
  }
}

export async function authPost<T>(
  base: string,
  path: string,
  body: object,
  schema: z.ZodType<T>,
  options: { signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<T> {
  const response = await fetch(base + "/api" + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify(body),
    signal: options.signal ?? AbortSignal.timeout(10_000),
    redirect: "error",
    cache: "no-store",
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/u) }).safeParse(data);
    throw new RelayAuthError(
      response.status,
      parsed.success ? parsed.data.error : "unexpected_response",
    );
  }
  const result = schema.safeParse(data);
  if (!result.success) throw new Error("Invalid Relay response to " + path);
  return result.data;
}

export const challengeSchema = z.object({
  challengeId: IdSchema,
  networkId: IdSchema,
  nonce: IdSchema,
  expiresAt: z.number().int(),
});
const ticketSchema = z.object({
  ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  proxyId: IdSchema,
  deviceId: IdSchema,
  authEpoch: z.number().int().positive(),
  expiresAt: z.number().int(),
});

export function authBlocked(error: unknown): boolean {
  return (
    error instanceof InvalidIdentity ||
    (error instanceof RelayAuthError &&
      ["device_revoked", "unknown_device", "invalid_device_signature"].includes(error.code))
  );
}

export async function requestProxyTicket(
  identity: DeviceIdentity,
  signal = AbortSignal.timeout(10_000),
  streamConnectionId?: string,
): Promise<string> {
  const { deviceId } = identity;
  const { http } = relayTarget(identity.relayUrl);
  const challenge = await authPost(
    http,
    "/auth/proxy/challenge",
    { deviceId, streamConnectionId },
    challengeSchema,
    {
      signal,
    },
  );
  if (identity.networkId !== challenge.networkId)
    throw new InvalidIdentity("Relay network identity changed");
  const signature = signText(identity, proxyTicketText({ ...challenge, deviceId }));
  const result = await authPost(
    http,
    "/auth/proxy/ticket",
    {
      deviceId,
      challengeId: challenge.challengeId,
      signature,
    },
    ticketSchema,
    { signal },
  );
  if (
    result.deviceId !== deviceId ||
    result.proxyId !== identity.proxyId ||
    result.authEpoch !== identity.authEpoch
  ) {
    throw new InvalidIdentity("Proxy ticket does not match the enrolled identity");
  }
  return result.ticket;
}
