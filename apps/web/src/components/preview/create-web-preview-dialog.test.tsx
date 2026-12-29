import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PreviewScope, PreviewSummary, WebPreviewCapability } from "@dev-anywhere/shared";
import { STORAGE_KEYS } from "@/lib/storage-keys";

const {
  scopeState,
  relayClient,
  requestWebPreviewCapability,
  inspectStaticWebPreview,
  createWebPreview,
  getActiveScope,
  isActive,
  requestDirectoryList,
  toastError,
} = vi.hoisted(() => {
  const requestWebPreviewCapability = vi.fn();
  const requestDirectoryList = vi.fn();
  return {
    scopeState: {
      current: Object.freeze({ proxyId: "proxy-a", bindingId: "binding-a-1" }) as PreviewScope,
    },
    relayClient: { requestDirectoryList },
    requestWebPreviewCapability,
    inspectStaticWebPreview: vi.fn(),
    createWebPreview: vi.fn(),
    getActiveScope: vi.fn(),
    isActive: vi.fn(),
    requestDirectoryList,
    toastError: vi.fn(),
  };
});

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: relayClient,
  wsManagerRef: null,
}));

vi.mock("@/services/preview-controller", () => ({
  previewController: {
    getActiveScope,
    isActive,
    requestWebPreviewCapability,
    inspectStaticWebPreview,
    createWebPreview,
  },
}));

vi.mock("@/components/toast", () => ({
  toast: { error: toastError, success: vi.fn() },
}));

import { useFileStore } from "@/stores/file-store";
import { useAppStore } from "@/stores/app-store";
import { selectWebPreviews, usePreviewStore } from "@/stores/preview-store";
import { CreateWebPreviewDialog } from "./create-web-preview-dialog";

const availableCapability = {
  cloudflared: {
    available: true,
    command: "/opt/homebrew/bin/cloudflared",
    version: "cloudflared version 2026.8.0",
  },
  cpolar: { available: false, error: "cpolar-missing-sentinel" },
} satisfies WebPreviewCapability;

const bothProvidersAvailable = {
  ...availableCapability,
  cpolar: {
    available: true,
    command: "/usr/local/bin/cpolar",
    version: "cpolar 3.3.18",
  },
} satisfies WebPreviewCapability;

const privateCapability = {
  ...bothProvidersAvailable,
  relay: {
    available: true,
    mode: "port",
    probeUrl: "https://preview.example:8443/probe",
  },
} satisfies WebPreviewCapability;

type TestViewport = "desktop" | "mobile";
let testViewport: TestViewport = "desktop";

function testMatchMedia(query: string): MediaQueryList {
  const matches =
    query === "(min-width: 768px)"
      ? testViewport === "desktop"
      : query === "(pointer: coarse), (hover: none)"
        ? testViewport === "mobile"
        : false;
  return {
    matches,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  } as MediaQueryList;
}

function capabilityResult(capability: WebPreviewCapability = availableCapability) {
  return { success: true as const, capability };
}

function resolveCapability(capability: WebPreviewCapability = availableCapability) {
  return async (scope: PreviewScope) => {
    usePreviewStore.getState().setCapabilityLoading(scope);
    usePreviewStore.getState().setCapability(scope, capability);
    return capabilityResult(capability);
  };
}

