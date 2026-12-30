import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RELAY_CONTROL_PROTOCOL_VERSION } from "@dev-anywhere/shared";
import { browserSession, installIdentityStorage, jsonResponse } from "@/test/device-auth";
import { webPreviewLaunchHref } from "@/lib/web-preview-url";
import { STORAGE_KEYS } from "@/lib/storage-keys";

vi.mock("@/lib/font-assets", () => ({ loadFontCSS: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
});

it("opens a shared preview through the app router, enrolls the browser and resumes without a proxy binding", async () => {
  installIdentityStorage();
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      close() {}
    },
  );
  const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
  const requests: string[] = [];
  let loggedIn = false;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (url, init) => {
      if (init?.signal?.aborted) throw init.signal.reason;
      switch (new URL(String(url), location.origin).pathname) {
        case "/health":
          return jsonResponse({
            controlProtocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
            networkId: browserSession.networkId,
            auth: { clientTokenRequired: true, deviceAuthEnabled: true, deviceAuthRequired: true },
          });
        case "/api/auth/client":
          return jsonResponse({}, 401);
        case "/api/auth/client/challenge":
          return jsonResponse({
            challengeId: "challenge",
            networkId: browserSession.networkId,
            nonce: "nonce",
            expiresAt: Date.now() + 60_000,
          });
        case "/api/auth/client/session":
          loggedIn = JSON.parse(String(init?.body)).legacyClientToken === "admin-token";
          return loggedIn
            ? jsonResponse({ ...browserSession, authEpoch: 1, expiresAt: Date.now() + 60_000 })
            : jsonResponse({}, 401);
        case "/api/preview/open":
          requests.push(String(init?.body));
          return loggedIn
            ? jsonResponse({
                redeemUrl: "https://p1.preview.example/redeem",
                ticket: "private-ticket",
                entryUrl: "https://p1.preview.example/",
              })
            : jsonResponse({}, 401);
        default:
          return jsonResponse({}, 404);
      }
    }),
  );
  const link = webPreviewLaunchHref("remote / dev", "view #1");
  window.history.replaceState(null, "", link);
  localStorage.setItem(STORAGE_KEYS.proxyId, "previous-proxy");
  localStorage.setItem("dev-anywhere:last-chat-route", "/chat/previous");
  const { App } = await import("./app");
  const { router } = await import("@/lib/router");
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  const token = await screen.findByLabelText("Relay Token");
  expect(document.querySelector('[data-slot="app-shell"]')).toBeNull();
  expect(requests).toHaveLength(1);
  fireEvent.change(token, { target: { value: "admin-token" } });
  fireEvent.click(screen.getByRole("button", { name: "登录" }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const body = JSON.stringify({ proxyId: "remote / dev", previewId: "view #1" });
  expect(requests).toEqual([body, body]);
  expect(document.querySelector('form input[name="ticket"]')).toHaveValue("private-ticket");
  expect(document.querySelector('[data-slot="app-shell"]')).toBeNull();
  expect(window.location.href).toBe(link);
  expect(localStorage.getItem(STORAGE_KEYS.proxyId)).toBe("previous-proxy");
  expect(localStorage.getItem(STORAGE_KEYS.relayClientToken)).toBeNull();
  expect(sessionStorage.getItem(STORAGE_KEYS.relayClientToken)).toBeNull();
  router.dispose();
}, 20_000);
