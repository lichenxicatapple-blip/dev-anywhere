import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, act } from "@testing-library/react";
import { createHashRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  browserSession,
  installIdentityStorage,
  jsonResponse,
  signedPairRequest,
} from "@/test/device-auth";
import {
  getOrCreateBrowserIdentity,
  registerBrowserIdentity,
  forgetBrowserIdentity,
} from "@/lib/browser-identity";
import { sasCode, type PairRequest } from "@/lib/device-auth";
import { useAppStore } from "@/stores/app-store";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { PairPage } from "./pair";

const { reconnectRelayClient, logoutRelayClient } = vi.hoisted(() => ({
  reconnectRelayClient: vi.fn(),
  logoutRelayClient: vi.fn(),
}));

vi.mock("@/hooks/use-relay-setup", () => ({ reconnectRelayClient, logoutRelayClient }));

let router: ReturnType<typeof createHashRouter>;
let request: PairRequest;
const fetchMock = vi.fn<typeof fetch>();

function open(link = `/pair/${request.pairId}?h=${request.requestHash}`, strict = false) {
  window.history.replaceState(null, "", "/#" + link);
  router = createHashRouter([
    { path: "/pair/:pairId", element: <PairPage /> },
    { path: "/sessions", element: <p>会话列表</p> },
  ]);
  const app = <RouterProvider router={router} />;
  render(strict ? <StrictMode>{app}</StrictMode> : app);
}

