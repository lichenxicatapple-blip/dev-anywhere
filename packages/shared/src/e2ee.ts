import {
  RELAY_BINARY_FRAME_MAX_BYTES,
  RELAY_JSON_MESSAGE_MAX_BYTES,
} from "./constants/wire-limits.js";
import type { E2eeAck, E2eeInit, E2eeSelection, E2eeVerifiedInit } from "./schemas/e2ee.js";
import { BindingIdSchema } from "./schemas/e2ee.js";
import { DesktopRouteSchema, type DesktopRoute } from "./e2ee-desktop.js";
import { DesktopCipher } from "./e2ee-media.js";
import {
  compressE2eeJson,
  decompressE2eeJson,
  E2EE_DEFLATE_THRESHOLD_BYTES,
  isCompressedE2eeJson,
  supportsE2eeDeflateRaw,
} from "./e2ee-compression.js";

const utf8 = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true });

type Sign = (text: string) => string | Promise<string>;
type InitFields = Omit<E2eeInit, "type" | "signature">;
type AckFields = Omit<E2eeAck, "type" | "signature">;

// Fixed-order JSON tuples distinguish arbitrary IDs, including embedded newlines.
// Sign exactly the same bytes in Node and the browser, without Unicode normalization.
function fields(m: InitFields) {
  return [
    m.networkId,
    m.proxyId,
    m.bindingId,
    m.clientDeviceId,
    m.proxyDeviceId,
    m.clientEphemeralX25519,
  ];
}
export function e2eeInitText(m: InitFields) {
  return "da-e2ee-init-v1\n" + JSON.stringify(fields(m));
}
export function e2eeAckText(m: AckFields) {
  return "da-e2ee-ack-v1\n" + JSON.stringify([...fields(m), m.proxyEphemeralX25519]);
}

// Only small, fixed-size SPKIs and signatures are encoded as strings.
function encodeKey(data: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(data)))
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
}
function decodeKey(key: string) {
  const bytes = Uint8Array.from(atob(key.replace(/-/gu, "+").replace(/_/gu, "/")), (c) =>
    c.charCodeAt(0),
  );
  if (encodeKey(bytes.buffer) !== key) throw new Error("Invalid key encoding");
  return bytes;
}

async function verify(key: string, message: string, signature: string) {
  const pub = await crypto.subtle.importKey("spki", decodeKey(key), "Ed25519", false, ["verify"]);
  if (!(await crypto.subtle.verify("Ed25519", pub, decodeKey(signature), utf8.encode(message))))
    throw new Error("E2EE signature rejected");
}

async function ephemeral() {
  const pair = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  if (!("privateKey" in pair)) throw new Error("X25519 unavailable");
  return {
    key: pair.privateKey,
    publicKey: encodeKey(await crypto.subtle.exportKey("spki", pair.publicKey)),
  };
}

export async function startE2ee(selection: E2eeSelection, sign: Sign) {
  const { networkId, proxyId, bindingId, clientDeviceId, peerDevice } = selection;
  const client = await ephemeral();
  const context = {
    networkId,
    proxyId,
    bindingId,
    clientDeviceId,
    proxyDeviceId: peerDevice.deviceId,
    clientEphemeralX25519: client.publicKey,
  };
  const init: E2eeInit = {
    type: "e2ee_init",
    ...context,
    signature: await sign(e2eeInitText(context)),
  };
  let consumed = false;
  return {
    init,
    async finish(ack: E2eeAck) {
      if (consumed || e2eeInitText(ack) !== e2eeInitText(context))
        throw new Error("Unexpected E2EE acknowledgement");
      consumed = true;
      await verify(peerDevice.ed25519PublicKey, e2eeAckText(ack), ack.signature);
      return derive(ack, client.key, "c2p");
    },
  };
}

