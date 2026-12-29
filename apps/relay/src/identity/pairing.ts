import { randomUUID } from "node:crypto";
import type { Request, Router } from "express";
import { z } from "zod";
import { IdSchema, pairClaimText, pairGrantText, pairRequestText } from "@dev-anywhere/shared";
import {
  AuthError,
  label,
  publicKey,
  secret,
  sha256,
  signature,
  timestamp,
  validSignature,
} from "./crypto.js";
import type { Device, IdentityStore, Pair } from "./store.js";

const PAIR_TTL = 5 * 60_000;
const CLAIM_RETRY_MS = 60_000;
const pairInput = z
  .object({
    deviceName: label,
    osName: label,
    requestedProxyId: IdSchema.regex(/^[a-zA-Z0-9_.-]+$/u).optional(),
    ed25519PublicKey: publicKey("ed25519"),
    x25519PublicKey: publicKey("x25519"),
  })
  .strict();
const commitInput = z
  .object({ requestHash: z.string().length(43), deviceSignature: signature })
  .strict();
const grantInput = z
  .object({ approvedAt: timestamp, grantSignature: signature, name: label.optional() })
  .strict();
const claimInput = z.object({ claimTimestamp: timestamp, claimSignature: signature }).strict();

function pollToken(req: Request): string {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/iu.exec(req.get("authorization") ?? "")?.[1];
  if (!token) throw new AuthError(401, "invalid_poll_token");
  return token;
}

function expectPending(pair: Pair): asserts pair is Pair & { requestHash: string } {
  if (pair.status !== "pending_approval" || !pair.requestHash) {
    throw new AuthError(409, "pair_not_pending");
  }
}

export function addPairingRoutes(
  router: Router,
  store: IdentityStore,
  options: {
    requireClient(req: Request): Device;
    limit(req: Request, kind: string, max: number): void;
    onApproved(proxyId: string): void;
  },
): void {
  router.post("/pair/init", (req, res) => {
    options.limit(req, "pair", 30);
    const input = pairInput.parse(req.body);
    const init = {
      pairId: randomUUID(),
      networkId: store.networkId,
      serverNonce: secret(),
      expiresAt: Date.now() + PAIR_TTL,
    };
    const pollToken = secret();
    store.createPair({ ...init, ...input, status: "created" }, pollToken);
    res.json({ ...init, pollToken });
  });

  const path = "/pair/requests/:pairId";
  router.post(`${path}/commit`, (req, res) => {
    const input = commitInput.parse(req.body);
    const result = store.transaction(() => {
      const pair = store.pair(req.params.pairId, pollToken(req));
      if (pair.status !== "created" && pair.status !== "pending_approval") {
        throw new AuthError(409, "pair_not_pending");
      }
      const text = pairRequestText(pair);
      if (
        sha256(text) !== input.requestHash ||
        !validSignature(pair.ed25519PublicKey, text, input.deviceSignature)
      ) {
        throw new AuthError(403, "invalid_device_signature");
      }
      store.updatePair({ ...pair, ...input, status: "pending_approval" });
      return { status: "pending_approval", pairId: pair.pairId, expiresAt: pair.expiresAt };
    });
    res.json(result);
  });

  router.get(path, (req, res) => {
    options.requireClient(req);
    const pair = store.pair(req.params.pairId);
    if (pair.status === "created") throw new AuthError(409, "pair_not_committed");
    res.json({
      pairId: pair.pairId,
      networkId: pair.networkId,
      serverNonce: pair.serverNonce,
      deviceName: pair.deviceName,
      osName: pair.osName,
      requestedProxyId: pair.requestedProxyId,
      ed25519PublicKey: pair.ed25519PublicKey,
      x25519PublicKey: pair.x25519PublicKey,
      expiresAt: pair.expiresAt,
      requestHash: pair.requestHash,
      deviceSignature: pair.deviceSignature,
      status: pair.status,
    });
  });

  router.post(`${path}/approve`, (req, res) => {
    const approver = options.requireClient(req);
    const { approvedAt, grantSignature, name } = grantInput.parse(req.body);
    const result = store.transaction(() => {
      const pair = store.pair(req.params.pairId);
      expectPending(pair);
      const grant = {
        approverDeviceId: approver.deviceId,
        approverEd25519PublicKey: approver.ed25519PublicKey,
        approvedAt,
        grantSignature,
      };
      if (
        Math.abs(approvedAt - Date.now()) > PAIR_TTL ||
        !validSignature(
          approver.ed25519PublicKey,
          pairGrantText({ ...pair, ...grant }),
          grantSignature,
        )
      ) {
        throw new AuthError(403, "invalid_grant_signature");
      }
      const binding = store.prepareProxyBinding(pair);
      store.updatePair({
        ...pair,
        deviceId: binding.deviceId,
        approvedProxyId: binding.proxyId,
        approvedName: name ?? pair.deviceName,
        grant,
        status: "approved",
      });
      return { status: "approved", ...binding };
    });
    res.json(result);
  });

  router.post(`${path}/deny`, (req, res) => {
    options.requireClient(req);
    store.transaction(() => {
      const pair = store.pair(req.params.pairId);
      expectPending(pair);
      store.updatePair({ ...pair, status: "denied" });
    });
    res.json({ status: "denied" });
  });

  router.post(`${path}/claim`, (req, res) => {
    const { claimTimestamp, claimSignature } = claimInput.parse(req.body);
    const result = store.transaction(() => {
      const pair = store.pair(req.params.pairId, pollToken(req));
      if (pair.status === "denied") throw new AuthError(410, "pair_denied");
      if (pair.status === "created") throw new AuthError(409, "pair_not_committed");
      if (
        Math.abs(claimTimestamp - Date.now()) > PAIR_TTL ||
        !validSignature(
          pair.ed25519PublicKey,
          pairClaimText(pair.pairId, claimTimestamp),
          claimSignature,
        )
      ) {
        throw new AuthError(403, "invalid_claim_signature");
      }
      if (pair.status === "pending_approval") {
        return { body: { status: "pending_approval" as const }, newlyClaimedProxyId: undefined };
      }
      let newlyClaimedProxyId: string | undefined;
      if (pair.status === "approved") {
        const binding = store.bindProxy(
          pair,
          pair.approvedName ?? pair.deviceName,
          pair.deviceId && pair.approvedProxyId
            ? { deviceId: pair.deviceId, proxyId: pair.approvedProxyId }
            : undefined,
        );
        store.updatePair(
          {
            ...pair,
            deviceId: binding.deviceId,
            approvedProxyId: binding.proxyId,
            status: "claimed",
          },
          Math.min(pair.expiresAt, Date.now() + CLAIM_RETRY_MS),
        );
        newlyClaimedProxyId = binding.proxyId;
      }
      const device = pair.deviceId && store.device(pair.deviceId);
      if (!device || device.status !== "active") throw new AuthError(403, "device_revoked");
      return {
        body: {
          status: "approved" as const,
          deviceId: device.deviceId,
          proxyId: device.proxyId,
          networkId: store.networkId,
          authEpoch: device.authEpoch,
          grant: pair.grant,
        },
        newlyClaimedProxyId,
      };
    });
    if (result.newlyClaimedProxyId) options.onApproved(result.newlyClaimedProxyId);
    res.status(result.body.status === "pending_approval" ? 202 : 200).json(result.body);
  });
}
