import { afterEach, describe, expect, it } from "vitest";
import { STORAGE_KEYS } from "./storage-keys";
import {
  captureInitialRelayClientToken,
  consumeInitialRelayClientToken,
  toClientWsUrl,
} from "./relay-client-token";

describe("single-use browser enrollment token", () => {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("ignores the public URL query", () => {
    window.history.replaceState(null, "", "/?relayToken=client-secret");
    captureInitialRelayClientToken();
    expect(consumeInitialRelayClientToken()).toBeNull();
  });

  it("prefers the fragment, preserves other parameters and clears both legacy storage areas", () => {
    localStorage.setItem(STORAGE_KEYS.relayClientToken, "old");
    sessionStorage.setItem(STORAGE_KEYS.relayClientToken, "older");
    window.history.replaceState(
      { idx: 2 },
      "",
      "/#/chat/session-1?mode=pty&relayToken=quick-secret",
    );
    captureInitialRelayClientToken();
    expect(window.location.hash).toBe("#/chat/session-1?mode=pty");
    expect(window.history.state).toEqual({ idx: 2 });
    expect(localStorage.getItem(STORAGE_KEYS.relayClientToken)).toBeNull();
    expect(sessionStorage.getItem(STORAGE_KEYS.relayClientToken)).toBeNull();
    expect(consumeInitialRelayClientToken()).toBe("quick-secret");
    expect(consumeInitialRelayClientToken()).toBeNull();
  });

  it.each(["localStorage", "sessionStorage"] as const)("migrates %s just once", (storage) => {
    window[storage].setItem(STORAGE_KEYS.relayClientToken, "legacy");
    captureInitialRelayClientToken();
    expect(consumeInitialRelayClientToken()).toBe("legacy");
    expect(consumeInitialRelayClientToken()).toBeNull();
  });

  it("never adds a token to the control socket, including when stale storage remains", () => {
    localStorage.setItem(STORAGE_KEYS.relayClientToken, "secret");
    expect(toClientWsUrl("https://relay.example.com")).toBe("wss://relay.example.com/client");
    expect(toClientWsUrl("http://localhost:3100/proxy")).toBe("ws://localhost:3100/client");
  });
});
