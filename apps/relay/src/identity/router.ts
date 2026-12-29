import { Router, json, type ErrorRequestHandler, type Request, type Response } from "express";
import { z } from "zod";
import { clientSessionText, IdSchema } from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import { DeviceAdmission, sameOrigin, secure, sessionName } from "./admission.js";
import { AuthError, label, matchesSecret, publicKey, signature, validSignature } from "./crypto.js";
import { addPairingRoutes } from "./pairing.js";
import type { Device } from "./store.js";

const clientInput = z
  .object({
    challengeId: IdSchema,
    ed25519PublicKey: publicKey("ed25519"),
    x25519PublicKey: publicKey("x25519").optional(),
    signature,
    deviceName: label,
    platform: label.optional(),
    clientToken: z.string().max(4096).optional(),
    legacyClientToken: z.string().max(4096).optional(),
  })
  .strict();
const proxyInput = z.object({ deviceId: IdSchema }).strict();
const challengeInput = proxyInput.extend({ streamConnectionId: IdSchema.optional() });
const ticketInput = proxyInput.extend({ challengeId: IdSchema, signature });

function checkOrigin(req: Request): void {
  if (!sameOrigin(req)) throw new AuthError(403, "invalid_origin");
}

function setSession(req: Request, res: Response, session: string): void {
  const maxAge = session ? 2592000 : 0;
  res.setHeader(
    "Set-Cookie",
    `${sessionName(req)}=${session}; HttpOnly;${secure(req) ? " Secure;" : ""} SameSite=Lax; Path=/; Max-Age=${maxAge}`,
  );
}

interface Options {
  logger: Logger;
  clientToken?: string;
  onApproved(proxyId: string): void;
  onRevoked(device: Device, reason: "auth_revoked" | "logged_out"): void;
  presence(device: Device): { online: boolean; version?: string };
}

export function identityRouter(auth: DeviceAdmission, options: Options): Router {
  const router = Router();
  const { store } = auth;
  const requireClient = (req: Request): Device => {
    const client = auth.client(req);
    if (!client) throw new AuthError(401, "device_session_required");
    if (req.method !== "GET" && req.method !== "HEAD") checkOrigin(req);
    return client;
  };

  router.use(
    ["/auth", "/pair", "/devices"],
    (_req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      next();
    },
    json({ limit: "12kb", inflate: false }),
  );

  router.post("/auth/client/challenge", (req, res) => {
    auth.limit(req, "client", 120);
    res.json(auth.challenge());
  });

  router.post("/auth/client/session", (req, res) => {
    if (req.headers.origin !== undefined) checkOrigin(req);
    auth.limit(req, "session", 120);
    const input = clientInput.parse(req.body);
    const challenge = auth.consumeChallenge(input.challengeId);
    if (
      !validSignature(
        input.ed25519PublicKey,
        clientSessionText({ ...input, ...challenge }),
        input.signature,
      )
    ) {
      throw new AuthError(403, "invalid_device_signature");
    }
    const { session, ...result } = store.createClientSession(
      input,
      !auth.required ||
        matchesSecret(input.clientToken ?? input.legacyClientToken, options.clientToken),
    );
    setSession(req, res, session);
    res.json(result);
  });

  router.get("/auth/client", (req, res) => {
    const device = auth.client(req);
    if (device) {
      res.json({
        authenticated: true,
        authMode: "device",
        deviceId: device.deviceId,
        canApprovePairing: true,
      });
      return;
    }
    if (!auth.required) {
      res.status(204).end();
      return;
    }
    throw new AuthError(401, "invalid_client_token");
  });

  router.post("/auth/client/logout", (req, res) => {
    checkOrigin(req);
    // The browser discards its non-exportable private key on logout. Retire
    // the device and every session for that key, including other tabs.
    const device = auth.client(req);
    if (device) options.onRevoked(auth.revoke(device.deviceId), "logged_out");
    setSession(req, res, "");
    res.status(204).end();
  });

  router.post("/auth/proxy/challenge", (req, res) => {
    auth.limit(req, "proxy", 240);
    const { deviceId, streamConnectionId } = challengeInput.parse(req.body);
    res.json(auth.challenge(deviceId, streamConnectionId));
  });

  router.post("/auth/proxy/ticket", (req, res) => {
    auth.limit(req, "ticket", 240);
    const input = ticketInput.parse(req.body);
    res.json(auth.issueTicket(input.deviceId, input.challengeId, input.signature));
  });

  addPairingRoutes(router, store, {
    limit: auth.limit.bind(auth),
    requireClient,
    onApproved: options.onApproved,
  });

  router.get("/devices", (req, res) => {
    const { deviceId: currentDeviceId } = requireClient(req);
    res.json({
      networkId: store.networkId,
      currentDeviceId,
      devices: store.devices().map((device) => ({
        deviceId: device.deviceId,
        role: device.role,
        proxyId: device.proxyId ?? undefined,
        name: device.name,
        osName: device.osName ?? undefined,
        platform: device.platform ?? undefined,
        ...options.presence(device),
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
        current: device.deviceId === currentDeviceId,
      })),
    });
  });

  router.post("/devices/:deviceId/revoke", (req, res) => {
    const current = requireClient(req);
    const device = auth.revoke(req.params.deviceId);
    if (device.status === "active") options.onRevoked(device, "auth_revoked");
    if (current.deviceId === device.deviceId) setSession(req, res, "");
    res.json({ status: "revoked", revoked: true, deviceId: device.deviceId });
  });

  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof AuthError) res.status(error.status).json({ error: error.message });
    else if (error instanceof z.ZodError || (error?.status >= 400 && error.status < 500)) {
      res.status(error.status ?? 400).json({ error: "invalid_request" });
    } else {
      options.logger.error({ code: error?.code }, "Identity operation failed");
      res.status(500).json({ error: "identity_error" });
    }
  };
  router.use(errors);
  return router;
}
