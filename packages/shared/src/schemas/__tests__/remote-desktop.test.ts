import { it, expect, describe } from "vitest";
import { RelayControlSchema, RELAY_CONTROL_PROTOCOL_VERSION } from "../relay-control.js";
import { RemoteDesktopDirectInputSchema } from "../remote-desktop.js";
const scope = { proxyId: "local", bindingId: "a" };
const request = {
  type: "remote_desktop_request",
  requestId: "1",
  scope,
  action: { kind: "probe" },
};
describe("v5 desktop controls", () => {
  it("keeps v5 for old registrations and advertises versions independently", () => {
    expect(RELAY_CONTROL_PROTOCOL_VERSION).toBe(5);
    for (const old of [
      { type: "proxy_register", protocolVersion: 5, proxyId: "a", proxyVersion: "0.19.5" },
      { type: "client_register_response", protocolVersion: 5, status: "new" },
    ]) {
      expect(RelayControlSchema.safeParse(old).success).toBe(true);
      const current = { ...old, remoteDesktopVersions: [1] };
      expect(RelayControlSchema.parse(current)).toMatchObject(current);
      expect(RelayControlSchema.safeParse({ ...old, remoteDesktopVersions: [-1] }).success).toBe(
        false,
      );
    }
  });
  it("requires an explicit binding and rejects destination, identity or credential overrides", () => {
    expect(RelayControlSchema.parse(request)).toEqual(request);
    for (const invalid of [
      { ...request, clientId: "x" },
      { ...request, scope: { proxyId: "p" } },
      { ...request, action: { kind: "probe", password: "x" } },
      {
        ...request,
        action: {
          kind: "auth",
          username: "a",
          password: "abc",
          quality: "auto",
          host: "localhost",
          port: 5901,
        },
      },
      { ...request, action: { kind: "auth", username: "a", password: "", quality: "hd" } },
      { ...request, action: { kind: "claim", leaseId: "lease", grantEpoch: 123 } },
      { ...request, action: { kind: "quality", quality: "hd" } },
    ])
      expect(RelayControlSchema.safeParse(invalid).success).toBe(false);
  });
  it("bounds input coordinates, chords and sequence numbers", () => {
    const pointer = { kind: "pointer", x: 0, y: 1, buttons: 2 };
    const event = { grantEpoch: 1, inputSeq: 1, input: pointer };
    expect(RemoteDesktopDirectInputSchema.parse(event)).toEqual(event);
    for (const input of [
      { ...pointer, y: 1.01 },
      { ...pointer, buttons: 8 },
      { kind: "shortcut", keys: Array(6).fill(97) },
      { kind: "key", keysym: 0, down: true },
      { kind: "text", text: "x".repeat(16385), clipboard: true },
    ])
      expect(RemoteDesktopDirectInputSchema.safeParse({ ...event, input }).success).toBe(false);
    expect(RemoteDesktopDirectInputSchema.safeParse({ ...event, grantEpoch: 0 }).success).toBe(
      false,
    );
    expect(RemoteDesktopDirectInputSchema.safeParse({ ...event, inputSeq: 1.1 }).success).toBe(
      false,
    );
  });
});
