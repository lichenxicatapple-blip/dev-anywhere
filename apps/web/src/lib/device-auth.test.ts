import { createHash, createPublicKey, verify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetBrowserIdentity,
  getOrCreateBrowserIdentity,
  readBrowserIdentity,
  registerBrowserIdentity,
} from "./browser-identity";
import { sasCode, signPairGrant, verifyPairRequest } from "./device-auth";
import { browserSession, installIdentityStorage, signedPairRequest } from "@/test/device-auth";

describe("browser device identity and pairing transcripts", () => {
  beforeEach(installIdentityStorage);
  afterEach(() => vi.unstubAllGlobals());

  it("shares non-exportable keys across tabs and persists only the winning enrollment", async () => {
    const [first, second] = await Promise.all([
      getOrCreateBrowserIdentity(),
      getOrCreateBrowserIdentity(),
    ]);
    expect(first.ed25519PublicKey).toBe(second.ed25519PublicKey);
    expect(first.x25519PublicKey).toBe(second.x25519PublicKey);
    expect(first.ed25519PrivateKey.extractable).toBe(false);
    expect(first.x25519PrivateKey.extractable).toBe(false);
    for (const [algorithm, spki] of [
      ["ed25519", first.ed25519PublicKey],
      ["x25519", first.x25519PublicKey],
    ]) {
      expect(spki).toMatch(/^[\w-]+$/);
      const key = createPublicKey({
        format: "der",
        type: "spki",
        key: Buffer.from(spki, "base64url"),
      });
      expect(key.asymmetricKeyType).toBe(algorithm);
    }
    await registerBrowserIdentity(first, browserSession.deviceId, browserSession.networkId);
    expect(await readBrowserIdentity()).toMatchObject({
      deviceId: browserSession.deviceId,
      networkId: browserSession.networkId,
    });
    await forgetBrowserIdentity();
    const fresh = await getOrCreateBrowserIdentity();
    expect(fresh.ed25519PublicKey).not.toBe(first.ed25519PublicKey);
    await expect(registerBrowserIdentity(first, "stale", "stale")).rejects.toThrow("changed");
    await forgetBrowserIdentity({ ed25519PublicKey: first.ed25519PublicKey });
    expect((await readBrowserIdentity())?.ed25519PublicKey).toBe(fresh.ed25519PublicKey);
  });

  it("matches the Relay SAS alphabet, byte ordering and grouping", async () => {
    const hash = "A9cD_F-123456";
    const digest = createHash("sha256")
      .update("da-sas-v1\n" + hash)
      .digest();
    const code = Array.from(
      digest.subarray(0, 6),
      (byte) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[byte % 32],
    ).join("");
    expect(await sasCode(hash)).toBe(code.slice(0, 3) + "-" + code.slice(3));
  });

  it("does not persist a superseded enrollment or recreate an identity after logout", async () => {
    const identity = await getOrCreateBrowserIdentity();
    const controller = new AbortController();
    const registration = registerBrowserIdentity(identity, "stale", "old", controller.signal);
    controller.abort();
    await expect(registration).rejects.toMatchObject({ name: "AbortError" });
    expect((await readBrowserIdentity())?.deviceId).toBeUndefined();
    await forgetBrowserIdentity();
    await expect(getOrCreateBrowserIdentity(controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(await readBrowserIdentity()).toBeNull();
  });

  it.each([undefined, "office-proxy"])(
    "verifies the signed machine request with proxyId %s",
    async (requestedProxyId) => {
      const request = signedPairRequest({ requestedProxyId });
      const check = (
        data = request,
        id = request.pairId,
        hash = request.requestHash,
        network = request.networkId,
      ) => verifyPairRequest(data, id, hash, network);
      expect(await check()).toBe(true);
      expect(await check(request, "other")).toBe(false);
      expect(await check(request, request.pairId, "")).toBe(false);
      expect(await check(request, request.pairId, request.requestHash, "other")).toBe(false);
      expect(await check({ ...request, requestHash: "other" })).toBe(false);
      expect(await check({ ...request, deviceName: "冒名设备" })).toBe(false);
      expect(await check({ ...request, x25519PublicKey: "other" })).toBe(false);
      expect(
        await check({ ...request, deviceSignature: signedPairRequest().deviceSignature }),
      ).toBe(false);
      expect(await check({ ...request, deviceSignature: "%bad" })).toBe(false);
      expect(await check({ ...request, deviceSignature: request.deviceSignature + "==" })).toBe(
        false,
      );
    },
  );

  it("signs the grant using the current browser's private key and both machine public keys", async () => {
    const identity = await getOrCreateBrowserIdentity();
    const request = signedPairRequest();
    const { approvedAt, grantSignature } = await signPairGrant(
      request,
      browserSession.deviceId,
      identity.ed25519PrivateKey,
    );
    const grant = [
      "da-grant-v1",
      request.networkId,
      request.pairId,
      request.requestHash,
      request.ed25519PublicKey,
      request.x25519PublicKey,
      browserSession.deviceId,
      approvedAt,
    ].join("\n");
    const publicKey = createPublicKey({
      format: "der",
      type: "spki",
      key: Buffer.from(identity.ed25519PublicKey, "base64url"),
    });
    expect(
      verify(null, Buffer.from(grant), publicKey, Buffer.from(grantSignature, "base64url")),
    ).toBe(true);
  });
});
