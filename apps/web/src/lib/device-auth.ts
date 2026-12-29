// Browser-side copies of the Relay wire types and transcripts until shared exports them.
export interface RelayHealthResponse {
  status?: string;
  controlProtocolVersion?: unknown;
  networkId?: string;
  auth?: {
    clientTokenRequired?: boolean;
    deviceAuthEnabled?: boolean;
    deviceAuthRequired?: boolean;
    hasEnrolledDevices?: boolean;
  };
}

export interface ClientChallenge {
  challengeId: string;
  nonce: string;
  networkId: string;
  expiresAt: number;
}

export interface ClientSessionRequest extends DevicePublicKeys {
  challengeId: string;
  signature: string;
  deviceName: string;
  platform: string;
  legacyClientToken?: string;
}

export interface DeviceSession {
  authMode: "device";
  deviceId: string;
  networkId: string;
  authEpoch: number;
  expiresAt: number;
}

export interface ClientAuthResponse {
  authenticated: boolean;
  authMode?: string;
  deviceId?: string;
  canApprovePairing?: boolean;
}

export type BrowserAuth =
  | { authMode: "unsupported"; required: boolean }
  | { authMode: "login"; issue: "missing_client_token" | "invalid_client_token"; revoked?: boolean }
  | {
      authMode: "device";
      deviceId: string;
      networkId?: string;
      canApprovePairing: boolean;
    };

export interface DevicePublicKeys {
  ed25519PublicKey: string;
  x25519PublicKey: string;
}

export interface PairRequest extends DevicePublicKeys {
  pairId: string;
  networkId: string;
  serverNonce: string;
  deviceName: string;
  osName: string;
  requestedProxyId?: string;
  expiresAt: number;
  requestHash: string;
  deviceSignature: string;
  status: string;
}

export interface PairGrant {
  approvedAt: number;
  grantSignature: string;
}

export interface AuthorizedDevice {
  deviceId: string;
  role: "proxy" | "client";
  proxyId?: string;
  name: string;
  osName?: string;
  platform?: string;
  online: boolean;
  createdAt: number;
  lastSeenAt: number;
  version?: string;
  current: boolean;
}

export interface DeviceList {
  networkId: string;
  currentDeviceId: string;
  devices: AuthorizedDevice[];
}

export interface RevokedDevice {
  status: "revoked";
  revoked: true;
  deviceId: string;
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const utf8 = new TextEncoder();

export function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function base64urlToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  if (!/^[\w-]+$/.test(encoded)) throw new Error("Invalid base64url");
  const value = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(value, (c) => c.charCodeAt(0));
  if (base64url(bytes.buffer) !== encoded) throw new Error("Invalid base64url");
  return bytes;
}

export async function sasCode(requestHash: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8.encode("da-sas-v1\n" + requestHash));
  const chars = Array.from(new Uint8Array(digest, 0, 6), (b) => ALPHABET[b & 31]);
  return chars.slice(0, 3).join("") + "-" + chars.slice(3).join("");
}

function transcript(...fields: string[]) {
  if (fields.some((value) => typeof value !== "string" || /[\r\n]/.test(value))) {
    throw new Error("Invalid device transcript");
  }
  return utf8.encode(fields.join("\n"));
}

export async function signClientChallenge(
  challenge: ClientChallenge,
  keys: DevicePublicKeys,
  privateKey: CryptoKey,
): Promise<string> {
  const data = transcript(
    "da-client-session-v1",
    challenge.networkId,
    challenge.challengeId,
    challenge.nonce,
    keys.ed25519PublicKey,
    keys.x25519PublicKey ?? "",
  );
  return base64url(await crypto.subtle.sign("Ed25519", privateKey, data));
}

export async function verifyPairRequest(
  request: PairRequest,
  pairId: string,
  expectedHash: string,
  networkId?: string,
): Promise<boolean> {
  if (
    !expectedHash ||
    expectedHash !== request.requestHash ||
    pairId !== request.pairId ||
    (networkId !== undefined && networkId !== request.networkId) ||
    !Number.isSafeInteger(request.expiresAt)
  )
    return false;

  try {
    const data = transcript(
      "da-pair-v1",
      request.networkId,
      request.pairId,
      request.serverNonce,
      request.ed25519PublicKey,
      request.x25519PublicKey,
      request.requestedProxyId ?? "",
      request.deviceName,
      request.osName,
      String(request.expiresAt),
    );
    if (base64url(await crypto.subtle.digest("SHA-256", data)) !== expectedHash) return false;
    const publicKey = await crypto.subtle.importKey(
      "spki",
      base64urlToBytes(request.ed25519PublicKey),
      "Ed25519",
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "Ed25519",
      publicKey,
      base64urlToBytes(request.deviceSignature),
      data,
    );
  } catch {
    return false;
  }
}

export async function signPairGrant(
  request: PairRequest,
  deviceId: string,
  privateKey: CryptoKey,
): Promise<PairGrant> {
  const approvedAt = Date.now();
  const data = transcript(
    "da-grant-v1",
    request.networkId,
    request.pairId,
    request.requestHash,
    request.ed25519PublicKey,
    request.x25519PublicKey,
    deviceId,
    String(approvedAt),
  );
  const grantSignature = base64url(await crypto.subtle.sign("Ed25519", privateKey, data));
  return { approvedAt, grantSignature };
}
