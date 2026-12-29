import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it, expect } from "vitest";
import { startE2ee, acceptE2ee, e2eeAckText, e2eeInitText, readE2eeFrame } from "../e2ee.js";
import { desktopRoute, verifyDesktopRoute } from "../e2ee-desktop.js";
import { E2eeVerifiedInitSchema } from "../schemas/e2ee.js";
import {
  encodeDevicePreviewH264HttpPacket,
  decodeDevicePreviewH264HttpPacketHeader,
  DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES,
} from "../device-preview-frame.js";

function device(deviceId: string) {
  const signing = generateKeyPairSync("ed25519");
  const agreement = generateKeyPairSync("x25519");
  const spki = { type: "spki", format: "der" } as const;
  return {
    summary: {
      deviceId,
      authEpoch: 1,
      ed25519PublicKey: signing.publicKey.export(spki).toString("base64url"),
      x25519PublicKey: agreement.publicKey.export(spki).toString("base64url"),
    },
    sign: (text: string) => sign(null, Buffer.from(text), signing.privateKey).toString("base64url"),
  };
}
const client = device("browser");
const proxy = device("proxy");
const self = { networkId: "home", proxyId: "workspace", deviceId: proxy.summary.deviceId };
const selection = {
  networkId: self.networkId,
  proxyId: self.proxyId,
  bindingId: "binding-A",
  clientDeviceId: client.summary.deviceId,
  e2eeRequired: true,
  peerDevice: proxy.summary,
} as const;
async function init() {
  const browser = await startE2ee(selection, client.sign);
  const verified = E2eeVerifiedInitSchema.parse({
    ...browser.init,
    clientId: "tab",
    peerDevice: client.summary,
    e2eeRequired: true,
  });
  return { browser, verified };
}
async function pair() {
  const { browser, verified } = await init();
  const { ack, channel } = await acceptE2ee(verified, self, proxy.sign);
  return { web: await browser.finish(ack), proxy: channel };
}

