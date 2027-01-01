import { StrictMode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const setupMocks = vi.hoisted(() => {
  const ws = {
    connect: vi.fn<(url: string) => void>(),
    close: vi.fn<() => void>(),
    failPermanently:
      vi.fn<(reason: "page_outdated" | "service_outdated" | "protocol_mismatch") => void>(),
    onStatusChange: vi.fn(
      (
        _handler: (
          connected: boolean,
          status: { sessionEnded?: string; willReconnect?: boolean },
        ) => void,
      ) => vi.fn(),
    ),
    onReconnect: (): boolean => false,
  };
  const relay = {
    clearBoundProxy: vi.fn(),
    resetFileRoutes: vi.fn(),
    onMessage: vi.fn(() => vi.fn()),
  };
  return {
    ws,
    relay,
    checkRelayClientPreflight:
      vi.fn<typeof import("@/lib/relay-client-auth").checkRelayClientPreflight>(),
  };
});

vi.mock("@/services/websocket", () => ({
  WebSocketManager: function WebSocketManager(options: { onReconnect: () => boolean }) {
    setupMocks.ws.onReconnect = options.onReconnect;
    return setupMocks.ws;
  },
}));

vi.mock("@/services/relay-client", () => ({
  RelayClient: function RelayClient() {
    return setupMocks.relay;
  },
}));

vi.mock("@/lib/router", () => ({ router: { navigate: vi.fn() } }));
vi.mock("@/lib/font-assets", () => ({ loadFontCSS: vi.fn() }));
vi.mock("@/lib/relay-client-auth", () => ({
  checkRelayClientPreflight: setupMocks.checkRelayClientPreflight,
}));

import { reconnectRelayClient, useRelaySetup } from "./use-relay-setup";
import { captureInitialRelayClientToken, clearRelayClientToken } from "@/lib/relay-client-token";
import { useAppStore } from "@/stores/app-store";
import { browserSession, installIdentityStorage } from "@/test/device-auth";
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

describe("useRelaySetup reconnect ownership", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setupMocks.checkRelayClientPreflight.mockReset();
    setupMocks.ws.connect.mockReset();
    setupMocks.ws.close.mockReset();
    setupMocks.ws.failPermanently.mockReset();
    setupMocks.ws.onStatusChange.mockClear();
    setupMocks.relay.onMessage.mockClear();
    clearRelayClientToken();
    useAppStore.setState({
      phase: "connecting",
      connected: false,
      proxyOnline: false,
      selectedProxyId: null,
      selectedProxyName: null,
      proxies: [],
      proxyListLoaded: false,
      relayUrl: "",
      relayAuth: null,
      relayConnectionIssue: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    history.replaceState(null, "", "/");
    vi.useRealTimers();
    clearRelayClientToken();
  });

  it("keeps a Quick Tunnel credential through the StrictMode remount but never replays it on wake", async () => {
    setupMocks.checkRelayClientPreflight.mockResolvedValue(browserSession);
    history.replaceState(null, "", "/#/?relayToken=quick-secret");
    localStorage.setItem("dev_anywhere_relayClientToken", "old");
    captureInitialRelayClientToken();
    const hook = renderHook(() => useRelaySetup(), { wrapper: StrictMode });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(location.hash).toBe("#/");
    expect(localStorage.getItem("dev_anywhere_relayClientToken")).toBeNull();
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenLastCalledWith(
      location.origin,
      "quick-secret",
      expect.any(AbortSignal),
    );
    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(1);
    await act(async () => {
      expect(setupMocks.ws.onReconnect()).toBe(true);
      expect(setupMocks.ws.onReconnect()).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenLastCalledWith(
      location.origin,
      null,
      expect.any(AbortSignal),
    );
    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it.each(["logged_out", "auth_revoked"])(
    "deletes the enrolled keys and returns to login on a %s close",
    async (sessionEnded) => {
      installIdentityStorage();
      const identity = await getOrCreateBrowserIdentity();
      await registerBrowserIdentity(identity, browserSession.deviceId, browserSession.networkId);
      setupMocks.checkRelayClientPreflight.mockResolvedValue(browserSession);
      renderHook(() => useRelaySetup());
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(useAppStore.getState().relayAuth).toEqual(browserSession);
      await act(async () => {
        setupMocks.ws.onStatusChange.mock.calls[0][0](false, { sessionEnded });
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(useAppStore.getState()).toMatchObject({
        relayAuth: {
          authMode: "login",
          issue: "missing_client_token",
          revoked: sessionEnded === "auth_revoked",
        },
        connected: false,
        relayConnectionIssue: null,
      });
      expect(await readBrowserIdentity()).toBeNull();
      expect(setupMocks.ws.connect).toHaveBeenCalledTimes(1);
    },
  );

  it("scrubs and consumes a same-tab Quick Tunnel fragment once before the router sees it", async () => {
    setupMocks.checkRelayClientPreflight
      .mockResolvedValueOnce({ authMode: "login", issue: "missing_client_token" })
      .mockResolvedValue(browserSession);
    const hook = renderHook(() => useRelaySetup());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    const observed: string[] = [];
    window.addEventListener("popstate", () => observed.push(location.hash), { once: true });
    history.replaceState(null, "", "/#/?relayToken=same-tab-secret");
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(observed).toEqual(["#/"]);
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(2);
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenLastCalledWith(
      location.origin,
      "same-tab-secret",
      expect.any(AbortSignal),
    );
    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("dev_anywhere_relayClientToken")).toBeNull();
    expect(sessionStorage.getItem("dev_anywhere_relayClientToken")).toBeNull();
    history.replaceState(null, "", "/#/?relayToken=ignored-already-enrolled");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(location.hash).toBe("#/");
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it("cancels a cold-start retry timer after a later manual reconnect succeeds", async () => {
    setupMocks.checkRelayClientPreflight
      .mockRejectedValueOnce(new Error("relay down"))
      .mockResolvedValue(browserSession);

    const hook = renderHook(() => useRelaySetup());
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useAppStore.getState().relayConnectionIssue).toBe("unreachable");

    await act(async () => reconnectRelayClient());

    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(2);
    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(2);
    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(1);

    hook.unmount();
  });

  it("keeps retry supervision after a manual reconnect supersedes an active startup attempt and fails", async () => {
    const manualAuth = deferred<BrowserAuth>();
    let startupSignal: AbortSignal | undefined;
    setupMocks.checkRelayClientPreflight
      .mockImplementationOnce((_relayUrl, _token, signal) => {
        startupSignal = signal;
        return new Promise<BrowserAuth>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      })
      .mockReturnValueOnce(manualAuth.promise)
      .mockResolvedValue(browserSession);

    const hook = renderHook(() => useRelaySetup());
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(1);

    const manualReconnect = reconnectRelayClient();
    expect(startupSignal?.aborted).toBe(true);
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(2);

    await act(async () => {
      manualAuth.reject(new Error("relay still down"));
      await expect(manualReconnect).rejects.toThrow("relay still down");
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => vi.advanceTimersByTimeAsync(10_000));

    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(3);
    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(1);

    hook.unmount();
  });

  it("does not reconnect a disposed runtime when a manual preflight succeeds late", async () => {
    const lateManualAuth = deferred<BrowserAuth>();
    setupMocks.checkRelayClientPreflight
      .mockResolvedValueOnce(browserSession)
      .mockReturnValueOnce(lateManualAuth.promise);

    const hook = renderHook(() => useRelaySetup());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(1);
    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(1);

    const manualReconnect = reconnectRelayClient();
    const manualSignal = setupMocks.checkRelayClientPreflight.mock.calls[1]?.[2];
    expect(manualSignal?.aborted).toBe(false);

    hook.unmount();
    expect(manualSignal?.aborted).toBe(true);
    expect(setupMocks.ws.close).toHaveBeenCalledTimes(1);

    await act(async () => {
      lateManualAuth.resolve(browserSession);
      await manualReconnect;
    });

    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(1);
  });

  it("treats an outdated page as terminal without scheduling startup retries", async () => {
    setupMocks.checkRelayClientPreflight.mockResolvedValue("page_outdated");

    const hook = renderHook(() => useRelaySetup());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(1);
    expect(setupMocks.ws.connect).not.toHaveBeenCalled();
    expect(setupMocks.ws.failPermanently).toHaveBeenCalledWith("page_outdated");
    expect(useAppStore.getState().relayConnectionIssue).toBe("page_outdated");
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it("keeps relayConnectionIssue visible after HTTP preflight succeeds until WebSocket is ready", async () => {
    setupMocks.checkRelayClientPreflight.mockResolvedValue(browserSession);
    const hook = renderHook(() => useRelaySetup());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(1);

    await act(async () => {
      setupMocks.ws.onStatusChange.mock.calls[0][0](false, { willReconnect: true });
    });
    expect(useAppStore.getState().relayConnectionIssue).toBe("unreachable");

    await act(async () => reconnectRelayClient());
    expect(setupMocks.checkRelayClientPreflight).toHaveBeenCalledTimes(2);
    expect(setupMocks.ws.connect).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().relayConnectionIssue).toBe("unreachable");
    hook.unmount();
  });
});
