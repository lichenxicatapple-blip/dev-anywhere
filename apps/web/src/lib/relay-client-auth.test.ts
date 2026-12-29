import { createPublicKey, verify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_CONTROL_PROTOCOL_VERSION } from "@dev-anywhere/shared";
import { browserSession, installIdentityStorage, jsonResponse } from "@/test/device-auth";
import {
  getOrCreateBrowserIdentity,
  readBrowserIdentity,
  registerBrowserIdentity,
} from "./browser-identity";
import { checkRelayClientPreflight } from "./relay-client-auth";

const relayUrl = "https://relay.example.com";
const challenge = {
  challengeId: "c-1",
  networkId: browserSession.networkId,
  nonce: "nonce-1",
  expiresAt: Date.now() + 120_000,
};

function health(clientTokenRequired = true) {
  return jsonResponse({
    status: "ok",
    networkId: browserSession.networkId,
    controlProtocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
    auth: { deviceAuthEnabled: true, deviceAuthRequired: clientTokenRequired, clientTokenRequired },
  });
}

function mockLogin(required = true) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(health(required))
    .mockResolvedValueOnce(
      required ? jsonResponse({ authenticated: false }, 401) : new Response(null, { status: 204 }),
    )
    .mockResolvedValueOnce(jsonResponse(challenge))
    .mockResolvedValueOnce(
      jsonResponse({ ...browserSession, authEpoch: 1, expiresAt: Date.now() + 3600_000 }),
    );
}

