import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RELAY_CONTROL_PROTOCOL_VERSION } from "@dev-anywhere/shared";
import {
  browserSession,
  installIdentityStorage,
  jsonResponse,
  signedPairRequest,
} from "@/test/device-auth";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { readBrowserIdentity } from "@/lib/browser-identity";

vi.mock("@/lib/font-assets", () => ({ loadFontCSS: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
});

it("enrolls from a one-use link and completes pairing through the real hash router without selecting a proxy", async () => {
  installIdentityStorage();
  const request = signedPairRequest();
  const sockets: string[] = [];
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      constructor(url: string) {
        super();
        sockets.push(url);
      }
      close() {}
    },
  );
  let loggedIn = false;
  const records: { path: string; body?: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url), location.origin).pathname;
      if (init?.signal?.aborted) throw init.signal.reason;
      records.push({ path, body: init?.body?.toString() });
      switch (path) {
        case "/health":
          return jsonResponse({
            status: "ok",
            networkId: request.networkId,
            controlProtocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
            auth: { deviceAuthEnabled: true, clientTokenRequired: true, deviceAuthRequired: true },
          });
        case "/api/auth/client":
          return loggedIn
            ? jsonResponse({ authenticated: true, ...browserSession })
            : jsonResponse({ error: "invalid_client_token" }, 401);
        case "/api/auth/client/challenge":
          return jsonResponse({
            challengeId: "c-1",
            networkId: request.networkId,
            nonce: "nonce",
            expiresAt: Date.now() + 60_000,
          });
        case "/api/auth/client/session":
          loggedIn = true;
          return jsonResponse({ ...browserSession, authEpoch: 1, expiresAt: Date.now() + 60_000 });
        case "/api/pair/requests/pair-1":
          return loggedIn ? jsonResponse(request) : jsonResponse({}, 401);
        case "/api/pair/requests/pair-1/approve":
          return jsonResponse({ status: "approved" });
        default:
          return jsonResponse({}, 404);
      }
    }),
  );

  localStorage.setItem(STORAGE_KEYS.relayClientToken, "legacy-token");
  sessionStorage.setItem(STORAGE_KEYS.relayClientToken, "stale-token");
  localStorage.setItem("dev-anywhere:last-chat-route", "/chat/last");
  window.history.replaceState(
    null,
    "",
    `/#/pair/pair-1?h=${request.requestHash}&relayToken=quick-token`,
  );
  const { App } = await import("./app");
  const { router } = await import("@/lib/router");
  expect(router.state.location.search).not.toContain("relayToken");
  expect(localStorage.getItem(STORAGE_KEYS.relayClientToken)).toBeNull();
  expect(sessionStorage.getItem(STORAGE_KEYS.relayClientToken)).toBeNull();
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

  await waitFor(() => expect(window.location.hash).toBe("#/pair/pair-1"));
  const approve = await screen.findByRole("button", { name: "批准" });
  expect(router.state.location.pathname).toBe("/pair/pair-1");
  expect(document.querySelector('[data-slot="app-shell"]')).toBeNull();
  expect((await readBrowserIdentity())?.deviceId).toBe(browserSession.deviceId);
  const enrollments = records.filter((entry) => entry.path === "/api/auth/client/session");
  expect(enrollments).toHaveLength(1);
  expect(JSON.parse(enrollments[0].body!)).toMatchObject({ legacyClientToken: "quick-token" });
  expect(sockets).toEqual([`ws://${location.host}/client`]);
  fireEvent.click(approve);
  expect(await screen.findByText("已批准配对。")).toBeVisible();
  expect(records.at(-1)?.path).toBe("/api/pair/requests/pair-1/approve");
  expect(window.location.hash).toBe("#/pair/pair-1");
  router.dispose();
}, 20_000);
