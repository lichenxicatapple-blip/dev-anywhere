import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { json, type Express } from "express";
import { RelayCloseCode } from "@dev-anywhere/shared";
import {
  type AuthenticatedSocket,
  type DeviceAdmission,
  sameOrigin,
} from "./identity/admission.js";
import { secret, sha256 } from "./identity/crypto.js";
import type { RelayRegistry } from "./registry.js";
import { PREVIEW_POOL_FULL, PreviewChannel } from "./preview-transport.js";
import {
  forwardPreview,
  parsePreviewOrigin,
  rejectPreview,
  requestOrigin,
  validEntryPath,
  type PreviewDestination,
  type PreviewOrigin,
} from "./web-preview-http.js";

const PING = "/.well-known/da-preview/ping";
const REDEEM = "/.well-known/da-preview/redeem";
const TICKET_MS = 30_000;
const SESSION_IDLE_MS = 2 * 60 * 60_000;
const SESSION_MAX_MS = 12 * 60 * 60_000;
const MAX_CREDENTIALS = 4096;

interface MainConnection {
  ws: AuthenticatedSocket;
  connectionId: string;
  channel?: PreviewChannel;
}

interface Lease {
  requestId: string;
  proxyId: string;
  previewId: string;
  leaseId: string;
  origin: PreviewOrigin;
  entryPath: string;
  channel: PreviewChannel;
}

interface Grant {
  lease: Lease;
  authDeviceId?: string;
  authEpoch?: number;
  expiresAt: number;
}

interface Ticket extends Grant {
  expectedOrigin: string;
}

interface Session extends Grant {
  lastUsed: number;
  streams: Set<Duplex>;
}

// No client-provided target address ever crosses the channel. Only the worker
// knows the loopback gateway that belongs to a particular server-issued lease.
export class WebPreviewBridge {
  readonly server?: Server;
  private origins: PreviewOrigin[];
  private readonly proxies = new Map<string, MainConnection>();
  private readonly leases = new Map<PreviewOrigin, Lease>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly sessions = new Map<string, Session>();
  private readonly cleanup?: NodeJS.Timeout;
  private nextStreamId = 1;