function getSlot<T extends Element = HTMLElement>(root: HTMLElement, slot: string): T {
  const element = root.querySelector<T>(`[data-slot="${slot}"]`);
  if (!element) throw new Error(`Missing data-slot: ${slot}`);
  return element;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitForCapability(root: HTMLElement, status: string): Promise<void> {
  await waitFor(() => {
    expect(root.querySelector('[data-slot="web-preview-capability-status"]')).toHaveAttribute(
      "data-status",
      status,
    );
  });
}

function sameScope(left: typeof scopeState.current, right: typeof scopeState.current): boolean {
  return left.proxyId === right.proxyId && left.bindingId === right.bindingId;
}

function createdPreview(
  previewId: string,
  name: string,
  tunnelProvider: "cloudflare" | "cpolar" = "cloudflare",
): PreviewSummary {
  return {
    previewId,
    name,
    source: { kind: "local", url: "http://localhost:5173/admin?tab=users" },
    state: "starting",
    tunnelProvider,
    createdAt: 10,
    updatedAt: 10,
  };
}

function activateScope(proxyId: string, bindingId: string): typeof scopeState.current {
  const scope = Object.freeze({ proxyId, bindingId });
  scopeState.current = scope;
  useAppStore.getState().setProxy(proxyId, `Machine ${proxyId}`);
  usePreviewStore.getState().activateScope(scope);
  usePreviewStore.getState().replaceSnapshot(scope, {
    epoch: `${bindingId}-epoch`,
    revision: 0,
    previews: [],
  });
  return scope;
}

describe("CreateWebPreviewDialog", () => {
  beforeEach(() => {
    testViewport = "desktop";
    vi.spyOn(window, "matchMedia").mockImplementation(testMatchMedia);
    const scope = activateScope("proxy-a", "binding-a-1");
    localStorage.clear();
    requestWebPreviewCapability.mockReset();
    requestWebPreviewCapability.mockImplementation(resolveCapability());
    inspectStaticWebPreview.mockReset();
    createWebPreview.mockReset();
    requestDirectoryList.mockReset();
    requestDirectoryList.mockImplementation(
      async (path: string, options?: { includeHidden?: boolean }) => ({
        path,
        entries: [],
        includeHidden: options?.includeHidden ?? false,
      }),
    );
    getActiveScope.mockReset();
    getActiveScope.mockImplementation(() => scopeState.current);
    isActive.mockReset();
    isActive.mockImplementation(
      (candidateRelay, candidateScope) =>
        candidateRelay === relayClient && sameScope(candidateScope, scopeState.current),
    );
    toastError.mockReset();
    useFileStore.setState({
      tree: new Map(),
      treeWithHidden: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: null,
    });
    expect(usePreviewStore.getState().authoritative?.scope).toEqual(scope);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("waits for an authoritative update after a scoped local create ACK", async () => {
    createWebPreview.mockResolvedValue({
      operationId: "operation-1",
      accepted: true,
      previewId: "preview-1",
    });
    const onOpenChange = vi.fn();
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={onOpenChange} />);

    await waitForCapability(baseElement, "ready");
    fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-name"), {
      target: { value: "  Admin preview  " },
    });
    fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-local-url"), {
      target: { value: "http://localhost:5173/admin?tab=users" },
    });
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));

    await waitFor(() => {
      expect(createWebPreview).toHaveBeenCalledWith(
        scopeState.current,
        {
          kind: "local",
          url: "http://localhost:5173/admin?tab=users",
        },
        {
          tunnelProvider: "cloudflare",
          operationId: expect.stringMatching(/^preview-operation-cloudflare-/),
          name: "Admin preview",
        },
      );
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(selectWebPreviews(usePreviewStore.getState())).toEqual([]);

    act(() => {
      usePreviewStore
        .getState()
        .applyPreviewState(
          scopeState.current,
          createdPreview("preview-1", "Admin preview"),
          "binding-a-1-epoch",
          1,
        );
    });
    expect(selectWebPreviews(usePreviewStore.getState())).toEqual([
      expect.objectContaining({ previewId: "preview-1", name: "Admin preview" }),
    ]);
  });

  it("rejects non-loopback and HTTPS addresses before sending a create request", async () => {
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(requestWebPreviewCapability).toHaveBeenCalled());

    fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-local-url"), {
      target: { value: "https://example.com" },
    });
    await waitFor(() =>
      expect(
        baseElement.querySelector('[data-slot="web-preview-local-url-error"]'),
      ).toBeInTheDocument(),
    );
    expect(getSlot(baseElement, "create-web-preview-submit")).toBeDisabled();
    expect(createWebPreview).not.toHaveBeenCalled();
  });

  it("lets a desktop user type a web path and submit the selected HTML entry", async () => {
    inspectStaticWebPreview.mockResolvedValue({
      success: true,
      htmlEntries: ["home.html", "pages/docs.html"],
    });
    createWebPreview.mockResolvedValue({
      operationId: "operation-2",
      accepted: true,
      previewId: "preview-static",
    });
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
    await waitForCapability(baseElement, "ready");

    fireEvent.click(getSlot(baseElement, "web-preview-source-static"));
    const pathInput = getSlot<HTMLInputElement>(baseElement, "web-preview-static-path");
    expect(pathInput).toBeInstanceOf(HTMLInputElement);
    expect(pathInput).toHaveAttribute("type", "text");
    expect(pathInput).toHaveAttribute("data-path-control", "input");
    fireEvent.change(pathInput, {
      target: { value: "/home/dev/site/" },
    });

    await waitFor(() => {
      expect(inspectStaticWebPreview).toHaveBeenCalledWith(scopeState.current, "/home/dev/site/", {
        signal: expect.any(AbortSignal),
      });
      expect(getSlot(baseElement, "web-preview-static-inspection")).toHaveAttribute(
        "data-status",
        "choose-entry",
      );
    });
    expect(getSlot(baseElement, "create-web-preview-submit")).toBeDisabled();

    fireEvent.click(getSlot(baseElement, "web-preview-entry-select"));
    fireEvent.click(baseElement.querySelector('[data-entry-path="pages/docs.html"]')!);
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));

    await waitFor(() => {
      expect(createWebPreview).toHaveBeenCalledWith(
        scopeState.current,
        {
          kind: "static",
          path: "/home/dev/site/",
          entryPath: "pages/docs.html",
        },
        {
          tunnelProvider: "cloudflare",
          operationId: expect.stringMatching(/^preview-operation-cloudflare-/),
        },
      );
    });
  });

  it("does not use the first HTML entry as an implicit selection", async () => {
    inspectStaticWebPreview.mockResolvedValue({
      success: true,
      htmlEntries: ["only.html"],
    });
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
    await waitForCapability(baseElement, "ready");

    fireEvent.click(getSlot(baseElement, "web-preview-source-static"));
    fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-static-path"), {
      target: { value: "/home/dev/site/" },
    });

    await waitFor(() => expect(inspectStaticWebPreview).toHaveBeenCalledOnce());
    expect(getSlot(baseElement, "create-web-preview-submit")).toBeDisabled();
    expect(createWebPreview).not.toHaveBeenCalled();
  });

  it("selects and persists cpolar without synthesizing a preview entity from its ACK", async () => {
    requestWebPreviewCapability.mockImplementation(resolveCapability(bothProvidersAvailable));
    createWebPreview.mockResolvedValue({
      operationId: "operation-cpolar",
      accepted: true,
      previewId: "preview-cpolar",
    });
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
    await waitForCapability(baseElement, "ready");

    fireEvent.click(getSlot(baseElement, "web-preview-tunnel-provider-select"));
    fireEvent.click(
      baseElement.querySelector(
        '[data-slot="web-preview-tunnel-provider-option"][data-provider="cpolar"]',
      )!,
    );
    await waitFor(() => {
      expect(getSlot(baseElement, "web-preview-tunnel-provider-select")).toHaveAttribute(
        "data-provider",
        "cpolar",
      );
      expect(getSlot(baseElement, "web-preview-capability-status")).toHaveAttribute(
        "data-provider",
        "cpolar",
      );
    });
    expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBe("cpolar");

    fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-local-url"), {
      target: { value: "http://localhost:4173" },
    });
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));

    await waitFor(() => {
      expect(createWebPreview).toHaveBeenCalledWith(
        scopeState.current,
        { kind: "local", url: "http://localhost:4173" },
        {
          tunnelProvider: "cpolar",
          operationId: expect.stringMatching(/^preview-operation-cpolar-/),
        },
      );
    });
    expect(selectWebPreviews(usePreviewStore.getState())).toEqual([]);
  });

  it("falls back without overwriting a saved but unavailable provider", async () => {
    localStorage.setItem(STORAGE_KEYS.webPreviewTunnelProvider, "cpolar");
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);

    await waitForCapability(baseElement, "ready");
    expect(getSlot(baseElement, "web-preview-tunnel-provider-field")).toHaveAttribute(
      "data-provider",
      "cloudflare",
    );
    expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBe("cpolar");
  });

  it("does not persist an automatic fallback to Cpolar as a manual preference", async () => {
    requestWebPreviewCapability.mockImplementation(
      resolveCapability({
        cloudflared: { available: false, error: "Cloudflare Tunnel not found" },
        cpolar: { available: true, command: "/usr/local/bin/cpolar" },
      }),
    );
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);

    await waitForCapability(baseElement, "ready");
    expect(getSlot(baseElement, "web-preview-capability-status")).toHaveAttribute(
      "data-provider",
      "cpolar",
    );
    expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBeNull();
  });

  it("probes the preview origin without credentials and creates a private preview by default", async () => {
    const probe = deferred<Response>();
    const request = vi.fn().mockReturnValue(probe.promise);
    vi.stubGlobal("fetch", request);
    requestWebPreviewCapability.mockImplementation(
      resolveCapability({
        relay: privateCapability.relay,
        cloudflared: { available: false, error: "cloudflared missing" },
        cpolar: { available: false, error: "cpolar missing" },
      }),
    );
    createWebPreview.mockResolvedValue({ accepted: true, previewId: "private-site" });
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(privateCapability.relay.probeUrl, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        signal: expect.any(AbortSignal),
      }),
    );
    fireEvent.change(getSlot(baseElement, "web-preview-local-url"), {
      target: { value: "http://localhost:3000" },
    });
    const submit = getSlot(baseElement, "create-web-preview-submit");
    expect(submit).toBeDisabled();
    expect(getSlot(baseElement, "web-preview-capability-status")).toHaveAttribute(
      "data-status",
      "loading",
    );

    await act(async () => probe.resolve(new Response(null, { status: 204 })));
    await waitForCapability(baseElement, "ready");
    expect(getSlot(baseElement, "web-preview-tunnel-provider-select")).toHaveTextContent(
      "私密直连",
    );
    expect(getSlot(baseElement, "web-preview-capability-status")).not.toHaveTextContent("安装");
    expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBeNull();
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() =>
      expect(createWebPreview).toHaveBeenCalledWith(
        scopeState.current,
        { kind: "local", url: "http://localhost:3000" },
        {
          tunnelProvider: "relay",
          operationId: expect.stringMatching(/^preview-operation-relay-/),
        },
      ),
    );
  });

  it.each(["cloudflare", "cpolar"] as const)(
    "quietly falls back to %s after a 2500ms timeout",
    async (provider) => {
      vi.useFakeTimers();
      const probe = deferred<Response>();
      const request = vi.fn().mockReturnValue(probe.promise);
      vi.stubGlobal("fetch", request);
      localStorage.setItem(STORAGE_KEYS.webPreviewTunnelProvider, "relay");
      requestWebPreviewCapability.mockImplementation(
        resolveCapability({
          ...privateCapability,
          cloudflared:
            provider === "cloudflare"
              ? privateCapability.cloudflared
              : { available: false, error: "not installed" },
        }),
      );
      const { baseElement, queryByRole } = render(
        <CreateWebPreviewDialog open onOpenChange={vi.fn()} />,
      );
      await act(async () => vi.advanceTimersByTimeAsync(2_499));
      const signal = request.mock.calls[0][1].signal as AbortSignal;
      expect(signal.aborted).toBe(false);
      expect(getSlot(baseElement, "web-preview-capability-status")).toHaveAttribute(
        "data-status",
        "loading",
      );
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(signal.aborted).toBe(true);
      const status = getSlot(baseElement, "web-preview-capability-status");
      expect(status).toHaveAttribute("data-provider", provider);
      expect(status).toHaveAttribute("data-status", "ready");
      expect(status).toHaveTextContent("公开链接");
      expect(queryByRole("alert")).toBeNull();
      expect(toastError).not.toHaveBeenCalled();
      expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBe("relay");
      await act(async () => probe.resolve(new Response()));
      expect(getSlot(baseElement, "web-preview-tunnel-provider-field")).toHaveAttribute(
        "data-provider",
        provider,
      );
    },
  );

  it.each(["cloudflare", "cpolar"] as const)(
    "keeps an available saved %s preference even when Relay works",
    async (provider) => {
      localStorage.setItem(STORAGE_KEYS.webPreviewTunnelProvider, provider);
      const request = vi.fn().mockResolvedValue(new Response());
      vi.stubGlobal("fetch", request);
      requestWebPreviewCapability.mockImplementation(resolveCapability(privateCapability));
      const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(request).toHaveBeenCalledOnce());
      await waitForCapability(baseElement, "ready");
      expect(getSlot(baseElement, "web-preview-tunnel-provider-select")).toHaveAttribute(
        "data-provider",
        provider,
      );
    },
  );

  it.each([null, "cpolar"])(
    "prefers reachable Relay over public links with no usable preference (%s)",
    async (preference) => {
      if (preference) localStorage.setItem(STORAGE_KEYS.webPreviewTunnelProvider, preference);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response()));
      requestWebPreviewCapability.mockImplementation(
        resolveCapability({
          ...(preference ? availableCapability : bothProvidersAvailable),
          relay: {
            ...privateCapability.relay,
            mode: "subdomain",
            probeUrl: "https://p1.preview.example/probe",
          },
        }),
      );
      const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
      await waitForCapability(baseElement, "ready");
      expect(getSlot(baseElement, "web-preview-tunnel-provider-select")).toHaveAttribute(
        "data-provider",
        "relay",
      );
      expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBe(preference);
    },
  );

  it("keeps the user's selection made during the probe", async () => {
    const probe = deferred<Response>();
    const request = vi.fn().mockReturnValue(probe.promise);
    vi.stubGlobal("fetch", request);
    requestWebPreviewCapability.mockImplementation(resolveCapability(privateCapability));
    const { baseElement, getByRole } = render(
      <CreateWebPreviewDialog open onOpenChange={vi.fn()} />,
    );
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    const select = getSlot(baseElement, "web-preview-tunnel-provider-select");
    fireEvent.click(select);
    fireEvent.click(getByRole("option", { name: "Cloudflare Tunnel" }));
    await act(async () => probe.resolve(new Response()));
    expect(select).toHaveAttribute("data-provider", "cloudflare");
    expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBe("cloudflare");
  });

  it("keeps a manual private selection through failures, then re-evaluates it on next open", async () => {
    const request = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", request);
    const dialog = (open: boolean) => <CreateWebPreviewDialog open={open} onOpenChange={vi.fn()} />;
    const { baseElement, getByRole, queryByRole, rerender } = render(dialog(true));
    await waitForCapability(baseElement, "ready");
    fireEvent.click(getSlot(baseElement, "web-preview-tunnel-provider-select"));
    fireEvent.click(getByRole("option", { name: "私密直连" }));
    expect(getByRole("alert")).toHaveTextContent("此 Relay 未启用私密直连");
    expect(request).not.toHaveBeenCalled();
    requestWebPreviewCapability.mockImplementation(resolveCapability(privateCapability));
    fireEvent.click(getSlot(baseElement, "web-preview-capability-retry"));
    await waitFor(() => expect(getByRole("alert")).toHaveTextContent("当前网络无法连接预览入口"));
    expect(getSlot(baseElement, "web-preview-tunnel-provider-field")).toHaveAttribute(
      "data-provider",
      "relay",
    );

    rerender(dialog(false));
    rerender(dialog(true));
    await waitForCapability(baseElement, "ready");
    expect(queryByRole("alert")).toBeNull();
    expect(getSlot(baseElement, "web-preview-tunnel-provider-field")).toHaveAttribute(
      "data-provider",
      "cloudflare",
    );
    expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBe("relay");

    request.mockResolvedValueOnce(new Response());
    rerender(dialog(false));
    rerender(dialog(true));
    await waitForCapability(baseElement, "ready");
    expect(getSlot(baseElement, "web-preview-tunnel-provider-field")).toHaveAttribute(
      "data-provider",
      "relay",
    );
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("only explains a disabled Relay when explicitly selected, then retries with a fresh probe", async () => {
    testViewport = "mobile";
    const request = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", request);
    requestWebPreviewCapability
      .mockImplementationOnce(
        resolveCapability({
          ...availableCapability,
          relay: { available: false, error: "未配置预览入口" },
        }),
      )
      .mockImplementationOnce(resolveCapability(privateCapability));
    const { baseElement, getByRole, queryByRole } = render(
      <CreateWebPreviewDialog open onOpenChange={vi.fn()} />,
    );
    await waitForCapability(baseElement, "ready");
    expect(request).not.toHaveBeenCalled();
    expect(queryByRole("alert")).toBeNull();
    fireEvent.click(getSlot(baseElement, "web-preview-tunnel-provider-select"));
    fireEvent.click(getByRole("option", { name: "私密直连" }));
    expect(getByRole("alert")).toHaveTextContent("未配置预览入口");
    expect(getByRole("alert")).not.toHaveTextContent("安装");
    expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBe("relay");
    fireEvent.click(getSlot(baseElement, "web-preview-capability-retry"));
    await waitForCapability(baseElement, "ready");
    expect(request).toHaveBeenCalledOnce();
    expect(getSlot(baseElement, "web-preview-tunnel-provider-select")).toHaveAttribute(
      "data-provider",
      "relay",
    );
  });

  it.each(["network", "http"])(
    "reports a %s failure only after explicitly switching to Relay",
    async (failure) => {
      const request = vi.fn().mockResolvedValue(new Response());
      if (failure === "network") request.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      else request.mockResolvedValueOnce(new Response(null, { status: 503 }));
      vi.stubGlobal("fetch", request);
      requestWebPreviewCapability.mockImplementation(resolveCapability(privateCapability));
      const { baseElement, getByRole, queryByRole } = render(
        <CreateWebPreviewDialog open onOpenChange={vi.fn()} />,
      );
      await waitForCapability(baseElement, "ready");
      const select = getSlot(baseElement, "web-preview-tunnel-provider-select");
      expect(select).toHaveAttribute("data-provider", "cloudflare");
      expect(queryByRole("alert")).toBeNull();
      expect(toastError).not.toHaveBeenCalled();
      fireEvent.change(getSlot(baseElement, "web-preview-local-url"), {
        target: { value: "http://localhost:3000" },
      });
      fireEvent.click(select);
      fireEvent.click(getByRole("option", { name: "私密直连" }));
      expect(getByRole("alert")).toHaveTextContent("当前网络无法连接预览入口");
      expect(getSlot(baseElement, "create-web-preview-submit")).toBeDisabled();
      fireEvent.click(getSlot(baseElement, "web-preview-capability-retry"));
      await waitForCapability(baseElement, "ready");
      expect(select).toHaveAttribute("data-provider", "relay");
      expect(getSlot(baseElement, "create-web-preview-submit")).toBeEnabled();
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("aborts old probes on a rebind or close and never applies late results to a new opening", async () => {
    const old = deferred<Response>();
    const request = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(old.promise)
      .mockRejectedValueOnce(new TypeError("offline"));
    vi.stubGlobal("fetch", request);
    requestWebPreviewCapability.mockImplementation(resolveCapability(privateCapability));
    const dialog = (open: boolean) => <CreateWebPreviewDialog open={open} onOpenChange={vi.fn()} />;
    const { baseElement, rerender } = render(dialog(true));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    act(() => {
      activateScope("proxy-a", "binding-a-2");
    });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
    rerender(dialog(false));
    expect(request.mock.calls[1][1].signal.aborted).toBe(true);
    rerender(dialog(true));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    await waitForCapability(baseElement, "ready");
    await act(async () => old.resolve(new Response()));
    expect(getSlot(baseElement, "web-preview-tunnel-provider-field")).toHaveAttribute(
      "data-provider",
      "cloudflare",
    );
  });

  it("disables creation when the selected provider executable is missing", async () => {
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
    await waitForCapability(baseElement, "ready");

    fireEvent.click(getSlot(baseElement, "web-preview-tunnel-provider-select"));
    fireEvent.click(
      baseElement.querySelector(
        '[data-slot="web-preview-tunnel-provider-option"][data-provider="cpolar"]',
      )!,
    );
    fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-local-url"), {
      target: { value: "http://localhost:3000" },
    });

    await waitForCapability(baseElement, "missing");
    expect(getSlot(baseElement, "web-preview-capability-status")).toHaveAttribute(
      "data-provider",
      "cpolar",
    );
    expect(getSlot(baseElement, "create-web-preview-submit")).toBeDisabled();
    expect(createWebPreview).not.toHaveBeenCalled();
  });

  it("refreshes the selected Cpolar without switching to an available Cloudflare", async () => {
    const { baseElement, getByRole } = render(
      <CreateWebPreviewDialog open onOpenChange={vi.fn()} />,
    );
    await waitForCapability(baseElement, "ready");

    fireEvent.click(getSlot(baseElement, "web-preview-tunnel-provider-select"));
    fireEvent.click(getByRole("option", { name: "Cpolar" }));
    await waitForCapability(baseElement, "missing");

    await act(async () => {
      fireEvent.click(getSlot(baseElement, "web-preview-capability-retry"));
    });
    expect(requestWebPreviewCapability).toHaveBeenLastCalledWith(scopeState.current, true, {
      signal: expect.any(AbortSignal),
    });
    expect(getSlot(baseElement, "web-preview-capability-status")).toHaveTextContent(
      "未找到 Cpolar",
    );
    expect(localStorage.getItem(STORAGE_KEYS.webPreviewTunnelProvider)).toBe("cpolar");

    requestWebPreviewCapability.mockImplementation(resolveCapability(bothProvidersAvailable));
    fireEvent.click(getSlot(baseElement, "web-preview-capability-retry"));
    await waitForCapability(baseElement, "ready");
    expect(getSlot(baseElement, "web-preview-capability-status")).toHaveTextContent(
      "Cpolar 已安装",
    );
  });

  it("navigates into a folder and inspects it only after choosing the current folder", async () => {
    useFileStore.setState({
      tree: new Map([
        ["/home/dev", [{ name: "site", isDir: true }]],
        ["/home/dev/site", [{ name: "index.html", isDir: false }]],
      ]),
      cwd: "",
      homePath: "/home/dev",
      agentCli: null,
    });
    inspectStaticWebPreview.mockResolvedValue({
      success: true,
      entryPath: "index.html",
      htmlEntries: ["index.html"],
    });
    createWebPreview.mockResolvedValue({
      operationId: "operation-browser-directory",
      accepted: true,
      previewId: "preview-browser-directory",
    });
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
    await waitForCapability(baseElement, "ready");

    fireEvent.click(getSlot(baseElement, "web-preview-source-static"));
    fireEvent.focus(getSlot(baseElement, "web-preview-static-path"));
    fireEvent.click(baseElement.querySelector('[data-slot="file-entry"][data-entry-name="site"]')!);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 350));
    });
    expect(inspectStaticWebPreview).not.toHaveBeenCalled();
    fireEvent.click(getSlot(baseElement, "select-current-directory"));

    await waitFor(() => {
      expect(inspectStaticWebPreview).toHaveBeenCalledWith(scopeState.current, "/home/dev/site/", {
        signal: expect.any(AbortSignal),
      });
      expect(getSlot(baseElement, "web-preview-static-inspection")).toHaveAttribute(
        "data-entry-path",
        "index.html",
      );
    });
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
    await waitFor(() => {
      expect(createWebPreview).toHaveBeenCalledWith(
        scopeState.current,
        {
          kind: "static",
          path: "/home/dev/site/",
          entryPath: "index.html",
        },
        {
          tunnelProvider: "cloudflare",
          operationId: expect.stringMatching(/^preview-operation-cloudflare-/),
        },
      );
    });
  });

  it("does not create a static preview with an inspection from a previous path", async () => {
    const nextInspection = deferred<{
      success: boolean;
      entryPath: string;
      htmlEntries: string[];
    }>();
    inspectStaticWebPreview
      .mockResolvedValueOnce({
        success: true,
        entryPath: "old.html",
        htmlEntries: ["old.html"],
      })
      .mockReturnValueOnce(nextInspection.promise);
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
    await waitForCapability(baseElement, "ready");

    fireEvent.click(getSlot(baseElement, "web-preview-source-static"));
    const pathInput = getSlot<HTMLInputElement>(baseElement, "web-preview-static-path");
    fireEvent.change(pathInput, { target: { value: "/home/dev/old-site/" } });
    await waitFor(() => {
      expect(getSlot(baseElement, "web-preview-static-inspection")).toHaveAttribute(
        "data-entry-path",
        "old.html",
      );
    });

    fireEvent.change(pathInput, { target: { value: "/home/dev/new-site/" } });
    const submit = getSlot(baseElement, "create-web-preview-submit");
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(createWebPreview).not.toHaveBeenCalled();
    await waitFor(() => expect(inspectStaticWebPreview).toHaveBeenCalledTimes(2));

    await act(async () => {
      nextInspection.resolve({
        success: true,
        entryPath: "new.html",
        htmlEntries: ["new.html"],
      });
      await nextInspection.promise;
    });
    await waitFor(() => expect(submit).toBeEnabled());
  });

  it("lets a phone user browse to an HTML file and submits its absolute path", async () => {
    testViewport = "mobile";
    useFileStore.setState({
      tree: new Map([
        [
          "/home/dev",
          [
            { name: "landing.html", isDir: false },
            { name: "styles.css", isDir: false },
          ],
        ],
      ]),
      treeWithHidden: new Map(),
      cwd: "",
      homePath: "/home/dev",
      agentCli: null,
    });
    inspectStaticWebPreview.mockResolvedValue({
      success: true,
      entryPath: "landing.html",
      htmlEntries: ["landing.html"],
    });
    createWebPreview.mockResolvedValue({
      operationId: "operation-mobile-file",
      accepted: true,
      previewId: "preview-mobile-file",
    });
    const { baseElement, getByRole } = render(
      <CreateWebPreviewDialog open onOpenChange={vi.fn()} />,
    );
    await waitForCapability(baseElement, "ready");

    fireEvent.click(getSlot(baseElement, "web-preview-source-static"));
    const pathInput = getByRole("textbox", { name: "网页位置" });
    const pathButton = getByRole("button", { name: "浏览网页位置" });
    expect(pathInput).not.toHaveFocus();

    fireEvent.click(pathButton);
    fireEvent.click(
      baseElement.querySelector('[data-slot="file-entry"][data-entry-name="landing.html"]')!,
    );
    expect(pathInput).toHaveValue("/home/dev/landing.html");

    await waitFor(() => {
      expect(inspectStaticWebPreview).toHaveBeenCalledWith(
        scopeState.current,
        "/home/dev/landing.html",
        { signal: expect.any(AbortSignal) },
      );
    });
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
    await waitFor(() => {
      expect(createWebPreview).toHaveBeenCalledWith(
        scopeState.current,
        {
          kind: "static",
          path: "/home/dev/landing.html",
          entryPath: "landing.html",
        },
        {
          tunnelProvider: "cloudflare",
          operationId: expect.stringMatching(/^preview-operation-cloudflare-/),
        },
      );
    });
  });

  it("rechecks cloudflared with a refreshed login-shell PATH", async () => {
    requestWebPreviewCapability
      .mockImplementationOnce(
        resolveCapability({
          cloudflared: { available: false, error: "cloudflared-missing-sentinel" },
          cpolar: { available: false, error: "Cpolar not found" },
        }),
      )
      .mockImplementationOnce(resolveCapability());
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);

    await waitForCapability(baseElement, "missing");
    fireEvent.click(getSlot(baseElement, "web-preview-capability-retry"));

    await waitFor(() => {
      expect(requestWebPreviewCapability).toHaveBeenNthCalledWith(1, scopeState.current, false, {
        signal: expect.any(AbortSignal),
      });
      expect(requestWebPreviewCapability).toHaveBeenNthCalledWith(2, scopeState.current, true, {
        signal: expect.any(AbortSignal),
      });
    });
    await waitForCapability(baseElement, "ready");
  });

  it("renders the controller-owned capability failure", async () => {
    requestWebPreviewCapability.mockImplementationOnce(async (scope: PreviewScope) => {
      usePreviewStore.getState().setCapabilityLoading(scope);
      usePreviewStore.getState().setCapabilityError(scope, "capability detection failed");
      return { success: false as const, error: "capability detection failed" };
    });

    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);

    await waitForCapability(baseElement, "error");
    expect(getSlot(baseElement, "web-preview-capability-status")).toHaveTextContent(
      "capability detection failed",
    );
  });

  it("shows detected candidate paths and cross-platform installation guidance", async () => {
    requestWebPreviewCapability.mockImplementation(
      resolveCapability({
        cloudflared: {
          available: false,
          error: "cloudflared-failure-sentinel",
          suggestions: ["/usr/local/bin/cloudflared"],
        },
        cpolar: { available: false, error: "Cpolar not found" },
      }),
    );
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);

    await waitForCapability(baseElement, "missing");
    expect(
      baseElement.querySelector(
        '[data-slot="web-preview-cloudflared-suggestion"][data-path="/usr/local/bin/cloudflared"]',
      ),
    ).toBeInTheDocument();
    expect(getSlot(baseElement, "web-preview-cloudflared-install-link")).toHaveAttribute(
      "href",
      "https://developers.cloudflare.com/tunnel/downloads/",
    );
  });

  it("drops a capability result that arrives after the dialog closes", async () => {
    const capabilityRequest = deferred<ReturnType<typeof capabilityResult>>();
    requestWebPreviewCapability.mockImplementationOnce(
      async (scope: PreviewScope, _refreshPath: boolean, options: { signal?: AbortSignal }) => {
        usePreviewStore.getState().setCapabilityLoading(scope);
        const result = await capabilityRequest.promise;
        if (!options?.signal?.aborted) {
          usePreviewStore.getState().setCapability(scope, result.capability);
        }
        return result;
      },
    );
    useFileStore.setState({ homePath: "/current-home" });
    const rendered = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);

    await waitFor(() => expect(requestWebPreviewCapability).toHaveBeenCalledTimes(1));
    const signal = requestWebPreviewCapability.mock.calls[0]?.[2]?.signal as
      | AbortSignal
      | undefined;
    rendered.rerender(<CreateWebPreviewDialog open={false} onOpenChange={vi.fn()} />);
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      capabilityRequest.resolve(capabilityResult(bothProvidersAvailable));
      await capabilityRequest.promise;
    });

    expect(useFileStore.getState().homePath).toBe("/current-home");
    expect(usePreviewStore.getState().capability).toBeNull();
  });

  it("drops a static inspection that arrives after the same Proxy is rebound", async () => {
    const inspectionRequest = deferred<{
      success: boolean;
      entryPath: string;
      htmlEntries: string[];
    }>();
    inspectStaticWebPreview.mockReturnValueOnce(inspectionRequest.promise);
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
    await waitForCapability(baseElement, "ready");
    fireEvent.click(getSlot(baseElement, "web-preview-source-static"));
    fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-static-path"), {
      target: { value: "/home/dev/old-site/" },
    });
    await waitFor(() => expect(inspectStaticWebPreview).toHaveBeenCalledTimes(1));

    activateScope("proxy-a", "binding-a-2");
    await act(async () => {
      inspectionRequest.resolve({
        success: true,
        entryPath: "stale.html",
        htmlEntries: ["stale.html"],
      });
      await inspectionRequest.promise;
    });

    expect(
      baseElement.querySelector('[data-slot="web-preview-static-inspection"]'),
    ).not.toHaveAttribute("data-entry-path", "stale.html");
  });

  it("reuses the operation id when a binding change makes the create result uncertain", async () => {
    const createRequest = deferred<{
      operationId: string;
      accepted: boolean;
      previewId: string;
    }>();
    createWebPreview.mockReturnValueOnce(createRequest.promise).mockResolvedValueOnce({
      operationId: "operation-retried",
      accepted: false,
      error: "already handled",
    });
    const onOpenChange = vi.fn();
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={onOpenChange} />);
    await waitForCapability(baseElement, "ready");
    fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-local-url"), {
      target: { value: "http://localhost:5173" },
    });
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
    await waitFor(() => expect(createWebPreview).toHaveBeenCalledTimes(1));

    const oldScope = createWebPreview.mock.calls[0]?.[0];
    const operationId = createWebPreview.mock.calls[0]?.[2]?.operationId;
    expect(oldScope).toEqual({ proxyId: "proxy-a", bindingId: "binding-a-1" });
    expect(operationId).toMatch(/^preview-operation-cloudflare-/);
    activateScope("proxy-a", "binding-a-2");

    await act(async () => {
      createRequest.reject(new Error("connection interrupted"));
      await createRequest.promise.catch(() => undefined);
    });
    await waitForCapability(baseElement, "ready");
    await waitFor(() => expect(getSlot(baseElement, "create-web-preview-submit")).toBeEnabled());
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
    await waitFor(() => expect(createWebPreview).toHaveBeenCalledTimes(2));

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(createWebPreview.mock.calls[1]?.[0]).toEqual({
      proxyId: "proxy-a",
      bindingId: "binding-a-2",
    });
    expect(createWebPreview.mock.calls[1]?.[2]?.operationId).toBe(operationId);
  });

  it("retains an uncertain operation id and clears it after every definitive result", async () => {
    let rejectFirstAttempt: (error: Error) => void = () => undefined;
    const firstAttempt = new Promise((_, reject) => {
      rejectFirstAttempt = reject;
    });
    createWebPreview
      .mockReturnValueOnce(firstAttempt)
      .mockResolvedValueOnce({
        operationId: "operation-retried",
        accepted: true,
        previewId: "preview-retried",
      })
      .mockResolvedValueOnce({
        operationId: "operation-rejected-one",
        accepted: false,
        error: "rejected-one",
      })
      .mockResolvedValueOnce({
        operationId: "operation-rejected-two",
        accepted: false,
        error: "rejected-two",
      });
    const onOpenChange = vi.fn();
    const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={onOpenChange} />);
    await waitForCapability(baseElement, "ready");
    fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-local-url"), {
      target: { value: "http://localhost:4173" },
    });

    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
    expect(getSlot(baseElement, "web-preview-local-url")).toBeDisabled();
    expect(getSlot(baseElement, "web-preview-source-local")).toBeDisabled();
    expect(getSlot(baseElement, "create-web-preview-cancel")).toBeDisabled();
    expect(
      baseElement.querySelector('[data-slot="dialog-close"], [data-slot="sheet-close"]'),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onOpenChange).not.toHaveBeenCalled();

    rejectFirstAttempt(new Error("preview-create-failure"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("preview-create-failure"));
    await waitFor(() => expect(getSlot(baseElement, "create-web-preview-submit")).toBeEnabled());
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
    await waitFor(() => expect(createWebPreview).toHaveBeenCalledTimes(2));

    expect(createWebPreview.mock.calls[0]?.[2]?.operationId).toBeTruthy();
    expect(createWebPreview.mock.calls[1]?.[2]?.operationId).toBe(
      createWebPreview.mock.calls[0]?.[2]?.operationId,
    );

    await waitFor(() => expect(getSlot(baseElement, "create-web-preview-submit")).toBeEnabled());
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
    await waitFor(() => expect(createWebPreview).toHaveBeenCalledTimes(3));
    expect(createWebPreview.mock.calls[2]?.[2]?.operationId).not.toBe(
      createWebPreview.mock.calls[1]?.[2]?.operationId,
    );

    await waitFor(() => expect(getSlot(baseElement, "create-web-preview-submit")).toBeEnabled());
    fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
    await waitFor(() => expect(createWebPreview).toHaveBeenCalledTimes(4));
    expect(createWebPreview.mock.calls[3]?.[2]?.operationId).not.toBe(
      createWebPreview.mock.calls[2]?.[2]?.operationId,
    );
  });

  it.each(["source", "provider", "name"] as const)(
    "starts a new operation after the web %s fingerprint changes",
    async (field) => {
      requestWebPreviewCapability.mockImplementation(resolveCapability(bothProvidersAvailable));
      createWebPreview.mockRejectedValueOnce(new Error("uncertain")).mockResolvedValueOnce({
        operationId: "operation-rejected",
        accepted: false,
        error: "rejected",
      });
      const { baseElement } = render(<CreateWebPreviewDialog open onOpenChange={vi.fn()} />);
      await waitForCapability(baseElement, "ready");
      fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-local-url"), {
        target: { value: "http://localhost:4173" },
      });
      fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith("uncertain"));
      await waitFor(() => expect(getSlot(baseElement, "create-web-preview-submit")).toBeEnabled());

      if (field === "source") {
        fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-local-url"), {
          target: { value: "http://localhost:5174" },
        });
      } else if (field === "name") {
        fireEvent.change(getSlot<HTMLInputElement>(baseElement, "web-preview-name"), {
          target: { value: "Changed name" },
        });
      } else {
        fireEvent.click(getSlot(baseElement, "web-preview-tunnel-provider-select"));
        fireEvent.click(
          baseElement.querySelector(
            '[data-slot="web-preview-tunnel-provider-option"][data-provider="cpolar"]',
          )!,
        );
        await waitFor(() =>
          expect(getSlot(baseElement, "web-preview-tunnel-provider-select")).toHaveAttribute(
            "data-provider",
            "cpolar",
          ),
        );
      }

      fireEvent.click(getSlot(baseElement, "create-web-preview-submit"));
      await waitFor(() => expect(createWebPreview).toHaveBeenCalledTimes(2));
      expect(createWebPreview.mock.calls[1]?.[2]?.operationId).not.toBe(
        createWebPreview.mock.calls[0]?.[2]?.operationId,
      );
    },
  );
});
