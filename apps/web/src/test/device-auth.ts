import { createHash, generateKeyPairSync, sign, webcrypto } from "node:crypto";
import { vi } from "vitest";
import type { PairRequest } from "@/lib/device-auth";

export const browserSession = {
  authMode: "device",
  deviceId: "browser-current",
  networkId: "test-network",
  canApprovePairing: true,
} as const;

// jsdom has no IndexedDB. Model only the single-record transactions used by
// browser-identity, with structured cloning of actual WebCrypto key handles.
export function installIdentityStorage() {
  vi.stubGlobal("crypto", webcrypto);
  const data = new Map<string, unknown>();
  const db = {
    close() {},
    createObjectStore() {},
    transaction: () => {
      const tx = {
        onabort: () => {},
        oncomplete: () => {},
        aborted: false,
        abort() {
          tx.aborted = true;
          tx.onabort();
        },
        objectStore: () => ({
          get(key: string) {
            const request = { result: undefined as unknown, onsuccess: () => {} };
            queueMicrotask(() => {
              request.result = structuredClone(data.get(key));
              request.onsuccess();
              if (!tx.aborted) tx.oncomplete();
            });
            return request;
          },
          put(value: unknown, key: string) {
            data.set(key, structuredClone(value));
          },
          delete(key: string) {
            data.delete(key);
          },
        }),
      };
      return tx;
    },
  };
  vi.stubGlobal("indexedDB", {
    open() {
      const request = { result: db, onsuccess: () => {}, onupgradeneeded: () => {} };
      queueMicrotask(() => {
        request.onupgradeneeded();
        request.onsuccess();
      });
      return request;
    },
  });
}

export function signedPairRequest(overrides: Partial<PairRequest> = {}): PairRequest {
  const signing = generateKeyPairSync("ed25519");
  const agreement = generateKeyPairSync("x25519");
  const request = {
    pairId: "pair-1",
    networkId: browserSession.networkId,
    serverNonce: "nonce",
    deviceName: "工作室 Mac",
    osName: "macOS",
    ed25519PublicKey: signing.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url"),
    x25519PublicKey: agreement.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url"),
    expiresAt: Date.now() + 60_000,
    status: "pending_approval",
    ...overrides,
  };
  const bytes = Buffer.from(
    [
      "da-pair-v1",
      request.networkId,
      request.pairId,
      request.serverNonce,
      request.ed25519PublicKey,
      request.x25519PublicKey,
      request.requestedProxyId ?? "",
      request.deviceName,
      request.osName,
      request.expiresAt,
    ].join("\n"),
  );
  return {
    ...request,
    deviceSignature: sign(null, bytes, signing.privateKey).toString("base64url"),
    requestHash: createHash("sha256").update(bytes).digest("base64url"),
  };
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