describe("binding E2EE", () => {
  it("authenticates both fresh ephemeral keys, participants, network and binding", async () => {
    const first = await init();
    const next = await init();
    expect(first.verified.clientEphemeralX25519).not.toEqual(next.verified.clientEphemeralX25519);
    expect(e2eeInitText(first.verified)).toMatch(/^da-e2ee-init-v1\n/);
    const other = device("browser");
    for (const changed of [
      { networkId: "other" },
      { proxyId: "other" },
      { proxyDeviceId: "other" },
      { bindingId: "binding-B" },
      { clientDeviceId: "other" },
      { peerDevice: other.summary },
      { clientEphemeralX25519: next.verified.clientEphemeralX25519 },
    ])
      await expect(
        acceptE2ee({ ...first.verified, ...changed }, self, proxy.sign),
      ).rejects.toThrow();
    const a = await acceptE2ee(first.verified, self, proxy.sign);
    const b = await acceptE2ee(next.verified, self, proxy.sign);
    expect(e2eeAckText(a.ack)).toMatch(/^da-e2ee-ack-v1\n/);
    expect(a.ack.proxyEphemeralX25519).not.toEqual(b.ack.proxyEphemeralX25519);
    await expect(first.browser.finish(b.ack)).rejects.toThrow();
    await expect(
      first.browser.finish({ ...a.ack, proxyEphemeralX25519: b.ack.proxyEphemeralX25519 }),
    ).rejects.toThrow();
    await next.browser.finish(b.ack);
    await expect(next.browser.finish(b.ack)).rejects.toThrow();
  });

  it("orders binary and JSON records together, with independent directions, and retires queued work", async () => {
    const { web, proxy } = await pair();
    const source = new Uint8Array([33, 3, 4, 5]);
    const batch = Array.from({ length: 100 }, (_, i) => (i % 2 ? "中文" + i : source));
    const frames = await Promise.all(batch.map((value) => web.seal(value)));
    const replies = await Promise.all(batch.map((value) => proxy.seal(value)));
    const seq = batch.map((_, i) => BigInt(i + 1));
    expect(frames.map((f) => readE2eeFrame(f).seq)).toEqual(seq);
    expect(replies.map((f) => readE2eeFrame(f).seq)).toEqual(seq);
    expect(frames[0].slice(-20)).not.toEqual(replies[0].slice(-20));
    const decoded = await Promise.all(frames.map((f) => proxy.open(f)));
    expect(decoded.map((d) => d.payload)).toEqual(batch);
    await expect(proxy.open(frames[99])).rejects.toThrow();
    await expect(web.open(frames[0])).rejects.toThrow();
    await expect(web.open(replies[99])).resolves.toMatchObject({ payload: batch[99] });
    await expect(web.open(replies[98])).rejects.toThrow();
    const pending = web.seal("never deliver");
    web.destroy();
    await expect(pending).rejects.toThrow();
    await expect(web.seal("retired")).rejects.toThrow();
    expect(() => web.desktop("lease")).toThrow();
  });

  it("authenticates the exact routing header, rejects foreign ciphertext and only commits authenticated sequences", async () => {
    const { web, proxy } = await pair();
    const body = {
      type: "remote_desktop_request",
      scope: { bindingId: "binding-A", proxyId: "workspace" },
      requestId: "call-1",
      remoteDesktopVersions: [6],
      action: {
        kind: "auth",
        method: "system_password",
        username: "private",
        password: "private",
        quality: "auto",
      },
    } as const;
    const request = { ...body, remoteDesktopVersions: [6] };
    const route = desktopRoute(request);
    const wire = await web.seal(JSON.stringify(request), route);
    const header = readE2eeFrame(wire);
    expect(header.route).toEqual({
      type: "request",
      requestId: "call-1",
      remoteDesktopVersions: [6],
      action: { kind: "auth" },
    });
    expect(Buffer.from(wire).includes("private")).toBe(false);
    expect(() => verifyDesktopRoute({ ...request, requestId: "call-2" }, header.route)).toThrow();
    const requestByte = Buffer.from(wire).indexOf("call-1");
    expect(requestByte).toBeGreaterThan(0);
    for (const byte of [3, 4, 8, 16, requestByte, header.headerLength, wire.length - 1]) {
      const corrupt = wire.slice();
      corrupt[byte] ^= 1;
      await expect(proxy.open(corrupt)).rejects.toThrow();
    }
    const other = await pair();
    await expect(other.proxy.open(wire)).rejects.toThrow();
    expect((await proxy.open(wire)).payload).toEqual(JSON.stringify(request));
    await expect(proxy.open(wire)).rejects.toThrow();
  });

  it("separates HTTP and P2P copies of an IDR and authenticates the lease, path, stream, display and packet fields", async () => {
    const { web, proxy } = await pair();
    const producer = proxy.desktop("lease");
    const viewer = web.desktop("lease");
    const packet = {
      annexB: new Uint8Array([0, 0, 0, 1, 101, 11, 12, 13]),
      configuration: false,
      keyframe: true,
      durationMs: 16,
      packetSequence: 7,
    };
    const http = await producer.packet("relay", 1, "http1", packet);
    const direct = await producer.packet("p2p", 1, "peer", packet);
    expect(http.annexB).not.toEqual(direct.annexB);
    expect(http.annexB.byteLength).toBe(packet.annexB.length + 16);
    const bytes = encodeDevicePreviewH264HttpPacket(http, true);
    const header = bytes.subarray(0, DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES);
    expect(decodeDevicePreviewH264HttpPacketHeader(header)).toBeNull();
    expect(decodeDevicePreviewH264HttpPacketHeader(header, true)?.annexBLength).toBe(
      http.annexB.length,
    );
    expect(
      decodeDevicePreviewH264HttpPacketHeader(
        encodeDevicePreviewH264HttpPacket(packet).subarray(0, header.length),
        true,
      ),
    ).toBeNull();
    await expect(producer.packet("relay", 1, "http2", packet)).rejects.toThrow();
    await expect(
      producer.packet("relay", 1, "http2", { ...packet, packetSequence: 2 ** 32 }),
    ).rejects.toThrow();
    await expect(viewer.packet("p2p", 1, "http1", http)).rejects.toThrow();
    await expect(viewer.packet("relay", 2, "http1", http)).rejects.toThrow();
    await expect(viewer.packet("relay", 1, "http2", http)).rejects.toThrow();
    for (const changed of [
      { durationMs: 18 },
      { keyframe: false },
      { configuration: true },
      { packetSequence: 8 },
    ])
      await expect(viewer.packet("relay", 1, "http1", { ...http, ...changed })).rejects.toThrow();
    expect(await viewer.packet("relay", 1, "http1", http)).toEqual(packet);
    expect(await viewer.packet("p2p", 1, "peer", direct)).toEqual(packet);
    await expect(viewer.packet("relay", 1, "http1", http)).rejects.toThrow();
    const newViewer = web.desktop("other");
    expect(() => web.desktop("lease")).toThrow();
    await expect(newViewer.packet("relay", 1, "http1", http)).rejects.toThrow();
    await expect(viewer.sealInput({})).rejects.toThrow();
  });

  it("authenticates direct input, ACKs and their independent sequences", async () => {
    const { web, proxy } = await pair();
    const c = web.desktop("lease");
    const p = proxy.desktop("lease");
    const event = { input: { kind: "key", code: "MetaLeft" }, inputSeq: 1 };
    const frame = await c.sealInput(event);
    expect(frame).not.toContain("MetaLeft");
    await expect(c.openInput(frame)).rejects.toThrow();
    await expect(p.openInput(frame.replace(/^1\./u, "2."))).rejects.toThrow();
    expect(await p.openInput(frame)).toEqual(event);
    await expect(p.openInput(frame)).rejects.toThrow();
    await expect(p.openInput(JSON.stringify(event))).rejects.toThrow();
    const ack = await p.sealInput({ ok: true });
    expect(await c.openInput(ack)).toEqual({ ok: true });
    await expect(c.openInput(ack)).rejects.toThrow();
    proxy.destroy();
    await expect(p.sealInput({ ok: true })).rejects.toThrow();
  });
});
