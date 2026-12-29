import { IdSchema, clientSessionText, pairGrantText } from "@dev-anywhere/shared";
import { z } from "zod";
import { authPost, challengeSchema } from "./device-auth.js";
import { generateDeviceKeys, relayTarget, signText } from "./device-identity.js";
import type { PendingPair } from "./pair-device.js";

// Quick Tunnel starts both ends on loopback. Its temporary approver only
// signs the in-process pairing request and is revoked after the public probe.
export async function localApprover(relayUrl: string, password: string, secure = false) {
  const { http } = relayTarget(relayUrl);
  if (new URL(http).hostname !== "127.0.0.1") throw new Error("Expected a loopback Relay");
  const keys = generateDeviceKeys();
  const { ed25519PublicKey, x25519PublicKey } = keys;
  const challenge = await authPost(http, "/auth/client/challenge", {}, challengeSchema);
  const origin = secure ? http.replace("http:", "https:") : http;
  const transport: Record<string, string> = secure
    ? { origin, "x-forwarded-proto": "https" }
    : { origin };
  const response = await fetch(http + "/api/auth/client/session", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/json", ...transport },
    body: JSON.stringify({
      challengeId: challenge.challengeId,
      ed25519PublicKey,
      x25519PublicKey,
      deviceName: "Quick Tunnel",
      clientToken: password,
      signature: signText(keys, clientSessionText({ ...keys, ...challenge })),
    }),
  });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!response.ok || !cookie) throw new Error("Could not enroll the temporary browser");
  const { deviceId } = z.object({ deviceId: IdSchema }).parse(await response.json());
  const headers = { cookie, ...transport };
  return {
    headers,
    deviceId,
    networkId: challenge.networkId,
    sign: (text: string) => signText(keys, text),
    async approve({ request, requestHash }: PendingPair) {
      if (request.networkId !== challenge.networkId)
        throw new Error("Unexpected Quick Tunnel network");
      const approvedAt = Date.now();
      const grantSignature = signText(
        keys,
        pairGrantText({
          ...request,
          requestHash,
          approverDeviceId: deviceId,
          approvedAt,
        }),
      );
      await authPost(
        http,
        "/pair/requests/" + request.pairId + "/approve",
        {
          approvedAt,
          grantSignature,
        },
        z.object({ status: z.literal("approved") }),
        { headers },
      );
    },
    async revoke(id = deviceId) {
      await authPost(
        http,
        "/devices/" + id + "/revoke",
        {},
        z.object({ revoked: z.literal(true) }),
        { headers },
      );
    },
  };
}