describe("pairing approval", () => {
  beforeEach(async () => {
    installIdentityStorage();
    const identity = await getOrCreateBrowserIdentity();
    await registerBrowserIdentity(identity, browserSession.deviceId, browserSession.networkId);
    useAppStore.setState({
      relayUrl: window.location.origin,
      relayAuth: browserSession,
      selectedProxyId: null,
      relayConnectionIssue: null,
    });
    request = signedPairRequest();
    fetchMock
      .mockReset()
      .mockImplementation(async (_url, init) =>
        init?.method === "POST" ? jsonResponse({ ok: true }) : jsonResponse(request),
      );
    vi.stubGlobal("fetch", fetchMock);
    reconnectRelayClient.mockReset();
    logoutRelayClient.mockReset();
  });

  afterEach(() => {
    cleanup();
    router.dispose();
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([null, "selected-proxy"])(
    "strips h immediately and verifies the machine with proxy %s",
    async (selectedProxyId) => {
      useAppStore.setState({ selectedProxyId });
      open(`/pair/pair-1?h=${request.requestHash}&source=scan`, true);
      await waitFor(() => expect(window.location.hash).toBe("#/pair/pair-1?source=scan"));
      expect(router.state.historyAction).toBe("REPLACE");
      expect(JSON.stringify(history.state)).not.toContain(request.requestHash);
      expect(await screen.findByRole("heading", { name: request.deviceName })).toBeVisible();
      expect(screen.getByText(request.osName)).toBeVisible();
      expect(screen.getByText(await sasCode(request.requestHash))).toBeVisible();
      expect(screen.queryByText(request.ed25519PublicKey)).toBeNull();
      expect(screen.queryByText(request.requestHash)).toBeNull();
      expect(screen.getByRole("button", { name: "批准" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "拒绝" })).toBeEnabled();
    },
  );

  it("returns to the same pending request after a one-time Relay Token login", async () => {
    useAppStore.setState({ relayAuth: { authMode: "login", issue: "missing_client_token" } });
    reconnectRelayClient.mockImplementation(async () =>
      useAppStore.setState({ relayAuth: browserSession }),
    );
    open();
    expect(screen.getByLabelText("Relay Token")).toHaveAttribute("type", "password");
    await waitFor(() => expect(window.location.hash).toBe("#/pair/pair-1"));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Relay Token"), { target: { value: " secret " } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(reconnectRelayClient).toHaveBeenCalledWith(undefined, "secret");
    expect(await screen.findByRole("button", { name: "批准" })).toBeEnabled();
    expect(window.location.hash).toBe("#/pair/pair-1");
    expect(localStorage.getItem(STORAGE_KEYS.relayClientToken)).toBeNull();
    expect(sessionStorage.getItem(STORAGE_KEYS.relayClientToken)).toBeNull();
  });

  it("submits a single signed grant, never the raw link or keys", async () => {
    let done!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      done = resolve;
    });
    fetchMock.mockResolvedValueOnce(jsonResponse(request)).mockReturnValueOnce(pending);
    open();
    const approve = await screen.findByRole("button", { name: "批准" });
    const before = Date.now();
    fireEvent.click(approve);
    fireEvent.click(approve);
    expect(approve).toBeDisabled();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeDisabled();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe(window.location.origin + "/api/pair/requests/pair-1/approve");
    expect(options).toMatchObject({ method: "POST", credentials: "include" });
    const body = JSON.parse(String(options?.body));
    expect(body).toEqual({
      approvedAt: expect.any(Number),
      grantSignature: expect.stringMatching(/^[\w-]{86}$/),
    });
    expect(body.approvedAt).toBeGreaterThanOrEqual(before);
    done(jsonResponse({ status: "approved" }));
    expect(await screen.findByText("已批准配对。")).toBeVisible();
    fireEvent.click(screen.getByRole("link", { name: "返回会话" }));
    expect(await screen.findByText("会话列表")).toBeVisible();
  });

  it("renews an expired cookie once while loading the pending request", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "device_session_required" }, 401));
    open();
    expect(await screen.findByRole("button", { name: "批准" })).toBeEnabled();
    expect(reconnectRelayClient).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(window.location.hash).toBe("#/pair/pair-1");
  });

  it("keeps the link in memory while reauthentication returns to the token prompt", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "device_session_required" }, 401));
    reconnectRelayClient.mockImplementationOnce(async () => {
      useAppStore.setState({
        relayAuth: { authMode: "login", issue: "missing_client_token", revoked: true },
      });
    });
    open();
    expect(await screen.findByRole("alert")).toHaveTextContent("此浏览器已被移除");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe("#/pair/pair-1");
    act(() => useAppStore.setState({ relayAuth: browserSession }));
    expect(await screen.findByRole("button", { name: "批准" })).toBeEnabled();
  });

  it("requires a fresh confirmation after an unauthorized approval instead of replaying it", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(request))
      .mockResolvedValueOnce(jsonResponse({ error: "device_session_required" }, 401));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "批准" }));
    expect(await screen.findByText("登录已过期。")).toBeVisible();
    expect(reconnectRelayClient).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("button", { name: "批准" })).toBeEnabled();
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET"]);
  });

  it("denies without submitting a grant", async () => {
    open();
    fireEvent.click(await screen.findByRole("button", { name: "拒绝" }));
    expect(await screen.findByText("已拒绝配对。")).toBeVisible();
    expect(fetchMock).toHaveBeenLastCalledWith(
      window.location.origin + "/api/pair/requests/pair-1/deny",
      expect.objectContaining({ method: "POST", body: "{}", credentials: "include" }),
    );
  });

  it.each(["", "?h=", "?h=bad", "?h=a&h=b"])(
    "fails closed without a single valid link hash (%s)",
    (search) => {
      open("/pair/pair-1" + search);
      expect(screen.getByText("配对请求校验失败。")).toBeVisible();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
    },
  );

  it.each([
    ["hash", { requestHash: "bad" }],
    ["metadata", { deviceName: "冒名开发机" }],
    ["signature", { deviceSignature: "broken" }],
    ["route", { pairId: "another" }],
    ["network", { networkId: "another" }],
  ] as const)(
    "rejects a changed %s before displaying approval controls",
    async (_label, change) => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ ...request, ...change }));
      open();
      expect(await screen.findByText("配对请求校验失败。")).toBeVisible();
      expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [410, "pair_expired", "配对请求已过期。"],
    [410, "pair_denied", "已拒绝配对。"],
    [409, "already_processed", "配对请求已处理。"],
    [403, "invalid_grant_signature", "审批签名校验失败。"],
    [404, "not_found", "配对请求不存在。"],
  ] as const)(
    "renders a terminal single-sentence state for HTTP %i %s",
    async (status, error, label) => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ error }, status));
      open();
      expect(await screen.findByText(label)).toBeVisible();
      expect(screen.queryByRole("button")).toBeNull();
    },
  );

  it.each([
    ["approved", "配对请求已处理。"],
    ["denied", "已拒绝配对。"],
    ["expired", "配对请求已过期。"],
  ])("does not allow an already %s request to be approved", async (status, label) => {
    request.status = status;
    open();
    expect(await screen.findByText(label)).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("recognizes an expired signed request without a server error", async () => {
    request = signedPairRequest({ expiresAt: Date.now() - 1 });
    open();
    expect(await screen.findByText("配对请求已过期。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
  });

  it("rejects an expired approval after the page wakes", async () => {
    open();
    const approve = await screen.findByRole("button", { name: "批准" });
    vi.spyOn(Date, "now").mockReturnValue(request.expiresAt + 1);
    fireEvent.click(approve);
    expect(await screen.findByText("配对请求已过期。")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not sign if the browser was logged out in another tab", async () => {
    open();
    const approve = await screen.findByRole("button", { name: "批准" });
    await forgetBrowserIdentity();
    fireEvent.click(approve);
    fireEvent.click(await screen.findByRole("button", { name: "重新登录" }));
    expect(logoutRelayClient).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a proxy ID conflict on approval", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(request))
      .mockResolvedValueOnce(jsonResponse({ error: "proxy_id_conflict" }, 409));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "批准" }));
    expect(await screen.findByText(/开发机 ID 已被占用/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
  });

  it("does not reuse a prior link hash when navigation changes the pair id", async () => {
    open();
    expect(await screen.findByRole("button", { name: "批准" })).toBeEnabled();
    await act(() => router.navigate("/pair/other"));
    expect(screen.getByText("配对请求校验失败。")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