  constructor(
    private readonly registry: RelayRegistry,
    private readonly auth: DeviceAdmission,
    origins: readonly string[],
  ) {
    this.origins = origins.map(parsePreviewOrigin);
    if (!this.origins.length) return;
    if (new Set(this.origins.map(({ url }) => url.origin)).size !== this.origins.length)
      throw new Error("Duplicate PREVIEW_ORIGINS");
    this.cleanup = setInterval(() => this.prune(), 30_000).unref();
    // Use per-stream idle deadlines instead of a wall-clock cap on large uploads.
    const server = createServer({ requestTimeout: 0 }, (req, response) =>
      this.request(req, { response }),
    );
    this.server = server;
    server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      this.request(req, { socket, head });
    });
    server.once("listening", () => {
      const address = server.address();
      if (!address || typeof address === "string") return;
      // Embedders can request a loopback origin on the OS-selected listener port.
      this.origins = this.origins.map((origin) => {
        if (origin.url.port !== "0") return origin;
        const url = new URL(origin.url);
        url.port = String(address.port);
        return parsePreviewOrigin(url.origin);
      });
    });
  }

  mount(app: Express): void {
    const parse = json({ limit: "4kb", inflate: false });
    app.post("/api/preview/open", (req, res) => {
      res.set("Cache-Control", "no-store");
      if (!sameOrigin(req)) return void res.status(403).json({ error: "origin_mismatch" });
      const expectedOrigin = req.headers.origin!;
      parse(req, res, (error?: unknown) => {
        const client = this.auth.client(req);
        if (this.auth.required && !client)
          return void res.status(401).json({ error: "unauthorized" });
        if (
          error ||
          typeof req.body?.proxyId !== "string" ||
          typeof req.body?.previewId !== "string"
        )
          return void res.status(400).json({ error: "invalid_request" });
        const lease = this.findLease(req.body.proxyId, req.body.previewId);
        if (!lease || !this.online(lease))
          return void res.status(404).json({ error: "preview_not_ready" });
        if (this.tickets.size >= MAX_CREDENTIALS) this.prune();
        if (this.tickets.size >= MAX_CREDENTIALS)
          return void res.status(429).json({ error: "rate_limited" });
        const ticket = secret();
        this.tickets.set(sha256(ticket), {
          expectedOrigin,
          authDeviceId: client?.deviceId,
          authEpoch: client?.authEpoch,
          lease,
          expiresAt: Date.now() + TICKET_MS,
        });
        const { origin } = lease.origin.url;
        res.json({ redeemUrl: origin + REDEEM, ticket, entryUrl: origin + lease.entryPath });
      });
    });
  }

  registerProxy(proxyId: string, ws: AuthenticatedSocket, connectionId: string): void {
    this.disconnectProxy(proxyId);
    this.proxies.set(proxyId, { ws, connectionId });
  }

  isCurrent(proxyId: string, connectionId: string): boolean {
    const main = this.proxies.get(proxyId);
    return (
      main?.connectionId === connectionId &&
      this.registry.getProxy(proxyId) === main.ws &&
      this.registry.isProxyOnline(proxyId)
    );
  }

  connect(ws: AuthenticatedSocket): void {
    let bound: MainConnection | undefined;
    let proxyId: string;
    const timeout = setTimeout(() => ws.terminate(), 10_000).unref();
    ws.on("error", () => ws.terminate());
    const channel = new PreviewChannel(ws, (message) => {
      if (!bound) {
        if (message.type !== "register") return ws.terminate();
        proxyId = message.proxyId;
        const main = this.proxies.get(proxyId);
        if (
          !main ||
          !this.isCurrent(proxyId, message.connectionId) ||
          main.ws.authDeviceId !== ws.authDeviceId ||
          !this.auth.admitProxy(ws, proxyId, message.connectionId)
        ) {
          ws.close(RelayCloseCode.PROXY_AUTH_REVOKED, "invalid_preview_registration");
          return;
        }
        clearTimeout(timeout);
        this.dropChannel(main);
        bound = main;
        main.channel = channel;
        const first = this.origins[0];
        channel.send(
          first && this.server?.listening
            ? {
                type: "capability",
                enabled: true,
                mode: first.mode,
                probeUrl: first.url.origin + PING,
              }
            : { type: "capability", enabled: false },
        );
        return;
      }
      if (bound.channel !== channel || !this.isCurrent(proxyId, bound.connectionId))
        return ws.terminate();
      if (message.type === "acquire") {
        const { requestId, previewId, entryPath } = message;
        if (
          !validEntryPath(entryPath) ||
          this.findLease(proxyId, previewId) ||
          !this.server?.listening
        ) {
          channel.send({ type: "refused", requestId, error: "Relay 预览地址不可用" });
          return;
        }
        const origin = this.origins.find((slot) => !this.leases.has(slot));
        if (!origin) {
          channel.send({ type: "refused", requestId, error: PREVIEW_POOL_FULL });
          return;
        }
        // Allocation and publication are synchronous across all connected Proxies.
        const leaseId = secret();
        this.leases.set(origin, {
          requestId,
          proxyId,
          previewId,
          leaseId,
          origin,
          entryPath,
          channel,
        });
        channel.send({
          type: "leased",
          requestId,
          leaseId,
          entryUrl: origin.url.origin + entryPath,
        });
      } else if (message.type === "release" || message.type === "withdraw") {
        for (const lease of this.leases.values()) {
          if (lease.channel !== channel) continue;
          const matches =
            message.type === "release"
              ? lease.leaseId === message.leaseId
              : lease.requestId === message.requestId;
          if (matches) this.release(lease);
        }
      } else ws.terminate();
    });
    ws.once("close", () => {
      clearTimeout(timeout);
      if (bound?.channel === channel) this.dropChannel(bound);
    });
  }

  private dropChannel(main: MainConnection): void {
    const channel = main.channel;
    if (!channel) return;
    main.channel = undefined;
    for (const lease of this.leases.values()) {
      if (lease.channel === channel) this.release(lease);
    }
    if (channel.ws.readyState === channel.ws.OPEN) channel.ws.terminate();
  }

  disconnectProxy(proxyId: string): void {
    const main = this.proxies.get(proxyId);
    if (main) this.dropChannel(main);
    this.proxies.delete(proxyId);
  }

  private findLease(proxyId: string, previewId: string): Lease | undefined {
    for (const lease of this.leases.values()) {
      if (lease.proxyId === proxyId && lease.previewId === previewId) return lease;
    }
  }

  private online(lease: Lease): boolean {
    const main = this.proxies.get(lease.proxyId);
    return (
      !!main &&
      main.channel === lease.channel &&
      this.isCurrent(lease.proxyId, main.connectionId) &&
      this.leases.get(lease.origin) === lease &&
      lease.channel.ws.readyState === lease.channel.ws.OPEN
    );
  }

  private valid(grant: Grant): boolean {
    if (grant.expiresAt <= Date.now() || !this.online(grant.lease)) return false;
    if (!grant.authDeviceId) return !this.auth.required;
    const device = this.auth.store.device(grant.authDeviceId);
    return (
      device?.role === "client" &&
      device.status === "active" &&
      device.authEpoch === grant.authEpoch
    );
  }

  private request(req: IncomingMessage, target: PreviewDestination): void {
    const origin = requestOrigin(req, this.origins);
    if (!origin) return rejectPreview(target, 421);
    const path = req.url?.split("?", 1)[0];
    if (
      req.headers["service-worker"]?.toString().toLowerCase() === "script" ||
      req.headers["sec-fetch-dest"]?.toString().toLowerCase() === "serviceworker"
    )
      return rejectPreview(target, 403);
    if (target.response && path === PING && req.method === "GET") {
      target.response
        .writeHead(200, {
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
        })
        .end(JSON.stringify({ ok: true, mode: origin.mode }));
      return;
    }
    if (target.response && path === REDEEM && req.method === "POST")
      return this.redeem(req, target.response, origin);
    if (
      (target.socket || (req.method !== "GET" && req.method !== "HEAD")) &&
      req.headers.origin !== undefined &&
      req.headers.origin !== origin.url.origin
    )
      return rejectPreview(target, 403);
    const prefix = origin.cookieName + "=";
    const value = req.headers.cookie
      ?.split(";")
      .map((entry) => entry.trim())
      .find((entry) => entry.startsWith(prefix))
      ?.slice(prefix.length);
    if (!value) return rejectPreview(target, 401);
    const key = sha256(value);
    const session = this.sessions.get(key);
    if (!session || session.lease.origin !== origin) return rejectPreview(target, 401);
    if (session.lastUsed + SESSION_IDLE_MS <= Date.now() || !this.valid(session)) {
      this.endSession(key, session);
      return rejectPreview(target, 401);
    }
    session.lastUsed = Date.now();
    const { channel, leaseId } = session.lease;
    const stream = forwardPreview(channel, this.nextStreamId, leaseId, origin, req, target);
    this.nextStreamId = (this.nextStreamId % 0xffffffff) + 1;
    if (!stream) return;
    session.streams.add(stream);
    stream.on("activity", () => {
      const now = Date.now();
      if (session.expiresAt <= now || session.lastUsed + SESSION_IDLE_MS <= now)
        return this.endSession(key, session);
      session.lastUsed = now;
    });
    stream.once("close", () => session.streams.delete(stream));
  }

  private redeem(req: IncomingMessage, response: ServerResponse, origin: PreviewOrigin): void {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    if (Number(req.headers["content-length"]) > 4096) {
      response.setHeader("Connection", "close");
      return rejectPreview({ response }, 413);
    }
    if (
      req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !==
      "application/x-www-form-urlencoded"
    )
      return rejectPreview({ response }, 415);
    let bytes = 0;
    const parts: Buffer[] = [];
    const timeout = setTimeout(() => req.destroy(), TICKET_MS).unref();
    req.once("close", () => clearTimeout(timeout));
    req.on("error", () => response.destroy());
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 4096) parts.push(chunk);
      else if (!response.writableEnded) {
        response.setHeader("Connection", "close");
        rejectPreview({ response }, 413);
      }
    });
    req.once("end", () => {
      if (bytes > 4096 || response.destroyed) return;
      const form = new URLSearchParams(Buffer.concat(parts).toString());
      const key = sha256(form.get("ticket") ?? "");
      const ticket = this.tickets.get(key);
      this.tickets.delete(key);
      if (!ticket || !this.valid(ticket)) return rejectPreview({ response }, 401);
      if (ticket.expectedOrigin !== req.headers.origin || ticket.lease.origin !== origin)
        return rejectPreview({ response }, 403);
      if (this.sessions.size >= MAX_CREDENTIALS) this.prune();
      if (this.sessions.size >= MAX_CREDENTIALS) return rejectPreview({ response }, 429);
      const { lease, authDeviceId, authEpoch } = ticket;
      const token = secret();
      const now = Date.now();
      this.sessions.set(sha256(token), {
        lease,
        authDeviceId,
        authEpoch,
        expiresAt: now + SESSION_MAX_MS,
        lastUsed: now,
        streams: new Set(),
      });
      const secure = origin.url.protocol === "https:" ? " Secure;" : "";
      response
        .writeHead(303, {
          ...(origin.mode === "subdomain" ? { "Clear-Site-Data": '"cache", "storage"' } : {}),
          "Set-Cookie":
            origin.cookieName +
            "=" +
            token +
            "; HttpOnly;" +
            secure +
            " Path=/; SameSite=Lax; Max-Age=" +
            SESSION_MAX_MS / 1000,
          Location: lease.entryPath,
        })
        .end();
    });
  }

  private endSession(key: string, session: Session): void {
    this.sessions.delete(key);
    for (const stream of session.streams) stream.destroy();
  }

  private prune(revoked?: (grant: Grant) => boolean): void {
    const now = Date.now();
    for (const [key, ticket] of this.tickets) {
      if (ticket.expiresAt <= now || revoked?.(ticket)) this.tickets.delete(key);
    }
    for (const [key, session] of this.sessions) {
      if (
        session.expiresAt <= now ||
        session.lastUsed + SESSION_IDLE_MS <= now ||
        revoked?.(session)
      )
        this.endSession(key, session);
    }
  }

  private release(lease: Lease): void {
    this.leases.delete(lease.origin);
    this.prune((grant) => grant.lease === lease);
  }

  revokeClient(deviceId: string): void {
    this.prune((grant) => grant.authDeviceId === deviceId);
  }

  async dispose(): Promise<void> {
    clearInterval(this.cleanup);
    for (const proxyId of this.proxies.keys()) this.disconnectProxy(proxyId);
    const server = this.server;
    if (server?.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }
}
