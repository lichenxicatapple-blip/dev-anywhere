import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { IdSchema } from "@dev-anywhere/shared";

// Use the same credential for the HTTP and WebSocket forms of a Relay URL,
// including default ports. Distinct path prefixes can host different Relays.
export function relayTarget(value: string) {
  const url = new URL(value);
  if (
    !["http:", "https:", "ws:", "wss:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use an HTTP(S) or WS(S) Relay URL without credentials, query or fragment");
  }
  url.protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
  const ws = url.href.replace(/\/+$/u, "");
  const http = ws.replace(/^ws/u, "http");
  const relayKey = createHash("sha256").update(ws).digest("hex");
  return { ws, http, relayKey };
}

const key = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u);
const identitySchema = z.object({
  version: z.literal(1),
  relayUrl: z.string(),
  networkId: IdSchema,
  deviceId: IdSchema,
  proxyId: IdSchema,
  authEpoch: z.number().int().positive(),
  ed25519PublicKey: key,
  x25519PublicKey: key,
  ed25519PrivateKey: key,
  x25519PrivateKey: key,
});
export type DeviceIdentity = z.infer<typeof identitySchema>;
export type DeviceKeys = Pick<
  DeviceIdentity,
  "ed25519PrivateKey" | "x25519PrivateKey" | "ed25519PublicKey" | "x25519PublicKey"
>;

export function generateDeviceKeys(): DeviceKeys {
  const ed = generateKeyPairSync("ed25519");
  const x = generateKeyPairSync("x25519");
  return {
    ed25519PublicKey: ed.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    x25519PublicKey: x.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    ed25519PrivateKey: ed.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url"),
    x25519PrivateKey: x.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url"),
  };
}

function privateKey(key: string) {
  return createPrivateKey({ key: Buffer.from(key, "base64url"), format: "der", type: "pkcs8" });
}

export function signText(keys: DeviceKeys, text: string): string {
  return sign(null, Buffer.from(text, "utf8"), privateKey(keys.ed25519PrivateKey)).toString(
    "base64url",
  );
}

export function identityPath(profileDir: string, relayUrl: string): string {
  return join(profileDir, "identity", relayTarget(relayUrl).relayKey + ".json");
}

export class InvalidIdentity extends Error {}

export function loadIdentity(profileDir: string, relayUrl: string): DeviceIdentity | undefined {
  const path = identityPath(profileDir, relayUrl);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new InvalidIdentity("Cannot read device identity at " + path);
  }
  try {
    const identity = identitySchema.parse(JSON.parse(text));
    if (identity.relayUrl !== relayTarget(relayUrl).ws) throw new Error();
    for (const type of ["ed25519", "x25519"] as const) {
      const priv = privateKey(identity[`${type}PrivateKey`]);
      const pub = createPublicKey(priv)
        .export({ type: "spki", format: "der" })
        .toString("base64url");
      if (priv.asymmetricKeyType !== type || pub !== identity[`${type}PublicKey`])
        throw new Error();
    }
    return identity;
  } catch {
    // Do not include JSON parse errors or credential values in the service log.
    throw new InvalidIdentity("Invalid device identity at " + path);
  }
}

function privateWrite(path: string, contents: string) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: "wx", flush: true });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function saveIdentity(proxyIdPath: string, identity: DeviceIdentity): void {
  const path = identityPath(dirname(proxyIdPath), identity.relayUrl);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid identity directory");
  chmodSync(dir, 0o700);
  privateWrite(path, JSON.stringify(identitySchema.parse(identity)) + "\n");
  privateWrite(proxyIdPath, identity.proxyId);
}
