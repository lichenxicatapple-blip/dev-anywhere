import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createHashRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/stores/app-store";
import { browserSession, jsonResponse } from "@/test/device-auth";
import { WebPreviewLaunchPage } from "./web-preview-launch";

const { reconnectRelayClient } = vi.hoisted(() => ({ reconnectRelayClient: vi.fn() }));
vi.mock("@/hooks/use-relay-setup", () => ({ reconnectRelayClient }));

const payload = {
  redeemUrl: "https://p1.preview.example:8443/api/preview/redeem",
  ticket: "single-use+ticket/with=symbols",
  entryUrl: "https://p1.preview.example:8443/site/home?tab=1",
};
const hash = "#/preview/web/machine%20%2F%201/site%3F%23%25";
const request = vi.fn<typeof fetch>();
const submit = vi.fn();
let router: ReturnType<typeof createHashRouter>;

function openLink() {
  window.history.replaceState(null, "", "/dev/" + hash);
  router = createHashRouter([
    { path: "/preview/web/:proxyId/:previewId", element: <WebPreviewLaunchPage /> },
    { path: "/sessions", element: <p>会话列表</p> },
  ]);
  render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
  );
}

describe("WebPreviewLaunchPage", () => {
  beforeEach(() => {
    useAppStore.setState({ relayAuth: null, selectedProxyId: "other-proxy" });
    request.mockReset();
    vi.stubGlobal("fetch", request);
    vi.spyOn(window, "open").mockReturnValue(null);
    reconnectRelayClient.mockReset();
    submit.mockReset();
    vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (
      this: HTMLFormElement,
    ) {
      submit(this);
    });
  });

  afterEach(() => {
    cleanup();
    router.dispose();
    window.history.replaceState(null, "", "/");
    useAppStore.setState({ relayAuth: null, selectedProxyId: null });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("requests once under StrictMode and posts only the ticket through a top-level form", async () => {
    request.mockResolvedValueOnce(jsonResponse(payload));
    openLink();
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      "/api/preview/open",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proxyId: "machine / 1", previewId: "site?#%" }),
        signal: expect.any(AbortSignal),
      }),
    );
    const form = submit.mock.calls[0][0] as HTMLFormElement;
    expect(form).toBeInTheDocument();
    expect(form.method).toBe("post");
    expect(form.action).toBe(payload.redeemUrl);
    expect(form.target).toBe("_top");
    expect(form).toHaveAttribute("referrerpolicy", "origin");
    expect(document.head.querySelector('meta[name="referrer"]')).toHaveAttribute(
      "content",
      "origin",
    );
    expect(form.querySelector("input")).toHaveAttribute("type", "hidden");
    expect([...new FormData(form)]).toEqual([["ticket", payload.ticket]]);
    expect(window.open).not.toHaveBeenCalled();
    expect(location.hash).toBe(hash);
    expect(JSON.stringify(history.state)).not.toContain(payload.ticket);
    expect(document.body).not.toHaveTextContent(payload.ticket);
    expect(document.body.innerHTML).not.toContain(payload.entryUrl);
  });

  it("continues in place after login and does not retry a failed login", async () => {
    request
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse(payload));
    reconnectRelayClient
      .mockImplementationOnce(async () =>
        useAppStore.setState({ relayAuth: { authMode: "login", issue: "invalid_client_token" } }),
      )
      .mockImplementationOnce(async () => useAppStore.setState({ relayAuth: browserSession }));
    openLink();
    const token = await screen.findByLabelText("Relay Token");
    expect(token).toHaveAttribute("type", "password");
    fireEvent.change(token, { target: { value: "invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Relay Token 无效");
    expect(request).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    fireEvent.change(token, { target: { value: " secret " } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(reconnectRelayClient).toHaveBeenLastCalledWith(undefined, "secret");
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1]?.body).toBe(request.mock.calls[0][1]?.body);
    expect(location.hash).toBe(hash);
    expect(screen.queryByLabelText("Relay Token")).toBeNull();
  });

  it("retries once if device authentication finishes while the 401 is in flight", async () => {
    request
      .mockImplementationOnce(async () => {
        useAppStore.setState({ relayAuth: browserSession });
        return jsonResponse({}, 401);
      })
      .mockResolvedValueOnce(jsonResponse({}, 401));
    openLink();
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(await screen.findByLabelText("Relay Token")).toBeVisible();
    expect(submit).not.toHaveBeenCalled();
  });

  it("does not keep retrying the same rejected device session", async () => {
    useAppStore.setState({ relayAuth: browserSession });
    request.mockResolvedValueOnce(jsonResponse({}, 401));
    openLink();
    expect(await screen.findByLabelText("Relay Token")).toBeVisible();
    expect(request).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
  });

  it("uses the unsupported-device state instead of asking for a token", async () => {
    useAppStore.setState({ relayAuth: { authMode: "unsupported", required: true } });
    request.mockResolvedValueOnce(jsonResponse({}, 401));
    openLink();
    expect(await screen.findByText(/HTTPS/)).toBeVisible();
    expect(screen.queryByLabelText("Relay Token")).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it("shows one retry action for a closed preview and requests a fresh ticket on retry", async () => {
    request
      .mockResolvedValueOnce(jsonResponse({ error: "preview_not_ready" }, 404))
      .mockResolvedValueOnce(jsonResponse(payload));
    openLink();
    expect(await screen.findByRole("alert")).toHaveTextContent("预览未就绪或已关闭");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledTimes(2);
    expect(location.hash).toBe(hash);
  });

  it("discards the ticket after a failed submission and obtains a new one on retry", async () => {
    request
      .mockResolvedValueOnce(jsonResponse(payload))
      .mockResolvedValueOnce(jsonResponse({ ...payload, ticket: "fresh-ticket" }));
    submit.mockImplementationOnce(() => {
      throw new DOMException("Submission failed");
    });
    openLink();
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法打开预览");
    expect(document.querySelector("form")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(request).toHaveBeenCalledTimes(2);
    expect(document.querySelector('input[name="ticket"]')).toHaveValue("fresh-ticket");
    expect(location.hash).toBe(hash);
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])("allows HTTP redemption on %s", async (host) => {
    const redeemUrl = `http://${host}:8443/redeem`;
    request.mockResolvedValueOnce(jsonResponse({ ...payload, redeemUrl }));
    openLink();
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0][0].action).toBe(redeemUrl);
  });

  it.each([
    { redeemUrl: "http://p1.preview.example/redeem" },
    { redeemUrl: "http://localhost.example/redeem" },
    { redeemUrl: "http://localhost@evil.example/redeem" },
    { redeemUrl: "https://user:pass@p1.preview.example/redeem" },
    { redeemUrl: "javascript:alert(1)" },
    { redeemUrl: "/redeem" },
    { redeemUrl: "not a url" },
    { redeemUrl: null },
    { ticket: "" },
    { ticket: 12 },
  ])("rejects invalid exchange data %j", async (data) => {
    request.mockResolvedValueOnce(jsonResponse({ ...payload, ...data }));
    openLink();
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法打开预览");
    expect(screen.getByRole("button", { name: "重试" })).toBeVisible();
    expect(document.querySelector("form")).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps server, malformed JSON and fetch failures retryable without exposing raw errors", async () => {
    request
      .mockResolvedValueOnce(jsonResponse({ error: "private detail" }, 500))
      .mockResolvedValueOnce(new Response("<html>"))
      .mockRejectedValueOnce(new TypeError("network error"));
    openLink();
    for (let index = 0; index < 3; index++) {
      if (index > 0) fireEvent.click(screen.getByRole("button", { name: "重试" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/^暂时无法打开预览$/);
      expect(request).toHaveBeenCalledTimes(index + 1);
      expect(submit).not.toHaveBeenCalled();
    }
  });

  it("aborts a replaced link and ignores its late ticket", async () => {
    let resolve!: (response: Response) => void;
    request
      .mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      )
      .mockResolvedValueOnce(jsonResponse({}, 404));
    openLink();
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    await act(() => router.navigate("/preview/web/other/proj"));
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => resolve(jsonResponse(payload)));
    expect(await screen.findByRole("alert")).toHaveTextContent("预览未就绪或已关闭");
    expect(submit).not.toHaveBeenCalled();
  });
});
