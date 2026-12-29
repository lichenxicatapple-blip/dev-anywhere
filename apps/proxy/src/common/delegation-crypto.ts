import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";
import { z } from "zod";
import {
  DELEGATION_CHUNK_BYTES,
  DELEGATION_RECORD_MAGIC,
  DELEGATION_RECORD_OVERHEAD,
  DelegationFileSchema,
  DelegationModeSchema,
  DelegationTextSchema,
  delegationWireSize,
  type ControlMessage,
} from "@dev-anywhere/shared";
import { signText, type DeviceIdentity } from "./device-identity.js";

type Init = ControlMessage<"agent_delegate_init">;
type Challenge = ControlMessage<"agent_delegate_challenge">;
type Peer = Challenge["source"];
type Hello = Init["hello"];
type Payload = ControlMessage<"agent_delegate_payload">;
type Role = "source" | "target";
const protocol = "da-delegate-v1";
const payloadSchema = z.strictObject({
  text: DelegationTextSchema,
  mode: DelegationModeSchema,
  files: z.array(DelegationFileSchema.extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/u) })),
});

function invalid(): never {
  throw new Error("委派身份或密文验证失败");
}

function decode(value: string) {
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) invalid();
  return bytes;
}

function publicKey(value: string, type: "x25519" | "ed25519") {
  const key = createPublicKey({ key: decode(value), type: "spki", format: "der" });
  if (
    key.asymmetricKeyType !== type ||
    key.export({ type: "spki", format: "der" }).toString("base64url") !== value
  )
    invalid();
  return key;
}

function checkSignature(peer: Peer, text: string, signature: string) {
  if (
    !verify(null, Buffer.from(text), publicKey(peer.ed25519PublicKey, "ed25519"), decode(signature))
  )
    invalid();
}

// Explicit tuples keep the transcript independent of JSON property order and
// make it impossible to serialize the local private keys by spreading a device.
function device(peer: Peer) {
  return [
    peer.networkId,
    peer.deviceId,
    peer.proxyId,
    peer.authEpoch,
    peer.ed25519PublicKey,
    peer.x25519PublicKey,
  ];
}

function checkPeer(local: DeviceIdentity, peer: Peer) {
  if (peer.networkId !== local.networkId) invalid();
  if (local.proxyId === peer.proxyId || local.deviceId === peer.deviceId) {
    if (JSON.stringify(device(local)) !== JSON.stringify(device(peer))) invalid();
  }
  publicKey(peer.x25519PublicKey, "x25519");
}

function ephemeral() {
  const pair = generateKeyPairSync("x25519");
  return {
    privateKey: pair.privateKey,
    ephemeral: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    nonce: randomBytes(32).toString("base64url"),
  };
}

function helloText(
  source: Peer,
  requestId: string,
  route: Pick<Init, "sourceSessionId" | "targetSessionId" | "replyTo" | "sizes">,
  hello: Omit<Hello, "signature">,
) {
  return JSON.stringify([
    protocol,
    "hello",
    device(source),
    requestId,
    route.sourceSessionId,
    route.targetSessionId,
    route.replyTo ?? null,
    route.sizes,
    hello.ephemeral,
    hello.nonce,
  ]);
}

function transcript(
  hello: string,
  target: Peer,
  deliveryId: string,
  answer: Omit<Hello, "signature">,
) {
  return JSON.stringify([
    protocol,
    "answer",
    hello,
    device(target),
    deliveryId,
    answer.ephemeral,
    answer.nonce,
  ]);
}

function seal(key: Buffer, nonce: Buffer, aad: Buffer, bytes: Uint8Array) {
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

function open(key: Buffer, nonce: Buffer, aad: Buffer, bytes: Uint8Array) {
  if (bytes.length < 16) invalid();
  const cipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]);
}

export class DelegationCipher {
  readonly #key: Buffer;
  private readonly context: Buffer;

  constructor(
    private readonly role: Role,
    text: string,
    privateKey: KeyObject,
    remote: string,
  ) {
    this.context = createHash("sha256").update(text).digest();
    const secret = diffieHellman({ privateKey, publicKey: publicKey(remote, "x25519") });
    this.#key = Buffer.from(hkdfSync("sha256", secret, this.context, protocol, 32));
    secret.fill(0);
  }

