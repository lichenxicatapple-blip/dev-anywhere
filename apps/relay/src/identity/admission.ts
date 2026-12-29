import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import { proxyTicketText } from "@dev-anywhere/shared";
import { AuthError, secret, sha256, validSignature } from "./crypto.js";
import { IdentityStore, type Device } from "./store.js";

interface Challenge {
  challengeId: string;
  networkId: string;
  nonce: string;
  deviceId?: string;
  streamConnectionId?: string;
  expiresAt: number;
}

interface Ticket {
  streamConnectionId?: string;
  deviceId: string;
  proxyId: string;
  authEpoch: number;
  expiresAt: number;
}

export interface AuthenticatedSocket extends WebSocket {
  authDeviceId?: string;
  authEpoch?: number;
  authProxyId?: string;
  authStreamConnectionId?: string;
}

export function secure(req: IncomingMessage): boolean {
  const proto = req.headers["x-forwarded-proto"];
  return (
    ("secure" in req && req.secure === true) ||
    ("encrypted" in req.socket && req.socket.encrypted === true) ||
    (Array.isArray(proto) ? proto[0] : proto)?.split(",")[0].trim().toLowerCase() === "https"
  );
}

export function sameOrigin(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  if (!origin || !host) return false;
  try {
    return origin === new URL(`${secure(req) ? "https" : "http"}://${host}`).origin;
  } catch {
    return false;
  }
}

export function sessionName(req: IncomingMessage): string {
  return secure(req) ? "__Host-da-session" : "da_session";
}

export function sessionCookie(req: IncomingMessage): string | undefined {
  const prefix = sessionName(req) + "=";
  const entry = req.headers.cookie
    ?.split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(prefix));
  return entry?.slice(prefix.length);
}

function prune(map: Map<string, { expiresAt: number }>): void {
  const now = Date.now();
  for (const [key, entry] of map) if (entry.expiresAt <= now) map.delete(key);
}

// Challenges and tickets are one-use, process-local credentials. A restart
// simply forces a fresh challenge. SQLite remains the authority at registration.
export class DeviceAdmission {
  readonly store: IdentityStore;
  private readonly challenges = new Map<string, Challenge>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly limits = new Map<string, { count: number; expiresAt: number }>();
  private readonly cleanupTimer: NodeJS.Timeout;

  readonly required: boolean;
  constructor(options: { dataDir?: string; clientToken?: string; proxyToken?: string }) {
    this.required = !!(
      options.clientToken ||
      options.proxyToken ||
      process.env.RELAY_REQUIRE_DEVICE_AUTH === "1"
    );
    this.store = new IdentityStore(options.dataDir);
    this.cleanupTimer = setInterval(() => {
      prune(this.challenges);
      prune(this.tickets);
      prune(this.limits);
      this.store.cleanup();
    }, 60_000).unref();
  }

  close(): void {
    clearInterval(this.cleanupTimer);
    this.store.close();
  }

  limit(req: IncomingMessage, kind: string, max: number): void {
    // Do not trust a caller-supplied X-Forwarded-For as a rate limit bypass.
    const key = kind + ":" + req.socket.remoteAddress;
    const now = Date.now();
    let bucket = this.limits.get(key);
    if (!bucket || bucket.expiresAt <= now) {
      if (this.limits.size >= 4096) prune(this.limits);
      if (this.limits.size >= 4096) throw new AuthError(429, "rate_limited");
      bucket = { count: 0, expiresAt: now + 60_000 };
      this.limits.set(key, bucket);
    }
    if (++bucket.count > max) throw new AuthError(429, "rate_limited");
  }

  client(req: IncomingMessage): Device | undefined {
    const session = sessionCookie(req);
    return session ? this.store.clientSession(session) : undefined;
  }

  private proxy(id: string): Device & { proxyId: string } {
    const device = this.store.device(id);
    if (!device || device.role !== "proxy" || !device.proxyId)
      throw new AuthError(401, "unknown_device");
    if (device.status !== "active") throw new AuthError(403, "device_revoked");
    return { ...device, proxyId: device.proxyId };
  }

  challenge(deviceId?: string, streamConnectionId?: string) {
    if (deviceId) this.proxy(deviceId);
    if (this.challenges.size >= 4096) prune(this.challenges);
    if (this.challenges.size >= 4096) throw new AuthError(429, "rate_limited");
    const result = {
      challengeId: randomUUID(),
      nonce: secret(),
      networkId: this.store.networkId,
      expiresAt: Date.now() + 60_000,
    };
    // Bind the purpose before signing. The nonce and challengeId in the
    // transcript identify this immutable context, including the stream generation.
    this.challenges.set(result.challengeId, { ...result, deviceId, streamConnectionId });
    return result;
  }

  consumeChallenge(id: string, deviceId?: string): Challenge {
    const challenge = this.challenges.get(id);
    this.challenges.delete(id);
    if (!challenge || challenge.deviceId !== deviceId || challenge.expiresAt <= Date.now()) {
      throw new AuthError(401, "invalid_challenge");
    }
    return challenge;
  }

  issueTicket(deviceId: string, challengeId: string, signature: string) {
    const device = this.proxy(deviceId);
    const challenge = this.consumeChallenge(challengeId, deviceId);
    if (
      !validSignature(
        device.ed25519PublicKey,
        proxyTicketText({ ...challenge, deviceId }),
        signature,
      )
    ) {
      throw new AuthError(403, "invalid_device_signature");
    }
    if (this.tickets.size >= 4096) prune(this.tickets);
    if (this.tickets.size >= 4096) throw new AuthError(429, "rate_limited");
    const ticket = secret();
    const auth = {
      deviceId,
      proxyId: device.proxyId,
      authEpoch: device.authEpoch,
      expiresAt: Date.now() + 30_000,
    };
    this.tickets.set(sha256(ticket), { ...auth, streamConnectionId: challenge.streamConnectionId });
    return { ticket, ...auth };
  }

  takeTicket(ticket: string, stream = false): Ticket | undefined {
    const hash = sha256(ticket);
    const auth = this.tickets.get(hash);
    this.tickets.delete(hash);
    if (!auth || auth.expiresAt <= Date.now() || !!auth.streamConnectionId !== stream) return;
    const device = this.store.device(auth.deviceId);
    if (
      device?.status === "active" &&
      device.authEpoch === auth.authEpoch &&
      device.proxyId === auth.proxyId
    ) {
      return auth;
    }
  }

  admitProxy(ws: AuthenticatedSocket, proxyId: string, streamConnectionId?: string): boolean {
    if (!ws.authDeviceId) return !this.required && !this.store.reserved(proxyId);
    const device = this.store.device(ws.authDeviceId);
    if (
      device?.status !== "active" ||
      device.role !== "proxy" ||
      device.authEpoch !== ws.authEpoch ||
      ws.authProxyId !== proxyId ||
      ws.authStreamConnectionId !== streamConnectionId ||
      device.proxyId !== proxyId
    )
      return false;
    this.store.touch(device.deviceId);
    return true;
  }

  revoke(id: string): Device {
    const device = this.store.revoke(id);
    for (const [key, item] of this.tickets) if (item.deviceId === id) this.tickets.delete(key);
    for (const [key, item] of this.challenges)
      if (item.deviceId === id) this.challenges.delete(key);
    return device;
  }
}
