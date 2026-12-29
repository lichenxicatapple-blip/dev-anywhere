// The wire format is UTF-8, with a single LF between fields and no trailing LF.
// Never normalize a human-readable field after signing (including whitespace).
function transcript(...fields: string[]): string {
  if (fields.some((field) => /[\r\n]/u.test(field))) {
    throw new Error("Device signature fields must be single lines");
  }
  return fields.join("\n");
}

export interface DevicePublicKeys {
  ed25519PublicKey: string;
  x25519PublicKey: string;
}

interface Challenge {
  networkId: string;
  challengeId: string;
  nonce: string;
}

export function clientSessionText(
  input: Challenge & { ed25519PublicKey: string; x25519PublicKey?: string },
): string {
  return transcript(
    "da-client-session-v1",
    input.networkId,
    input.challengeId,
    input.nonce,
    input.ed25519PublicKey,
    input.x25519PublicKey ?? "",
  );
}

export function proxyTicketText(input: Challenge & { deviceId: string }): string {
  return transcript(
    "da-proxy-ticket-v1",
    input.networkId,
    input.deviceId,
    input.challengeId,
    input.nonce,
  );
}

export interface PairRequest extends DevicePublicKeys {
  networkId: string;
  pairId: string;
  serverNonce: string;
  requestedProxyId?: string;
  deviceName: string;
  osName: string;
  expiresAt: number;
}

export function pairRequestText(input: PairRequest): string {
  return transcript(
    "da-pair-v1",
    input.networkId,
    input.pairId,
    input.serverNonce,
    input.ed25519PublicKey,
    input.x25519PublicKey,
    input.requestedProxyId ?? "",
    input.deviceName,
    input.osName,
    String(input.expiresAt),
  );
}

export function pairGrantText(
  input: DevicePublicKeys & {
    networkId: string;
    pairId: string;
    requestHash: string;
    approverDeviceId: string;
    approvedAt: number;
  },
): string {
  return transcript(
    "da-grant-v1",
    input.networkId,
    input.pairId,
    input.requestHash,
    input.ed25519PublicKey,
    input.x25519PublicKey,
    input.approverDeviceId,
    String(input.approvedAt),
  );
}

export function pairClaimText(pairId: string, claimTimestamp: number): string {
  return transcript("da-claim-v1", pairId, String(claimTimestamp));
}

// WebCrypto is available in secure browser contexts and in supported Node versions.
const SAS_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export async function sasCode(requestHash: string): Promise<string> {
  const bytes = new TextEncoder().encode(transcript("da-sas-v1", requestHash));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const code = Array.from(digest.subarray(0, 6), (byte) => SAS_ALPHABET[byte & 31]).join("");
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}
