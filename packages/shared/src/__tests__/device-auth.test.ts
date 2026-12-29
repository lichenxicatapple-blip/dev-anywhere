import { describe, expect, it } from "vitest";
import {
  clientSessionText,
  pairClaimText,
  pairGrantText,
  pairRequestText,
  proxyTicketText,
  sasCode,
} from "../device-auth.js";

describe("device authentication wire format", () => {
  const challenge = { networkId: "n", challengeId: "c", nonce: "nonce" };
  const keys = { ed25519PublicKey: "ed", x25519PublicKey: "x" };
  const pair = {
    ...keys,
    networkId: "n",
    pairId: "pair",
    serverNonce: "server",
    deviceName: "办公室",
    osName: "macOS",
    expiresAt: 123,
  };

  it("uses the exact LF-delimited transcripts, including absent fields", () => {
    expect(clientSessionText({ ...challenge, ...keys })).toBe(
      "da-client-session-v1\nn\nc\nnonce\ned\nx",
    );
    expect(clientSessionText({ ...challenge, ed25519PublicKey: "ed" })).toBe(
      "da-client-session-v1\nn\nc\nnonce\ned\n",
    );
    expect(proxyTicketText({ ...challenge, deviceId: "id" })).toBe(
      "da-proxy-ticket-v1\nn\nid\nc\nnonce",
    );
    expect(pairRequestText(pair)).toBe("da-pair-v1\nn\npair\nserver\ned\nx\n\n办公室\nmacOS\n123");
    expect(
      pairGrantText({ ...pair, requestHash: "h", approverDeviceId: "id", approvedAt: 12 }),
    ).toBe("da-grant-v1\nn\npair\nh\ned\nx\nid\n12");
    expect(pairClaimText("pair", 23)).toBe("da-claim-v1\npair\n23");
    expect(() => pairRequestText({ ...pair, deviceName: "a\nb" })).toThrow();
  });

  it("derives the six symbols from the low five bits of successive digest bytes", async () => {
    expect(await sasCode("request_hash")).toBe("4MY-6W4");
  });
});
