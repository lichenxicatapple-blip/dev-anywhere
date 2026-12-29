import { createHash, createPublicKey, verify } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  IdSchema,
  pairClaimText,
  pairGrantText,
  pairRequestText,
  sasCode,
  type PairRequest,
} from "@dev-anywhere/shared";
import { authPost, RelayAuthError } from "./device-auth.js";
import {
  generateDeviceKeys,
  relayTarget,
  signText,
  type DeviceIdentity,
  type DeviceKeys,
} from "./device-identity.js";

const identifier = IdSchema.regex(/^[a-zA-Z0-9_.-]+$/u);
const initSchema = z.object({
  pairId: identifier,
  networkId: identifier,
  serverNonce: identifier,
  pollToken: z.string().regex(/^[a-zA-Z0-9_-]{43}$/u),
  expiresAt: z.number().int(),
});
const commitSchema = z.object({
  pairId: identifier,
  status: z.literal("pending_approval"),
  expiresAt: z.number().int(),
});
const claimSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending_approval") }),
  z.object({
    status: z.literal("approved"),
    networkId: identifier,
    deviceId: identifier,
    proxyId: identifier,
    authEpoch: z.number().int().positive(),
    grant: z.object({
      approverDeviceId: identifier,
      approverEd25519PublicKey: z.string().length(59),
      approvedAt: z.number().int(),
      grantSignature: z.string().length(86),
    }),
  }),
]);

export interface PendingPair {
  request: PairRequest;
  requestHash: string;
  approvalUrl: string;
  code: string;
}

export async function pairDevice(options: {
  relayUrl: string;
  deviceName: string;
  osName: string;
  requestedProxyId?: string;
  existing?: DeviceIdentity;
  timeoutMs: number;
  onPending(pair: PendingPair): void | Promise<void>;
}): Promise<DeviceIdentity> {
  const { http, ws } = relayTarget(options.relayUrl);
  const { requestedProxyId, deviceName, osName } = options;
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = () => AbortSignal.any([deadline, AbortSignal.timeout(10_000)]);
  const start = async (keys: DeviceKeys) => {
    const input = {
      requestedProxyId,
      deviceName,
      osName,
      ed25519PublicKey: keys.ed25519PublicKey,
      x25519PublicKey: keys.x25519PublicKey,
    };
    const { pollToken, ...init } = await authPost(http, "/pair/init", input, initSchema, {
      signal: signal(),
    });
    return { request: { ...input, ...init }, pollToken, keys };
  };

  // Same-machine login proves possession of the existing key. Only an explicit
  // login can replace a revoked key, and requires a new signed approval.
  const { request, pollToken, keys } = await start(options.existing ?? generateDeviceKeys()).catch(
    (error: unknown) => {
      if (options.existing && error instanceof RelayAuthError && error.code === "device_revoked") {
        return start(generateDeviceKeys());
      }
      throw error;
    },
  );
  const text = pairRequestText(request);
  const requestHash = createHash("sha256").update(text, "utf8").digest("base64url");
  const path = "/pair/requests/" + request.pairId;
  const headers = { authorization: "Bearer " + pollToken };
  const commit = await authPost(
    http,
    path + "/commit",
    {
      requestHash,
      deviceSignature: signText(keys, text),
    },
    commitSchema,
    { headers, signal: signal() },
  );
  if (commit.pairId !== request.pairId || commit.expiresAt !== request.expiresAt) {
    throw new Error("Relay changed the pairing request");
  }
  const approvalUrl = `${http}/#/pair/${request.pairId}?h=${requestHash}`;
  await options.onPending({ request, requestHash, approvalUrl, code: await sasCode(requestHash) });

  while (!deadline.aborted && Date.now() < request.expiresAt) {
    const claimTimestamp = Date.now();
    const claimSignature = signText(keys, pairClaimText(request.pairId, claimTimestamp));
    const result = await authPost(
      http,
      path + "/claim",
      {
        claimTimestamp,
        claimSignature,
      },
      claimSchema,
      { headers, signal: signal() },
    ).catch((error: unknown) => {
      // A claim can be repeated after a lost response, using the same key and poll token.
      if (
        error instanceof TypeError ||
        (error instanceof RelayAuthError && error.status >= 500) ||
        (error instanceof Error && error.name === "TimeoutError")
      )
        return;
      throw error;
    });
    if (result?.status === "approved") {
      const { grant } = result;
      const approver = createPublicKey({
        key: Buffer.from(grant.approverEd25519PublicKey, "base64url"),
        type: "spki",
        format: "der",
      });
      if (
        result.networkId !== request.networkId ||
        (requestedProxyId && result.proxyId !== requestedProxyId) ||
        approver.asymmetricKeyType !== "ed25519" ||
        !verify(
          null,
          Buffer.from(pairGrantText({ ...request, ...grant, requestHash })),
          approver,
          Buffer.from(grant.grantSignature, "base64url"),
        )
      ) {
        throw new Error("Invalid Relay pairing grant");
      }
      return {
        version: 1,
        relayUrl: ws,
        deviceId: result.deviceId,
        networkId: result.networkId,
        proxyId: result.proxyId,
        authEpoch: result.authEpoch,
        ed25519PublicKey: keys.ed25519PublicKey,
        ed25519PrivateKey: keys.ed25519PrivateKey,
        x25519PublicKey: keys.x25519PublicKey,
        x25519PrivateKey: keys.x25519PrivateKey,
      };
    }
    await delay(1500, undefined, { signal: deadline }).catch(() => {});
  }
  throw new Error("Pairing timed out. Run dev-anywhere login again.");
}
