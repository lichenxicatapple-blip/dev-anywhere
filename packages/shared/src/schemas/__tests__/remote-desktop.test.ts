import { it, expect, describe } from "vitest";
import { RelayControlSchema, RELAY_CONTROL_PROTOCOL_VERSION } from "../relay-control.js";
import {
  desktopVersion,
  RemoteDesktopDirectInputSchema,
  validDesktopText,
  validDesktopTyping,
  needsUnicodeInput,
} from "../remote-desktop.js";
const scope = { proxyId: "local", bindingId: "a" };
const request = {
  type: "remote_desktop_request",
  requestId: "1",
  scope,
  action: { kind: "probe" },
};
describe("v5 desktop controls", () => {
  it("carries a missing GUI session through both probe and sign-in responses", () => {
    for (const result of [
      { kind: "probe", username: "dev", state: "desktop_login_required" },
      { kind: "error", code: "desktop_login_required" },
    ]) {
      const response = { type: "remote_desktop_response", requestId: "1", scope, result };
      expect(RelayControlSchema.parse(response)).toEqual(response);
      const reply = { ...response, type: "remote_desktop_result", clientId: "viewer" };
      expect(RelayControlSchema.parse(reply)).toEqual(reply);
    }
  });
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
  it("validates v3 revisions and the media proof without opening arbitrary control fields", () => {
    const cmd = { ...request, type: "remote_desktop_command", clientId: "c", desktopVersion: 3 };
    const next = {
      kind: "foreground",
      leaseId: "one",
      revision: 2,
      continuity: { displayGeneration: 1, locked: false, source: "relay", first: 2, sequence: 3 },
    };
    for (const action of [
      next,
      { kind: "background", leaseId: "one", revision: 1 },
      { kind: "quality", quality: "balanced", leaseId: "one" },
    ])
      expect(RelayControlSchema.parse({ ...cmd, action })).toEqual({ ...cmd, action });
    for (const action of [
      { ...next, revision: 0 },
      { ...next, extra: 1 },
      { ...next, continuity: { ...next.continuity, first: -1 } },
    ])
      expect(RelayControlSchema.safeParse({ ...cmd, action }).success).toBe(false);
    expect(RelayControlSchema.safeParse({ ...cmd, desktopVersion: 4, action: next }).success).toBe(
      true,
    );
    expect(RelayControlSchema.safeParse({ ...cmd, desktopVersion: 5, action: next }).success).toBe(
      true,
    );
    expect(RelayControlSchema.safeParse({ ...cmd, desktopVersion: 6, action: next }).success).toBe(
      false,
    );
    for (const input of [
      { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 6 },
      { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: -24, wheelX: 24 },
      { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheelX: -3 },
    ])
      expect(
        RelayControlSchema.safeParse({
          ...cmd,
          desktopVersion: 4,
          action: { kind: "input", leaseId: "one", grantEpoch: 1, inputSeq: 1, input },
        }).success,
      ).toBe(true);
    for (const input of [
      { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 0 },
      { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 25 },
      { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: -25 },
      { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 1.5 },
      { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheelX: 0 },
      { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheelX: 25 },
    ])
      expect(
        RelayControlSchema.safeParse({
          ...cmd,
          desktopVersion: 4,
          action: { kind: "input", leaseId: "one", grantEpoch: 1, inputSeq: 1, input },
        }).success,
      ).toBe(false);
  });
  it("bounds signed pixel vectors identically on the direct and relayed paths", () => {
    const scroll = { kind: "scroll", x: 0, y: 1, buttons: 7, dx: -480, dy: 480 };
    const valid = (input: object, expected: boolean, displayGeneration: number | undefined = 1) => {
      const event = { inputSeq: 1, grantEpoch: 1, displayGeneration, input };
      const action = { kind: "input", leaseId: "one", ...event };
      expect(RemoteDesktopDirectInputSchema.safeParse(event).success).toBe(expected);
      expect(RelayControlSchema.safeParse({ ...request, action }).success).toBe(expected);
    };
    valid(scroll, true);
    valid({ ...scroll, dx: 1, dy: 0 }, true);
    valid({ ...scroll, dx: 0, dy: -1 }, true);
    valid(scroll, false, 0);
    expect(
      RemoteDesktopDirectInputSchema.safeParse({ inputSeq: 1, grantEpoch: 1, input: scroll })
        .success,
    ).toBe(false);
    for (const bad of [
      { dx: 0, dy: 0 },
      { dx: 481 },
      { dy: -481 },
      { x: -0.01 },
      { y: 1.1 },
      { buttons: 8 },
      { dx: 0.25 },
      { dy: undefined },
      { dy: NaN },
      { unit: "line" },
      { wheel: 1 },
      { displayGeneration: 1 },
    ])
      valid({ ...scroll, ...bad }, false);
  });
  it("only accepts a positive native scroll capability on an explicit v5 display grant", () => {
    const result = {
      kind: "authorized",
      leaseId: "one",
      desktopVersion: 5,
      controller: true,
      grantEpoch: 1,
      display: { displayGeneration: 1, locked: false, unicodeInput: "ready" },
      utf8: true,
      resumable: true,
    };
    const response = { type: "remote_desktop_response", requestId: "1", scope, result };
    expect(RelayControlSchema.parse(response)).toEqual(response);
    const precise = { ...result, preciseScroll: true };
    expect(RelayControlSchema.parse({ ...response, result: precise })).toMatchObject({
      result: precise,
    });
    for (const bad of [
      { desktopVersion: 4 },
      { desktopVersion: undefined },
      { display: undefined },
      { preciseScroll: false },
    ])
      expect(
        RelayControlSchema.safeParse({ ...response, result: { ...precise, ...bad } }).success,
      ).toBe(false);
  });
  it("requires a current grant for selection and a bounded, unambiguous display list", () => {
    const panel = { id: "42", label: "显示器 1", width: 1920, height: 1080, primary: true };
    const secondary = { ...panel, id: "8", primary: false, label: "显示器 2" };
    const event = {
      kind: "displays",
      displayGeneration: 2,
      displays: [panel, secondary],
      activeDisplayId: "42",
    };
    const msg = { type: "remote_desktop_event", scope, leaseId: "l", event };
    expect(RelayControlSchema.parse(msg)).toEqual(msg);
    for (const bad of [
      { displays: [panel, panel] },
      { displays: [secondary] },
      { displays: [panel, { ...secondary, id: "all" }] },
      { displays: [panel, { ...secondary, width: 1 }] },
      { activeDisplayId: "missing" },
      {
        displays: [
          panel,
          ...Array.from({ length: 8 }, (_, i) => ({ ...secondary, id: String(i) })),
        ],
      },
    ])
      expect(RelayControlSchema.safeParse({ ...msg, event: { ...event, ...bad } }).success).toBe(
        false,
      );
    const action = {
      kind: "select_display",
      leaseId: "l",
      displayId: "all",
      displayGeneration: 2,
      grantEpoch: 1,
    };
    expect(RelayControlSchema.parse({ ...request, action })).toMatchObject({ action });
    for (const bad of [
      { displayId: "" },
      { displayId: "../" },
      { grantEpoch: undefined },
      { displayGeneration: 0 },
      { x: 10 },
    ])
      expect(
        RelayControlSchema.safeParse({ ...request, action: { ...action, ...bad } }).success,
      ).toBe(false);
  });
  it("negotiates a common desktop version without changing legacy wire data", () => {
    expect(desktopVersion([1, 2, 3, 4, 5], [1, 2, 3, 4, 5, 6])).toBe(5);
    expect(desktopVersion([1, 2, 3, 4, 5], [1, 2, 3, 4])).toBe(4);
    expect(desktopVersion([1, 2, 3, 4], [1, 2, 3, 4, 5])).toBe(4);
    expect(desktopVersion([1, 2, 3], [1, 2, 3, 4])).toBe(3);
    expect(desktopVersion([1, 2, 3], [1, 2])).toBe(2);
    expect(desktopVersion([1], [1, 2, 3])).toBe(1);
    expect(desktopVersion([1, 2])).toBe(1);
    expect(desktopVersion([1], [1, 2])).toBe(1);
    expect(desktopVersion([1, 2], [1, 2, 9])).toBe(2);
    expect(desktopVersion([1], [2])).toBeUndefined();
    expect(desktopVersion(undefined, [1, 2])).toBeUndefined();
    const current = { ...request, remoteDesktopVersions: [1, 2] };
    expect(RelayControlSchema.parse(current)).toEqual(current);
    const receipt = {
      kind: "display_ack",
      source: "relay",
      leaseId: "lease",
      sequence: 2,
      displayGeneration: 1,
    };
    expect(RelayControlSchema.safeParse({ ...current, action: receipt }).success).toBe(true);
    expect(
      RelayControlSchema.safeParse({ ...current, action: { ...receipt, displayGeneration: 0 } })
        .success,
    ).toBe(false);
    expect(validDesktopText("🌻".repeat(4096))).toBe(true);
    for (const value of ["", "中".repeat(5500), "bad\0", "\udc01"])
      expect(validDesktopText(value)).toBe(false);
  });

  it("keeps typed Unicode single-line and binds only v2 clipboard pastes to a sync id", () => {
    expect(needsUnicodeInput("Hello~ ")).toBe(false);
    for (const text of ["é", "ok中文", "👨‍👨‍👧", "e\u0301"]) expect(needsUnicodeInput(text)).toBe(true);
    expect(validDesktopTyping("🙂".repeat(256))).toBe(true);
    for (const text of [
      "",
      "\0",
      "\r",
      "\n",
      "\t",
      "\u007f",
      "\u009f",
      "\u2028",
      "\u2029",
      "\udc00",
      "a".repeat(513),
    ])
      expect(validDesktopTyping(text)).toBe(false);
    const wire = (input: unknown, v2 = true) => {
      const data = { grantEpoch: 1, inputSeq: 3, input, ...(v2 ? { displayGeneration: 2 } : {}) };
      const parsed = RemoteDesktopDirectInputSchema.safeParse(data).success;
      expect(
        RelayControlSchema.safeParse({
          ...request,
          action: { kind: "input", leaseId: "l", ...data },
        }).success,
      ).toBe(parsed);
      return parsed;
    };
    const typed = { kind: "text", text: "组合🙂", clipboard: false };
    const pasted = { ...typed, text: "行\n段", clipboard: true };
    expect(wire(typed)).toBe(true);
    expect(wire({ ...typed, text: "bad\n" })).toBe(false);
    expect(wire({ ...typed, syncId: 1 })).toBe(false);
    expect(wire(pasted)).toBe(false);
    expect(wire({ ...pasted, syncId: 1 })).toBe(true);
    expect(wire({ ...pasted, syncId: 1 }, false)).toBe(false);
    expect(wire(pasted, false)).toBe(true);
    expect(wire({ ...pasted, text: "中".repeat(6000), syncId: 1 })).toBe(false);
  });

  it("scopes explicit permission requests and capability events to a display", () => {
    const action = {
      kind: "request_unicode_access",
      leaseId: "l",
      grantEpoch: 3,
      displayGeneration: 7,
    };
    expect(RelayControlSchema.safeParse({ ...request, action }).success).toBe(true);
    for (const props of [
      { displayGeneration: 0 },
      { grantEpoch: undefined },
      { text: "hidden" },
      { url: "https://example.org" },
    ])
      expect(
        RelayControlSchema.safeParse({ ...request, action: { ...action, ...props } }).success,
      ).toBe(false);
    for (const unicodeInput of ["ready", "permission_required", "unavailable", "unknown"]) {
      const event = { kind: "unicode_input", displayGeneration: 1, unicodeInput };
      expect(
        RelayControlSchema.safeParse({ type: "remote_desktop_event", scope, leaseId: "l", event })
          .success,
      ).toBe(unicodeInput !== "unknown");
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