  private derive(...labels: (number | string)[]) {
    return Buffer.from(hkdfSync("sha256", this.#key, this.context, JSON.stringify(labels), 32));
  }

  proof(purpose: string) {
    return createHmac("sha256", this.derive("receipt")).update(purpose).digest("base64url");
  }

  authentic(purpose: string, proof?: string) {
    const expected = this.proof(purpose);
    return (
      !!proof &&
      Buffer.byteLength(proof) === expected.length &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(proof))
    );
  }

  encrypt(purpose: string, value: unknown, peerId = "") {
    const nonce = randomBytes(12);
    const key = this.derive("control", this.role, purpose, peerId);
    const bytes = seal(key, nonce, this.context, Buffer.from(JSON.stringify(value)));
    return { ciphertext: Buffer.concat([nonce, bytes]).toString("base64url") };
  }

  decrypt(purpose: string, sealed: { ciphertext: string }, peerId = ""): unknown {
    const data = decode(sealed.ciphertext);
    const sender = this.role === "target" ? "source" : "target";
    const key = this.derive("control", sender, purpose, peerId);
    return JSON.parse(
      open(key, data.subarray(0, 12), this.context, data.subarray(12)).toString("utf8"),
    );
  }

  payloadText(ciphertext: string) {
    return JSON.stringify([
      protocol,
      "payload",
      this.context.toString("base64url"),
      createHash("sha256").update(ciphertext).digest("base64url"),
    ]);
  }

  // A retry has a new streamId, and P2P has its own peerId. Even when the
  // receiver resumes at a previously sent offset the key/nonce pair is fresh.
  records(attempt: string, index: number, size: number) {
    const key = this.derive("attachment", attempt, index, size);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(DELEGATION_RECORD_MAGIC);
    const nonce = (offset: number, length: number) => {
      if (
        offset < 0 ||
        offset >= size ||
        offset % DELEGATION_CHUNK_BYTES ||
        length !== Math.min(size - offset, DELEGATION_CHUNK_BYTES)
      )
        invalid();
      const iv = Buffer.alloc(12);
      iv.writeUInt32BE(index);
      iv.writeBigUInt64BE(BigInt(offset), 4);
      return iv;
    };
    return {
      encrypt(offset: number, data: Uint8Array) {
        return Buffer.concat([header, seal(key, nonce(offset, data.length), header, data)]);
      },
      decrypt(offset: number, record: Uint8Array) {
        const iv = nonce(offset, record.length - DELEGATION_RECORD_OVERHEAD);
        if (!header.equals(record.subarray(0, 4))) invalid();
        return open(key, iv, header, record.subarray(4));
      },
    };
  }
}

// The sender initially knows the target session only. It signs the resolved
// device, both fresh ECDH keys and the delivery ID in the final payload.
export function initiateDelegation(
  local: DeviceIdentity,
  request: ControlMessage<"agent_delegate_send">,
  hashes: string[],
) {
  const { requestId, sourceSessionId, targetSessionId, replyTo, replyProof, mode, text, files } =
    request;
  if (hashes.length !== files.length) invalid();
  const route = {
    sourceSessionId,
    targetSessionId,
    replyTo,
    sizes: files.map((f) => delegationWireSize(f.size)),
  };
  const { privateKey, ...offer } = ephemeral();
  const hello = helloText(local, requestId, route, offer);
  const init: Init = {
    type: "agent_delegate_init",
    requestId,
    ...route,
    replyProof,
    hello: { ...offer, signature: signText(local, hello) },
  };
  return {
    init,
    finish(ready: ControlMessage<"agent_delegate_ready">) {
      if (!ready.security || ready.requestId !== requestId) invalid();
      const {
        deliveryId,
        security: { target, answer },
      } = ready;
      if (target.proxyId !== ready.targetProxyId) invalid();
      checkPeer(local, target);
      const exchange = transcript(hello, target, deliveryId, answer);
      checkSignature(target, exchange, answer.signature);
      const cipher = new DelegationCipher("source", exchange, privateKey, answer.ephemeral);
      const { ciphertext } = cipher.encrypt("payload", {
        text,
        mode,
        files: files.map((f, i) => ({ ...f, sha256: hashes[i] })),
      });
      const payload: Payload = {
        type: "agent_delegate_payload",
        deliveryId,
        requestId,
        ciphertext,
        signature: signText(local, cipher.payloadText(ciphertext)),
      };
      return { cipher, payload };
    },
  };
}

export function answerDelegation(local: DeviceIdentity, challenge: Challenge) {
  const { deliveryId, messageId, source, hello, targetProxyId, sizes } = challenge;
  if (targetProxyId !== local.proxyId) invalid();
  checkPeer(local, source);
  const signed = helloText(source, messageId, challenge, hello);
  checkSignature(source, signed, hello.signature);
  const { privateKey, ...response } = ephemeral();
  const exchange = transcript(signed, local, deliveryId, response);
  const cipher = new DelegationCipher("target", exchange, privateKey, hello.ephemeral);
  return {
    answer: { ...response, signature: signText(local, exchange) },
    cipher,
    accept(payload: Payload) {
      if (payload.deliveryId !== deliveryId || payload.requestId !== messageId) invalid();
      checkSignature(source, cipher.payloadText(payload.ciphertext), payload.signature);
      const { text, mode, files } = payloadSchema.parse(cipher.decrypt("payload", payload));
      if (
        (!text && !files.length) ||
        files.length !== sizes.length ||
        files.some((file, index) => delegationWireSize(file.size) !== sizes[index])
      )
        invalid();
      const message: ControlMessage<"agent_delegate_prepare"> = {
        type: "agent_delegate_prepare",
        messageId,
        deliveryId,
        sourceProxyId: source.proxyId,
        targetProxyId,
        sourceSessionId: challenge.sourceSessionId,
        targetSessionId: challenge.targetSessionId,
        replyTo: challenge.replyTo,
        replyProof: challenge.replyProof,
        text,
        mode,
        files,
      };
      return { message, hashes: files.map((file) => file.sha256) };
    },
  };
}