export async function acceptE2ee(
  init: E2eeVerifiedInit,
  self: { networkId: string; proxyId: string; deviceId: string },
  sign: Sign,
) {
  const {
    networkId,
    proxyId,
    bindingId,
    clientDeviceId,
    proxyDeviceId,
    clientEphemeralX25519,
    peerDevice,
  } = init;
  if (
    !init.e2eeRequired ||
    networkId !== self.networkId ||
    proxyId !== self.proxyId ||
    proxyDeviceId !== self.deviceId ||
    clientDeviceId !== peerDevice.deviceId
  )
    throw new Error("E2EE device mismatch");
  await verify(peerDevice.ed25519PublicKey, e2eeInitText(init), init.signature);
  const proxy = await ephemeral();
  const context = {
    networkId,
    proxyId,
    bindingId,
    clientDeviceId,
    proxyDeviceId,
    clientEphemeralX25519,
    proxyEphemeralX25519: proxy.publicKey,
  };
  const ack: E2eeAck = {
    type: "e2ee_ack",
    ...context,
    signature: await sign(e2eeAckText(context)),
  };
  return { ack, channel: await derive(context, proxy.key, "p2c") };
}

type WebCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type Direction = "c2p" | "p2c";
async function derive(m: AckFields, privateKey: WebCryptoKey, tx: Direction) {
  const peer = tx === "c2p" ? m.proxyEphemeralX25519 : m.clientEphemeralX25519;
  const publicKey = await crypto.subtle.importKey("spki", decodeKey(peer), "X25519", false, []);
  const bits = await crypto.subtle.deriveBits(
    { name: "X25519", public: publicKey },
    privateKey,
    256,
  );
  const secret = await crypto.subtle.importKey("raw", bits, "HKDF", false, [
    "deriveKey",
    "deriveBits",
  ]);
  new Uint8Array(bits).fill(0);
  const salt = utf8.encode(JSON.stringify(["da-e2ee-v1", m.networkId, m.bindingId]));
  const params = (label: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt,
    info: utf8.encode(e2eeAckText(m) + "\n" + label),
  });
  const aes = (direction: Direction, kind: "Control" | "Binary") =>
    crypto.subtle.deriveKey(
      params(direction + kind),
      secret,
      { name: "AES-GCM", length: 256 },
      false,
      [direction === tx ? "encrypt" : "decrypt"],
    );
  const media = async () => {
    const base = await crypto.subtle.deriveBits(params("desktopMediaBase"), secret, 256);
    const key = await crypto.subtle.importKey("raw", base, "HKDF", false, ["deriveKey"]);
    new Uint8Array(base).fill(0);
    return key;
  };
  const [c2pControl, p2cControl, c2pBinary, p2cBinary, desktopMediaBase] = await Promise.all([
    aes("c2p", "Control"),
    aes("p2c", "Control"),
    aes("c2p", "Binary"),
    aes("p2c", "Binary"),
    media(),
  ]);
  return new E2eeChannel(m.bindingId, tx, {
    c2p: [c2pControl, c2pBinary],
    p2c: [p2cControl, p2cBinary],
    desktopMediaBase,
  });
}

// Binary WS records avoid base64 inflation for 8 MiB JSON snapshots. The first
// byte cannot be a legacy PTY session-ID length. The complete prefix, including
// the optional, strictly projected desktop route, is the GCM additionalData.
// [00 da 01][direction][kind][id length][route length u16][seq u64] (big endian)
const PREFIX = 16;
const TAG = 16;
const MAX_ROUTE = 4096;
export const E2EE_MAX_FRAME_BYTES = RELAY_BINARY_FRAME_MAX_BYTES + PREFIX + 64 + TAG;
const MAX_SEQ = (1n << 64n) - 1n;
function iv(seq: bigint) {
  const bytes = new Uint8Array(12);
  new DataView(bytes.buffer).setBigUint64(4, seq);
  return bytes;
}

