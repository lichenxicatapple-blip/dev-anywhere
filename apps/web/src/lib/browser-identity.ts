import { base64url, type DevicePublicKeys } from "./device-auth";

// IndexedDB structured-clones CryptoKey handles without exporting the private keys.
export interface BrowserIdentity extends DevicePublicKeys {
  ed25519PrivateKey: CryptoKey;
  x25519PrivateKey: CryptoKey;
  deviceId?: string;
  networkId?: string;
}

const STORE = "identities";
const CURRENT = "current";

async function generateIdentity(): Promise<BrowserIdentity> {
  const [signing, agreement] = await Promise.all([
    crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]),
    crypto.subtle.generateKey("X25519", false, ["deriveBits"]),
  ]);
  if (!("privateKey" in agreement)) throw new Error("X25519 unavailable");
  return {
    ed25519PrivateKey: signing.privateKey,
    x25519PrivateKey: agreement.privateKey,
    ed25519PublicKey: base64url(await crypto.subtle.exportKey("spki", signing.publicKey)),
    x25519PublicKey: base64url(await crypto.subtle.exportKey("spki", agreement.publicKey)),
  };
}

// Keep the comparison and write in one transaction. A second tab may have enrolled
// or removed this browser while the first tab was generating keys or waiting for HTTP.
function identityTransaction(
  update?: (current: BrowserIdentity | null) => BrowserIdentity | null,
  signal?: AbortSignal,
): Promise<BrowserIdentity | null> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const open = indexedDB.open("dev-anywhere-device", 1);
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error("Device storage blocked"));
    };
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        if (blocked) return;
        if (signal?.aborted) return reject(signal.reason);
        const tx = db.transaction(STORE, update ? "readwrite" : "readonly");
        const store = tx.objectStore(STORE);
        const read = store.get(CURRENT);
        let result: BrowserIdentity | null;
        read.onsuccess = () => {
          if (signal?.aborted) {
            tx.abort();
            return;
          }
          try {
            const current = (read.result as BrowserIdentity | undefined) ?? null;
            result = update ? update(current) : current;
            if (result === current) return;
            if (result) store.put(result, CURRENT);
            else store.delete(CURRENT);
          } catch (error) {
            // Some browsers implement WebCrypto but cannot clone CryptoKeys into IndexedDB.
            reject(error);
            tx.abort();
          }
        };
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(signal?.reason ?? tx.error ?? new Error("Device storage failed"));
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export function readBrowserIdentity(signal?: AbortSignal) {
  return identityTransaction(undefined, signal);
}

export async function getOrCreateBrowserIdentity(signal?: AbortSignal): Promise<BrowserIdentity> {
  const current = await readBrowserIdentity(signal);
  if (current) return current;
  const generated = await generateIdentity();
  const stored = await identityTransaction((other) => other ?? generated, signal);
  if (!stored) throw new Error("Device storage failed");
  return stored;
}

export async function registerBrowserIdentity(
  identity: BrowserIdentity,
  deviceId: string,
  networkId: string,
  signal?: AbortSignal,
) {
  if (identity.deviceId === deviceId && identity.networkId === networkId) return;
  const saved = await identityTransaction(
    (current) =>
      current?.ed25519PublicKey === identity.ed25519PublicKey
        ? { ...current, deviceId, networkId }
        : current,
    signal,
  );
  if (saved?.deviceId !== deviceId) throw new Error("Browser identity changed");
}

export function forgetBrowserIdentity(
  expected?: { ed25519PublicKey: string } | { deviceId: string },
) {
  return identityTransaction((current) => {
    if (!expected || !current) return null;
    const matches =
      "deviceId" in expected
        ? current.deviceId === expected.deviceId
        : current.ed25519PublicKey === expected.ed25519PublicKey;
    return matches ? null : current;
  });
}