describe("relay client auth preflight", () => {
  beforeEach(installIdentityStorage);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("accepts a valid cookie before touching the local keystore or sending a token", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(jsonResponse({ authenticated: true, ...browserSession }));
    expect(await checkRelayClientPreflight(relayUrl, "secret")).toEqual(browserSession);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      relayUrl + "/api/auth/client",
      expect.objectContaining({ method: "GET", credentials: "include", cache: "no-store" }),
    );
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("secret");
  });

  it("prompts a new browser without generating a key at logout or contacting the challenge endpoint", async () => {
    const fetchMock = mockLogin();
    expect(await checkRelayClientPreflight(relayUrl, null)).toEqual({
      authMode: "login",
      issue: "missing_client_token",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await readBrowserIdentity()).toBeNull();
  });

  it.each([true, false])(
    "enrolls the two SPKI public keys with an independently verifiable signature (protected=%s)",
    async (required) => {
      const fetchMock = mockLogin(required);
      expect(await checkRelayClientPreflight(relayUrl, required ? "admin" : null)).toEqual(
        required ? browserSession : { ...browserSession, openDevelopment: true },
      );
      expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
        [relayUrl + "/health", "GET"],
        [relayUrl + "/api/auth/client", "GET"],
        [relayUrl + "/api/auth/client/challenge", "POST"],
        [relayUrl + "/api/auth/client/session", "POST"],
      ]);
      for (const [, init] of fetchMock.mock.calls) {
        expect(init?.credentials).toBe("include");
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
      }
      const body = JSON.parse(String(fetchMock.mock.calls[3][1]?.body));
      const identity = await readBrowserIdentity();
      expect(identity?.deviceId).toBe(browserSession.deviceId);
      expect(identity?.networkId).toBe(browserSession.networkId);
      expect(body).toEqual({
        challengeId: challenge.challengeId,
        ed25519PublicKey: identity?.ed25519PublicKey,
        x25519PublicKey: identity?.x25519PublicKey,
        deviceName: expect.any(String),
        platform: expect.any(String),
        signature: expect.stringMatching(/^[\w-]+$/),
        ...(required ? { legacyClientToken: "admin" } : {}),
      });
      const bytes = Buffer.from(
        [
          "da-client-session-v1",
          challenge.networkId,
          challenge.challengeId,
          challenge.nonce,
          body.ed25519PublicKey,
          body.x25519PublicKey,
        ].join("\n"),
      );
      const publicKey = createPublicKey({
        format: "der",
        type: "spki",
        key: Buffer.from(body.ed25519PublicKey, "base64url"),
      });
      expect(verify(null, bytes, publicKey, Buffer.from(body.signature, "base64url"))).toBe(true);
    },
  );

  it("does not send a migrated password to an open development Relay", async () => {
    const fetchMock = mockLogin(false);
    expect(await checkRelayClientPreflight(relayUrl, "migrated-secret")).toEqual({
      ...browserSession,
      openDevelopment: true,
    });
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("migrated-secret");
  });

  it("renews an expired cookie with the enrolled key and no master token", async () => {
    const identity = await getOrCreateBrowserIdentity();
    await registerBrowserIdentity(identity, browserSession.deviceId, browserSession.networkId);
    const fetchMock = mockLogin();
    expect(await checkRelayClientPreflight(relayUrl, null)).toEqual(browserSession);
    const body = JSON.parse(String(fetchMock.mock.calls[3][1]?.body));
    expect(body.ed25519PublicKey).toBe(identity.ed25519PublicKey);
    expect(body).not.toHaveProperty("legacyClientToken");
  });

  it.each([401, 403])(
    "handles a rejected session without retrying over Bearer (%i)",
    async (status) => {
      const revoked = status === 403;
      const identity = await getOrCreateBrowserIdentity();
      if (revoked)
        await registerBrowserIdentity(identity, browserSession.deviceId, browserSession.networkId);
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(health())
        .mockResolvedValueOnce(jsonResponse({}, 401))
        .mockResolvedValueOnce(jsonResponse(challenge))
        .mockResolvedValueOnce(
          jsonResponse({ error: revoked ? "device_revoked" : "invalid_client_token" }, status),
        );
      expect(await checkRelayClientPreflight(relayUrl, revoked ? null : "wrong")).toEqual(
        revoked
          ? { authMode: "login", revoked: true, issue: "missing_client_token" }
          : { authMode: "login", issue: "invalid_client_token" },
      );
      if (revoked) expect(await readBrowserIdentity()).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(4);
    },
  );

  it.each(["http", "blocked storage", "missing Ed25519", "missing X25519"])(
    "does not send the token from an unsupported context (%s)",
    async (reason) => {
      if (reason === "http") vi.stubGlobal("crypto", {});
      if (reason === "blocked storage")
        vi.stubGlobal("indexedDB", {
          open: () => {
            throw new Error("denied");
          },
        });
      if (reason.startsWith("missing")) {
        const generate = crypto.subtle.generateKey.bind(crypto.subtle);
        vi.spyOn(crypto.subtle, "generateKey").mockImplementation(
          async (algorithm, extractable, usages) => {
            if (reason.endsWith(String(algorithm))) throw new Error(reason);
            return generate(algorithm, extractable, usages);
          },
        );
      }
      const fetchMock = mockLogin();
      expect(await checkRelayClientPreflight(relayUrl, "admin")).toEqual({
        authMode: "unsupported",
        required: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("admin");
    },
  );

  it("permits a direct local connection only when authentication is optional", async () => {
    vi.stubGlobal("crypto", {});
    mockLogin(false);
    expect(await checkRelayClientPreflight(relayUrl, null)).toEqual({
      authMode: "unsupported",
      required: false,
    });
  });

  it("handles browsers that reject CryptoKey storage without sending the administrator token", async () => {
    const clone = structuredClone;
    vi.stubGlobal("structuredClone", (value: unknown) => {
      if (value && typeof value === "object" && "ed25519PrivateKey" in value) {
        throw new DOMException("Unsupported value", "DataCloneError");
      }
      return clone(value);
    });
    const fetchMock = mockLogin();
    expect(await checkRelayClientPreflight(relayUrl, "admin")).toEqual({
      authMode: "unsupported",
      required: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await readBrowserIdentity()).toBeNull();
  });

  it("does not send a login token to a challenge belonging to another network", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ ...challenge, networkId: "different" }));
    await expect(checkRelayClientPreflight(relayUrl, "admin")).rejects.toThrow("challenge");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("admin");
  });

  it.each([
    [undefined, "service_outdated"],
    [0, "protocol_mismatch"],
    [1, "service_outdated"],
    [RELAY_CONTROL_PROTOCOL_VERSION + 1, "page_outdated"],
  ] as const)(
    "classifies Relay control protocol %s as %s before authentication or WebSocket setup",
    async (controlProtocolVersion, expectedIssue) => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonResponse({
          status: "ok",
          ...(controlProtocolVersion !== undefined ? { controlProtocolVersion } : {}),
          auth: { clientTokenRequired: true },
        }),
      );

      await expect(
        checkRelayClientPreflight("https://relay.example.com", "client-secret"),
      ).resolves.toBe(expectedIssue);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a malformed advertised version distinct from either update direction", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({
        status: "ok",
        controlProtocolVersion: "newest",
        auth: { clientTokenRequired: false },
      }),
    );

    await expect(checkRelayClientPreflight("https://relay.example.com", null)).resolves.toBe(
      "protocol_mismatch",
    );
  });
});