export function readE2eeFrame(bytes: Uint8Array) {
  if (
    bytes.length < PREFIX ||
    bytes[0] !== 0 ||
    bytes[1] !== 0xda ||
    bytes[2] !== 1 ||
    (bytes[3] !== 1 && bytes[3] !== 2) ||
    bytes[4] > 1
  )
    throw new Error("Invalid E2EE header");
  const header = new DataView(bytes.buffer, bytes.byteOffset, PREFIX);
  const seq = header.getBigUint64(8);
  const routeLength = header.getUint16(6);
  const binary = bytes[4] === 1;
  const idEnd = PREFIX + bytes[5];
  const end = idEnd + routeLength;
  const length = bytes.length - end - TAG;
  if (
    seq === 0n ||
    routeLength > MAX_ROUTE ||
    (binary && routeLength) ||
    length < 1 ||
    length > (binary ? RELAY_BINARY_FRAME_MAX_BYTES : RELAY_JSON_MESSAGE_MAX_BYTES)
  )
    throw new Error("Invalid E2EE frame size or sequence");
  const bindingId = BindingIdSchema.parse(decode.decode(bytes.subarray(PREFIX, idEnd)));
  const direction: Direction = bytes[3] === 1 ? "c2p" : "p2c";
  const route = routeLength
    ? DesktopRouteSchema.parse(JSON.parse(decode.decode(bytes.subarray(idEnd, end))))
    : undefined;
  if (route && (route.type === "request") !== (direction === "c2p"))
    throw new Error("Invalid E2EE desktop direction");
  return { bindingId, direction, binary, seq, route, headerLength: end };
}

interface Keys {
  c2p: [WebCryptoKey, WebCryptoKey];
  p2c: [WebCryptoKey, WebCryptoKey];
  desktopMediaBase: WebCryptoKey;
}

// WebCrypto operations may finish out of order. Serialize both directions
// independently and bound queued plaintext and ciphertext on slow devices.
export class E2eeChannel {
  private sent = 0n;
  private received = 0n;
  private sending = Promise.resolve();
  private receiving = Promise.resolve();
  private queuedBytes = 0;
  private queuedFrames = 0;
  private desktopCipher?: DesktopCipher;
  private readonly usedLeaseIds = new Set<string>();
  private compressJson = false;

  constructor(
    readonly bindingId: string,
    private readonly tx: Direction,
    private keys?: Keys,
  ) {}
  enableJsonCompression() {
    if (supportsE2eeDeflateRaw()) this.compressJson = true;
  }
  isJsonCompressionEnabled() {
    return this.compressJson;
  }
  destroy() {
    this.keys = undefined;
    this.desktopCipher?.destroy();
    this.desktopCipher = undefined;
    this.usedLeaseIds.clear();
  }
  desktop(leaseId: string) {
    if (!this.keys) throw new Error("E2EE channel closed");
    if (this.desktopCipher?.leaseId === leaseId) return this.desktopCipher;
    // Never recreate a retired lease with its counters reset. Only the live
    // cipher retains keys. The Proxy generates a fresh random ID on every auth.
    if (!leaseId || this.usedLeaseIds.has(leaseId)) throw new Error("Stale desktop lease");
    this.usedLeaseIds.add(leaseId);
    this.desktopCipher?.destroy();
    this.desktopCipher = new DesktopCipher(
      this.keys.desktopMediaBase,
      this.bindingId,
      leaseId,
      this.tx,
    );
    return this.desktopCipher;
  }
  private ordered<T>(
    side: "sending" | "receiving",
    bytes: number,
    run: (keys: Keys) => Promise<T>,
  ): Promise<T> {
    if (!this.keys || this.queuedFrames >= 4096 || this.queuedBytes + bytes > 32 * 1024 * 1024)
      return Promise.reject(new Error("E2EE queue unavailable"));
    this.queuedBytes += bytes;
    this.queuedFrames++;
    const result = this[side].then(async () => {
      if (!this.keys) throw new Error("E2EE channel closed");
      const value = await run(this.keys);
      if (!this.keys) throw new Error("E2EE channel closed");
      return value;
    });
    const done = () => {
      this.queuedBytes -= bytes;
      this.queuedFrames--;
    };
    this[side] = result.then(done, done);
    return result;
  }

