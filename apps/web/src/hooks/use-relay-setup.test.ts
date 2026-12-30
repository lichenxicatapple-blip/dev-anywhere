import { cleanup, renderHook } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const relaySetupMocks = vi.hoisted(() => {
  const wsManager = {
    close: vi.fn(),
    onStatusChange: vi.fn(() => vi.fn()),
    onMessage: vi.fn(() => vi.fn()),
    connect: vi.fn<(url: string) => void>(),
    failPermanently:
      vi.fn<(reason: "page_outdated" | "service_outdated" | "protocol_mismatch") => void>(),
  };
  return {
    checkRelayClientPreflight:
      vi.fn<typeof import("@/lib/relay-client-auth").checkRelayClientPreflight>(),
    wsManager,
  };
});

vi.mock("@/lib/relay-client-auth", () => ({
  checkRelayClientPreflight: relaySetupMocks.checkRelayClientPreflight,
}));

vi.mock("@/services/websocket", () => ({
  WebSocketManager: function WebSocketManager() {
    return relaySetupMocks.wsManager;
  },
}));
vi.mock("@/lib/router", () => ({ router: { navigate: vi.fn() } }));
vi.mock("@/lib/font-assets", () => ({ loadFontCSS: vi.fn() }));

import { reconnectRelayClient, logoutRelayClient, useRelaySetup } from "./use-relay-setup";
import { RelayReconnectAttemptTimeoutError } from "@/services/relay-reconnect-loop";
import { clearRelayClientToken } from "@/lib/relay-client-token";
import { useAppStore } from "@/stores/app-store";
import { browserSession, installIdentityStorage, jsonResponse } from "@/test/device-auth";
import {
  getOrCreateBrowserIdentity,
  readBrowserIdentity,
  registerBrowserIdentity,
} from "@/lib/browser-identity";
import type { BrowserAuth } from "@/lib/device-auth";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("reconnectRelayClient", () => {
  beforeEach(() => {
    // A manual reconnect owns a live runtime. Leave startup pending so that
    // the first user action supersedes it, just as it does in the app.
    relaySetupMocks.checkRelayClientPreflight.mockImplementationOnce(() => new Promise(() => {}));
    renderHook(() => useRelaySetup());
    relaySetupMocks.checkRelayClientPreflight.mockReset();
    relaySetupMocks.wsManager.connect.mockReset();
    relaySetupMocks.wsManager.failPermanently.mockReset();
    clearRelayClientToken();
    useAppStore.setState({
      phase: "connecting",
      connected: false,
      proxyOnline: false,
      selectedProxyId: null,
      selectedProxyName: null,
      proxies: [],
      proxyListLoaded: false,
      relayUrl: "https://relay.example.com",
      relayAuth: null,
      relayConnectionIssue: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearRelayClientToken();
  });

  it("logs out the server, removes local keys and stays signed out without auto-reconnecting", async () => {
    installIdentityStorage();
    const identity = await getOrCreateBrowserIdentity();
    await registerBrowserIdentity(identity, browserSession.deviceId, browserSession.networkId);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ relayAuth: browserSession, connected: true });
    await logoutRelayClient();
    expect(await readBrowserIdentity()).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://relay.example.com/api/auth/client/logout",
      expect.objectContaining({ credentials: "include", method: "POST" }),
    );
    expect(useAppStore.getState()).toMatchObject({
      connected: false,
      relayAuth: { authMode: "login", issue: "missing_client_token" },
    });
    expect(relaySetupMocks.checkRelayClientPreflight).not.toHaveBeenCalled();
    expect(relaySetupMocks.wsManager.connect).not.toHaveBeenCalled();
  });

  it("keeps the registered browser identity through a pending and failed POST, then forgets it on 401", async () => {
    installIdentityStorage();
    const identity = await getOrCreateBrowserIdentity();
    await registerBrowserIdentity(identity, browserSession.deviceId, browserSession.networkId);
    useAppStore.setState({ relayAuth: browserSession });
    relaySetupMocks.checkRelayClientPreflight.mockResolvedValueOnce(browserSession);
    const pending = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(jsonResponse({}, 401));
    vi.stubGlobal("fetch", fetchMock);

    const request = logoutRelayClient();
    expect(logoutRelayClient()).toBe(request);
    await reconnectRelayClient();
    expect(relaySetupMocks.checkRelayClientPreflight).not.toHaveBeenCalled();
    expect((await readBrowserIdentity())?.deviceId).toBe(browserSession.deviceId);
    pending.resolve(jsonResponse({}, 503));
    await expect(request).rejects.toMatchObject({ status: 503 });
    expect((await readBrowserIdentity())?.ed25519PublicKey).toBe(identity.ed25519PublicKey);
    expect(useAppStore.getState().relayAuth).toEqual(browserSession);
    await logoutRelayClient();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await readBrowserIdentity()).toBeNull();
    expect(useAppStore.getState().relayAuth).toMatchObject({ authMode: "login", revoked: false });
  });

  it("ignores an old invalid-token result after a newer token has connected", async () => {
    const oldAuth = deferred<BrowserAuth>();
    const newAuth = deferred<BrowserAuth>();
    relaySetupMocks.checkRelayClientPreflight
      .mockReturnValueOnce(oldAuth.promise)
      .mockReturnValueOnce(newAuth.promise);

    const oldReconnect = reconnectRelayClient(undefined, "old-token");
    expect(relaySetupMocks.checkRelayClientPreflight).toHaveBeenNthCalledWith(
      1,
      "https://relay.example.com",
      "old-token",
      expect.any(AbortSignal),
    );

    const newReconnect = reconnectRelayClient(undefined, "new-token");
    const oldSignal = relaySetupMocks.checkRelayClientPreflight.mock.calls[0]?.[2];
    expect(oldSignal?.aborted).toBe(true);
    newAuth.resolve(browserSession);
    await newReconnect;

    oldAuth.resolve({ authMode: "login", issue: "invalid_client_token" });
    await oldReconnect;

    expect(useAppStore.getState()).toMatchObject({
      relayAuth: browserSession,
      relayConnectionIssue: null,
    });
    expect(relaySetupMocks.wsManager.connect).toHaveBeenCalledTimes(1);
    expect(relaySetupMocks.wsManager.connect).toHaveBeenCalledWith(
      "wss://relay.example.com/client",
    );
  });

  it("marks a standalone authentication preflight unavailable at its timeout boundary", async () => {
    vi.useFakeTimers();
    let attemptSignal: AbortSignal | undefined;
    relaySetupMocks.checkRelayClientPreflight.mockImplementationOnce(
      (_relayUrl, _token, signal) => {
        attemptSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    );

    const reconnect = reconnectRelayClient();
    const rejected = expect(reconnect).rejects.toBeInstanceOf(RelayReconnectAttemptTimeoutError);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(attemptSignal?.aborted).toBe(false);
    expect(useAppStore.getState().relayConnectionIssue).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(attemptSignal?.aborted).toBe(true);
    expect(attemptSignal?.reason).toBeInstanceOf(RelayReconnectAttemptTimeoutError);
    expect(useAppStore.getState().relayConnectionIssue).toBe("unreachable");
    expect(relaySetupMocks.wsManager.connect).not.toHaveBeenCalled();
  });

  it("stops before opening a WebSocket when the health preflight reports an outdated service", async () => {
    relaySetupMocks.checkRelayClientPreflight.mockResolvedValueOnce("service_outdated");

    await reconnectRelayClient();

    expect(relaySetupMocks.wsManager.connect).not.toHaveBeenCalled();
    expect(relaySetupMocks.wsManager.failPermanently).toHaveBeenCalledWith("service_outdated");
    expect(useAppStore.getState()).toMatchObject({
      connected: false,
      proxyOnline: false,
      relayAuth: null,
      relayConnectionIssue: "service_outdated",
    });
  });
});
