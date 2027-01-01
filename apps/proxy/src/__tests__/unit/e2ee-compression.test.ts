import { describe, expect, it } from "vitest";
import { readE2eeFrame, startE2ee, type E2eeAck } from "@dev-anywhere/shared";
import { ProxyE2ee } from "../../serve/e2ee.js";
import { generateDeviceKeys, signText, type DeviceIdentity } from "../../common/device-identity.js";

function makeDevice(deviceId: string) {
  const keys = generateDeviceKeys();
  return {
    summary: {
      deviceId,
      authEpoch: 1,
      ed25519PublicKey: keys.ed25519PublicKey,
      x25519PublicKey: keys.x25519PublicKey,
    },
    sign: (text: string) => signText(keys, text),
    identity: {
      version: 1,
      relayUrl: "wss://relay.example.test",
      networkId: "home",
      proxyId: "proxy-1",
      deviceId,
      authEpoch: 1,
      ...keys,
    } satisfies DeviceIdentity,
  };
}

describe("ProxyE2ee per-binding JSON compression negotiation", () => {
  it("compresses large responses only for bindings that opted in via e2eeDeflate", async () => {
    const proxyDev = makeDevice("proxy-dev");
    const modernClient = makeDevice("modern-browser");
    const legacyClient = makeDevice("legacy-browser");
    const outbound: Uint8Array[] = [];
    const acks: E2eeAck[] = [];
    const delivered: Record<string, unknown>[] = [];

    const proxyE2ee = new ProxyE2ee(
      proxyDev.identity,
      (wire) => {
        if (typeof wire === "string") {
          const parsed = JSON.parse(wire) as E2eeAck;
          if (parsed.type === "e2ee_ack") acks.push(parsed);
        } else {
          outbound.push(wire);
        }
      },
      (msg) => delivered.push(msg),
    );

    const handshake = async (client: ReturnType<typeof makeDevice>, bindingId: string) => {
      const s = await startE2ee(
        {
          networkId: "home",
          proxyId: "proxy-1",
          bindingId,
          clientDeviceId: client.summary.deviceId,
          e2eeRequired: true,
          peerDevice: proxyDev.summary,
        },
        client.sign,
      );
      proxyE2ee.control({
        ...s.init,
        clientId: bindingId,
        e2eeRequired: true,
        peerDevice: client.summary,
      });
      await waitFor(() => acks.some((a) => a.bindingId === bindingId));
      const ack = acks.find((a) => a.bindingId === bindingId)!;
      return s.finish(ack);
    };

    const modern = await handshake(modernClient, "binding-modern");
    const legacy = await handshake(legacyClient, "binding-legacy");

    // Modern client negotiates on session_subscribe; legacy client does not.
    proxyE2ee.frame(
      await modern.seal(
        JSON.stringify({
          type: "session_subscribe",
          sessionId: "s1",
          requestId: "req-modern",
          e2eeDeflate: true,
        }),
      ),
    );
    proxyE2ee.frame(
      await legacy.seal(
        JSON.stringify({
          type: "session_subscribe",
          sessionId: "s1",
          requestId: "req-legacy",
        }),
      ),
    );
    await waitFor(() => delivered.length === 2);
    expect(delivered[0].e2eeDeflate).toBeUndefined();

    let ansi = "";
    for (let i = 0; i < 3000; i++) {
      ansi += `\x1b[38;2;130;170;255m┃\x1b[0m Line ${i}: repeated terminal content\r\n`;
    }
    const modernReqId = delivered[0].requestId as string;
    const legacyReqId = delivered[1].requestId as string;
    const modernPayload = JSON.stringify({
      type: "session_snapshot",
      sessionId: "s1",
      cols: 120,
      rows: 40,
      data: ansi,
      outputSeq: 1,
      requestId: modernReqId,
    });
    const legacyPayload = JSON.stringify({
      type: "session_snapshot",
      sessionId: "s1",
      cols: 120,
      rows: 40,
      data: ansi,
      outputSeq: 1,
      requestId: legacyReqId,
    });

    expect(proxyE2ee.raw(modernPayload)).toBe(true);
    expect(proxyE2ee.raw(legacyPayload)).toBe(true);
    await waitFor(() => outbound.length === 2);

    const modernFrame = outbound.find((f) => readE2eeFrame(f).bindingId === "binding-modern")!;
    const legacyFrame = outbound.find((f) => readE2eeFrame(f).bindingId === "binding-legacy")!;
    expect(modernFrame.byteLength).toBeLessThan(legacyFrame.byteLength / 10);

    const modernReply = JSON.parse((await modern.open(modernFrame)).payload as string);
    const legacyReply = JSON.parse((await legacy.open(legacyFrame)).payload as string);
    expect(modernReply.requestId).toBe("req-modern");
    expect(modernReply.data).toBe(ansi);
    expect(legacyReply.requestId).toBe("req-legacy");
    expect(legacyReply.data).toBe(ansi);

    proxyE2ee.destroy();
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}