  seal(payload: string | Uint8Array, route?: DesktopRoute) {
    const binary = typeof payload !== "string";
    const bytes = typeof payload === "string" ? utf8.encode(payload) : new Uint8Array(payload);
    return this.ordered("sending", bytes.length, async (keys) => {
      if (
        this.sent >= MAX_SEQ ||
        !bytes.length ||
        bytes.length > (binary ? RELAY_BINARY_FRAME_MAX_BYTES : RELAY_JSON_MESSAGE_MAX_BYTES)
      )
        throw new Error("E2EE payload limit exceeded");
      const plain =
        this.compressJson && !binary && !route && bytes.length >= E2EE_DEFLATE_THRESHOLD_BYTES
          ? ((await compressE2eeJson(bytes, RELAY_JSON_MESSAGE_MAX_BYTES)) ?? bytes)
          : bytes;
      const id = utf8.encode(BindingIdSchema.parse(this.bindingId));
      const routing = route
        ? utf8.encode(JSON.stringify(DesktopRouteSchema.parse(route)))
        : new Uint8Array();
      if (routing.length > MAX_ROUTE || (binary && route)) throw new Error("Invalid E2EE route");
      const end = PREFIX + id.length + routing.length;
      const frame = new Uint8Array(end + plain.length + TAG);
      frame.set([0, 0xda, 1, this.tx === "c2p" ? 1 : 2, Number(binary), id.length]);
      const header = new DataView(frame.buffer);
      header.setUint16(6, routing.length);
      const seq = ++this.sent;
      header.setBigUint64(8, seq);
      frame.set(id, PREFIX);
      frame.set(routing, PREFIX + id.length);
      const encrypted = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: iv(seq), additionalData: frame.subarray(0, end) },
        keys[this.tx][Number(binary)],
        plain.buffer instanceof ArrayBuffer
          ? (plain as Uint8Array<ArrayBuffer>)
          : new Uint8Array(plain),
      );
      frame.set(new Uint8Array(encrypted), end);
      return frame;
    });
  }

  open(frame: Uint8Array) {
    return this.ordered("receiving", frame.byteLength, async (keys) => {
      const { bindingId, direction, seq, binary, route, headerLength } = readE2eeFrame(frame);
      if (bindingId !== this.bindingId || direction === this.tx || seq <= this.received)
        throw new Error("Stale E2EE frame");
      const body = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: iv(seq),
          additionalData: new Uint8Array(frame.subarray(0, headerLength)),
        },
        keys[direction][Number(binary)],
        new Uint8Array(frame.subarray(headerLength)),
      );
      this.received = seq;
      if (binary) return { payload: new Uint8Array(body), route };
      const plain = new Uint8Array(body);
      if (isCompressedE2eeJson(plain)) {
        if (route) throw new Error("Compressed E2EE desktop frame rejected");
        const inflated = await decompressE2eeJson(plain, RELAY_JSON_MESSAGE_MAX_BYTES);
        return { payload: decode.decode(inflated), route };
      }
      return { payload: decode.decode(plain), route };
    });
  }
}

// Default to private. These independent Relay services and admission/liveness
// messages are the only plaintext traffic on an authenticated control socket.
// Inner messages must also pass their original direction and schema checks.
const relayControls = new Set([
  "client_register",
  "client_register_response",
  "proxy_register",
  "proxy_register_response",
  "proxy_list_request",
  "proxy_list_response",
  "proxy_select",
  "proxy_select_response",
  "proxy_remove",
  "proxy_remove_response",
  "proxy_removed",
  "proxy_online",
  "proxy_offline",
  "proxy_disconnect",
  "relay_error",
  "latency_web_relay_ping",
  "latency_web_relay_pong",
  "latency_relay_proxy_request",
  "latency_relay_proxy_response",
  "latency_relay_proxy_ping",
  "latency_relay_proxy_pong",
  "session_sync",
  "remote_desktop_revoke",
  "remote_desktop_stream_start",
]);
export function relayVisible(type: string) {
  return (
    relayControls.has(type) ||
    type.startsWith("relay_client_") ||
    type.startsWith("voice_") ||
    type.startsWith("device_preview_") ||
    type.startsWith("remote_file_") ||
    type.startsWith("agent_delegate_") ||
    type.startsWith("agent_subagent_")
  );
}
