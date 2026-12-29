import { createHash, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DELEGATION_CHUNK_BYTES as chunk,
  DELEGATION_RECORD_OVERHEAD as overhead,
  RelayControlSchema,
  delegationPlainSize,
  delegationWireSize,
  isClientToProxyRelayControlType,
  isProxyToClientRelayControlType,
  type ControlMessage,
} from "@dev-anywhere/shared";
import { answerDelegation, initiateDelegation } from "#src/common/delegation-crypto.js";
import { generateDeviceKeys, type DeviceIdentity } from "#src/common/device-identity.js";

type Challenge = ControlMessage<"agent_delegate_challenge">;
type Ready = ControlMessage<"agent_delegate_ready">;

function device(proxyId: string): DeviceIdentity {
  return {
    version: 1,
    relayUrl: "ws://localhost",
    networkId: "network",
    proxyId,
    deviceId: randomUUID(),
    authEpoch: 3,
    ...generateDeviceKeys(),
  };
}

function publicDevice(d: DeviceIdentity): Challenge["source"] {
  const { networkId, proxyId, deviceId, authEpoch, ed25519PublicKey, x25519PublicKey } = d;
  return { networkId, proxyId, deviceId, authEpoch, ed25519PublicKey, x25519PublicKey };
}

const a = device("a");
const b = device("b");
const file = { fileName: "note.txt", size: 3, mtimeMs: 13 };
const sha256 = createHash("sha256").update("abc").digest("hex");
const request: ControlMessage<"agent_delegate_send"> = {
  type: "agent_delegate_send",
  requestId: randomUUID(),
  sourceSessionId: "origin",
  targetSessionId: "recipient",
  text: "hello",
  files: [file],
  mode: "directive",
  replyTo: randomUUID(),
};

function exchange(input = request) {
  const source = initiateDelegation(a, input, [sha256]);
  const { requestId, sourceSessionId, targetSessionId, replyTo, sizes, hello } = source.init;
  const challenge: Challenge = {
    type: "agent_delegate_challenge",
    messageId: requestId,
    deliveryId: randomUUID(),
    targetProxyId: b.proxyId,
    sourceSessionId,
    targetSessionId,
    replyTo,
    replyProof: randomBytes(32).toString("base64url"),
    sizes,
    hello,
    source: publicDevice(a),
  };
  const target = answerDelegation(b, challenge);
  const ready: Ready = {
    type: "agent_delegate_ready",
    targetProxyId: b.proxyId,
    deliveryId: challenge.deliveryId,
    requestId,
    security: { target: publicDevice(b), answer: target.answer },
  };
  return { source, challenge, target, ready };
}

