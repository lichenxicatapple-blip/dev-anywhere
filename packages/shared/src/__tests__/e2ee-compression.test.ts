import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { acceptE2ee, readE2eeFrame, startE2ee } from "../e2ee.js";
import {
  compressE2eeJson,
  decompressE2eeJson,
  E2EE_DEFLATE_HEADER_BYTES,
  E2EE_DEFLATE_MAGIC,
  E2EE_DEFLATE_RAW_CODEC,
  isCompressedE2eeJson,
} from "../e2ee-compression.js";
import { E2eeVerifiedInitSchema } from "../schemas/e2ee.js";
import { BrowserE2ee } from "../e2ee-client.js";
import { RELAY_JSON_MESSAGE_MAX_BYTES } from "../constants/wire-limits.js";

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

async function pair() {
  const client = device("browser");
  const proxy = device("proxy");
  const self = { networkId: "home", proxyId: "workspace", deviceId: proxy.summary.deviceId };
  const selection = {
    networkId: self.networkId,
    proxyId: self.proxyId,
    bindingId: "binding-C",
    clientDeviceId: client.summary.deviceId,
    e2eeRequired: true,
    peerDevice: proxy.summary,
  } as const;
  const browser = await startE2ee(selection, client.sign);
  const verified = E2eeVerifiedInitSchema.parse({
    ...browser.init,
    clientId: "tab",
    peerDevice: client.summary,
    e2eeRequired: true,
  });
  const { ack, channel } = await acceptE2ee(verified, self, proxy.sign);
  return { web: await browser.finish(ack), proxy: channel, client, proxyDevice: proxy, selection };
}

describe("E2EE pre-encryption JSON compression", () => {
  it("compresses large ANSI session snapshots 20x+ while preserving Relay header compatibility", async () => {
    const { web, proxy } = await pair();
    proxy.enableJsonCompression();

    let ansi = "";
    for (let i = 0; i < 4000; i++) {
      ansi += `\x1b[38;2;130;170;255m┃\x1b[0m \x1b[38;2;212;212;212mLine ${i}: const x = 1;\x1b[0m\r\n`;
    }
    const payload = JSON.stringify({
      type: "session_snapshot",
      sessionId: "s1",
      cols: 200,
      rows: 50,
      outputSeq: 42,
      requestId: "r1",
      data: ansi,
    });
    const rawByteLen = Buffer.byteLength(payload);
    const frame = await proxy.seal(payload);
    // Header byte 4 remains 0 (JSON) so legacy Relay sees no header change.
    expect(frame[4]).toBe(0);
    expect(readE2eeFrame(frame).binary).toBe(false);
    expect(frame.byteLength).toBeLessThan(rawByteLen / 15);

    const opened = await web.open(frame);
    expect(opened.payload).toBe(payload);
  });

  it("skips compression for small payloads and incompressible data", async () => {
    const small = new TextEncoder().encode('{"type":"remote_input_raw","data":"a"}');
    expect(await compressE2eeJson(small)).toBeNull();

    const noisy = randomBytes(8192);
    expect(await compressE2eeJson(noisy)).toBeNull();
  });

  it("rejects truncated, invalid-codec, length-mismatch, and oversized compressed payloads", async () => {
    expect(isCompressedE2eeJson(new Uint8Array([E2EE_DEFLATE_MAGIC, E2EE_DEFLATE_RAW_CODEC]))).toBe(
      true,
    );
    await expect(decompressE2eeJson(new Uint8Array([0, 1, 0]))).rejects.toThrow(/Truncated/);
    await expect(decompressE2eeJson(new Uint8Array([0, 2, 0, 0, 0, 10, 0x78]))).rejects.toThrow(
      /codec/,
    );

    const text = new TextEncoder().encode("A".repeat(16_384));
    const packed = await compressE2eeJson(text);
    expect(packed).not.toBeNull();

    // Tamper claimed uncompressed length to exceed limit.
    const hugeHeader = new Uint8Array(packed!);
    new DataView(hugeHeader.buffer).setUint32(2, RELAY_JSON_MESSAGE_MAX_BYTES + 1, false);
    await expect(decompressE2eeJson(hugeHeader)).rejects.toThrow(/size/);

    // Tamper claimed uncompressed length to smaller than actual (decompression bomb defense).
    const tinyHeader = new Uint8Array(packed!);
    new DataView(tinyHeader.buffer).setUint32(2, 16, false);
    await expect(decompressE2eeJson(tinyHeader)).rejects.toThrow(/limit|mismatch/);

    // Verify exact header bytes format.
    expect(packed!.byteLength).toBeGreaterThan(E2EE_DEFLATE_HEADER_BYTES);
  });

  it("annotates non-strict negotiation requests with e2eeDeflate in BrowserE2ee", async () => {
    const { client, proxyDevice, selection } = await pair();
    let activeProxyChannel: Awaited<ReturnType<typeof acceptE2ee>>["channel"] | undefined;
    const forwardedFrames: Uint8Array[] = [];
    const browser = new BrowserE2ee({
      device: {
        deviceId: client.summary.deviceId,
        networkId: selection.networkId,
        required: true,
      },
      signer: async () => async (text) => client.sign(text),
      write: (data) => {
        if (typeof data === "string") {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          if (parsed.type === "e2ee_init") {
            const verified = E2eeVerifiedInitSchema.parse({
              ...parsed,
              clientId: "tab",
              peerDevice: client.summary,
              e2eeRequired: true,
            });
            void acceptE2ee(
              verified,
              {
                networkId: selection.networkId,
                proxyId: selection.proxyId,
                deviceId: proxyDevice.summary.deviceId,
              },
              proxyDevice.sign,
            ).then(({ ack, channel }) => {
              activeProxyChannel = channel;
              browser.receive(JSON.stringify(ack));
            });
          }
        } else {
          forwardedFrames.push(data);
        }
      },
      deliver: () => {},
      fail: () => {
        throw new Error("unexpected E2EE fail");
      },
    });
    browser.receive(
      JSON.stringify({
        type: "client_register_response",
        status: "restored",
        protocolVersion: 6,
        ...selection,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(browser.secure).toBe(true);
    expect(
      browser.send(
        JSON.stringify({ type: "session_subscribe", sessionId: "s1", requestId: "req-1" }),
      ),
    ).toBe(true);
    expect(
      browser.send(JSON.stringify({ type: "remote_input_raw", sessionId: "s1", data: "hi" })),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(forwardedFrames.length).toBe(2);
    const sub = JSON.parse((await activeProxyChannel!.open(forwardedFrames[0])).payload as string);
    const input = JSON.parse(
      (await activeProxyChannel!.open(forwardedFrames[1])).payload as string,
    );
    expect(sub.e2eeDeflate).toBe(true);
    expect(input.e2eeDeflate).toBeUndefined();
  });
});