describe("authenticated delegation", () => {
  it("keeps private and legacy fields out of every handshake frame and both browser directions", () => {
    const { source, challenge, target, ready } = exchange();
    const { payload } = source.finish(ready);
    for (const frame of [source.init, challenge, ready, payload]) {
      expect(RelayControlSchema.parse(frame)).toEqual(frame);
      expect(isClientToProxyRelayControlType(frame.type)).toBe(false);
      expect(isProxyToClientRelayControlType(frame.type)).toBe(false);
      expect(RelayControlSchema.safeParse({ ...frame, text: "fallback" }).success).toBe(false);
      expect(RelayControlSchema.safeParse({ ...frame, files: [file] }).success).toBe(false);
      for (const d of [a, b]) {
        expect(JSON.stringify(frame)).not.toContain(d.ed25519PrivateKey);
        expect(JSON.stringify(frame)).not.toContain(d.x25519PrivateKey);
      }
    }
    expect(RelayControlSchema.safeParse({ ...challenge, source: a }).success).toBe(false);
    expect(target.accept(payload)).toMatchObject({
      message: { text: request.text, mode: request.mode, files: [file] },
      hashes: [sha256],
    });
  });

  it("authenticates source device, route, reply, ephemeral key, nonce and wire sizes", () => {
    const { challenge } = exchange();
    const { source, hello } = challenge;
    for (const change of [
      { source: { ...source, networkId: "other" } },
      { source: { ...source, deviceId: b.deviceId } },
      { source: { ...source, proxyId: "other" } },
      { source: { ...source, authEpoch: source.authEpoch + 1 } },
      { source: { ...source, ed25519PublicKey: b.ed25519PublicKey } },
      { source: { ...source, x25519PublicKey: b.x25519PublicKey } },
      { source: { ...source, x25519PublicKey: a.ed25519PublicKey } },
      { messageId: randomUUID() },
      { sourceSessionId: "other" },
      { targetSessionId: "other" },
      { targetProxyId: "other" },
      { replyTo: undefined },
      { sizes: [] },
      { hello: { ...hello, ephemeral: b.x25519PublicKey } },
      { hello: { ...hello, nonce: randomBytes(32).toString("base64url") } },
    ])
      expect(() => answerDelegation(b, { ...challenge, ...change })).toThrow();
    expect(() => answerDelegation({ ...b, networkId: "other" }, challenge)).toThrow();
    expect(() => answerDelegation({ ...b, deviceId: a.deviceId }, challenge)).toThrow();
  });

  it("binds the resolved target and delivery to the answer and final signed payload", () => {
    const { source, ready, challenge, target } = exchange();
    const { target: peer, answer } = ready.security!;
    for (const change of [
      { security: undefined },
      { targetProxyId: "other" },
      { deliveryId: randomUUID() },
      { requestId: randomUUID() },
      { security: { target: { ...peer, authEpoch: 5 }, answer } },
      { security: { target: { ...peer, x25519PublicKey: a.x25519PublicKey }, answer } },
      { security: { target: peer, answer: { ...answer, ephemeral: a.x25519PublicKey } } },
      { security: { target: peer, answer: { ...answer, nonce: source.init.hello.nonce } } },
    ])
      expect(() => source.finish({ ...ready, ...change })).toThrow();
    const { payload } = source.finish(ready);
    const replay = answerDelegation(b, challenge);
    expect(() => replay.accept(payload)).toThrow();
    expect(() => target.accept({ ...payload, deliveryId: randomUUID() })).toThrow();
    expect(() => target.accept({ ...payload, requestId: randomUUID() })).toThrow();
    expect(() => target.accept({ ...payload, ciphertext: payload.ciphertext + "A" })).toThrow();
  });

  it("checks the decrypted manifest and terminal input even with a valid device signature", () => {
    for (const change of [
      { text: "prompt\x1b[6n" },
      { files: [{ ...file, fileName: "../other" }] },
    ]) {
      const { source, target, ready } = exchange({ ...request, ...change });
      expect(() => target.accept(source.finish(ready).payload)).toThrow();
    }
  });

  it("separates signal directions, types, peers and authenticated receipts", () => {
    const { source, ready, target } = exchange();
    const { cipher } = source.finish(ready);
    const peerId = randomUUID();
    const sealed = cipher.encrypt("offer", "sdp", peerId);
    expect(target.cipher.decrypt("offer", sealed, peerId)).toBe("sdp");
    expect(() => target.cipher.decrypt("offer", sealed, randomUUID())).toThrow();
    expect(() => target.cipher.decrypt("answer", sealed, peerId)).toThrow();
    expect(() => cipher.decrypt("offer", sealed, peerId)).toThrow();
    const proof = target.cipher.proof("accepted");
    expect(cipher.authentic("accepted", proof)).toBe(true);
    expect(cipher.authentic("result:delivered", proof)).toBe(false);
    expect(cipher.authentic("commit", proof)).toBe(false);
  });

  it("authenticates every full record, final tail, offset, file and transport generation", () => {
    const { source, ready, target } = exchange();
    const { cipher } = source.finish(ready);
    const peerId = randomUUID();
    const streamId = "delegate:" + randomUUID();
    const size = 2 * chunk + 1;
    const send = cipher.records(peerId, 0, size);
    const receive = target.cipher.records(peerId, 0, size);
    const bytes = randomBytes(chunk);
    const record = send.encrypt(0, bytes);
    expect(record).toHaveLength(chunk + overhead);
    expect(receive.decrypt(0, record).equals(bytes)).toBe(true);
    const last = send.encrypt(2 * chunk, Buffer.from([7]));
    expect(receive.decrypt(2 * chunk, last)).toEqual(Buffer.from([7]));
    expect(() => receive.decrypt(chunk, record)).toThrow();
    expect(() => receive.decrypt(0, record.subarray(1))).toThrow();
    expect(() => send.encrypt(1, bytes)).toThrow();
    expect(() => send.encrypt(chunk, Buffer.from([1]))).toThrow();
    for (const other of [
      target.cipher.records(peerId, 1, size),
      target.cipher.records(peerId, 0, size + 1),
      target.cipher.records(streamId, 0, size),
      exchange().target.cipher.records(peerId, 0, size),
    ])
      expect(() => other.decrypt(0, record)).toThrow();
    const retry = cipher.records(streamId, 0, size).encrypt(0, bytes);
    expect(retry.equals(record)).toBe(false);
    record[0] ^= 1;
    expect(() => receive.decrypt(0, record)).toThrow();
  });

  it("maps only complete record layouts back to a plaintext quota", () => {
    for (const size of [0, 1, chunk - 1, chunk, chunk + 1, 2 ** 35]) {
      expect(delegationPlainSize(delegationWireSize(size))).toBe(size);
    }
    for (const bytes of [1, overhead, chunk + overhead + 1, chunk + 2 * overhead])
      expect(delegationPlainSize(bytes)).toBeUndefined();
    expect(() => delegationWireSize(Number.MAX_SAFE_INTEGER)).toThrow();
  });
});
