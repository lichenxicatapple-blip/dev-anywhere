import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlErrorCode } from "@dev-anywhere/shared";
import type { ControlErrorCode as ControlErrorCodeType } from "@dev-anywhere/shared";
import { toast } from "@/components/toast";
import { useAppStore } from "@/stores/app-store";
import { triggerFileDownload } from "./file-download-trigger";
import type { RelayClient } from "@/services/relay-client";

vi.mock("@/components/toast", () => ({
  toast: { loading: vi.fn(() => "download-id"), dismiss: vi.fn(), info: vi.fn() },
}));

function makeRelayWithResponse(
  resp: Partial<{
    success: boolean;
    path: string;
    url: string;
    size: number;
    error: string;
    errorCode: ControlErrorCodeType;
  }>,
): RelayClient {
  return {
    fileDirect: { ready: false },
    fileTunnel: { readyOrigin: "https://test-files.trycloudflare.com" },
    requestRemoteFileUrl: vi.fn().mockResolvedValue({
      sessionId: "s1",
      success: resp.success ?? true,
      path: resp.path ?? "/tmp/x.log",
      url: resp.url,
      size: resp.size,
      error: resp.error,
      errorCode: resp.errorCode,
    }),
  } as unknown as RelayClient;
}

describe("triggerFileDownload", () => {
  let clickSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    clickSpy = vi.fn();
    // 拦截 anchor click 防 jsdom 真去导航
    HTMLAnchorElement.prototype.click = clickSpy as unknown as () => void;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("requests a remote file URL and triggers browser download with file name from path", async () => {
    const relay = makeRelayWithResponse({
      url: "/api/remote-files/token-1",
      path: "/tmp/build.log",
    });

    const result = await triggerFileDownload({ relay, sessionId: "s1", path: "/tmp/build.log" });

    expect(result.ok).toBe(true);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(relay.requestRemoteFileUrl).toHaveBeenCalledWith("s1", "/tmp/build.log", "download");
  });

  it.each([true, false])(
    "checks the Cloudflare route before handing off a browser download (reachable %s)",
    async (reachable) => {
      const relayUrl = "/api/remote-files/token";
      const url = "https://test-files.trycloudflare.com/files/" + "a".repeat(32);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ url }))
        .mockResolvedValueOnce(
          new Response(null, {
            status: reachable ? 200 : 404,
            headers: { "content-disposition": "attachment; filename=build.log" },
          }),
        );
      vi.stubGlobal("fetch", fetchMock);
      useAppStore.getState().setCloudflareFileTransferEnabled(true);
      let target = "";
      clickSpy.mockImplementation(function (this: HTMLAnchorElement) {
        target = this.getAttribute("href")!;
      });
      try {
        const result = await triggerFileDownload({
          relay: makeRelayWithResponse({ url: relayUrl, size: 4_000_001 }),
          sessionId: "s1",
          path: "build.log",
        });
        expect(result.ok).toBe(true);
        expect(fetchMock.mock.calls[0]![1].body).toBe(JSON.stringify({ transport: "cloudflare" }));
        expect(fetchMock.mock.calls[1]![1].method).toBe("HEAD");
        expect(target).toBe(reachable ? url : relayUrl);
        expect(toast.loading).toHaveBeenCalledExactlyOnceWith(
          "正在下载 build.log",
          expect.objectContaining({ action: expect.objectContaining({ label: "取消" }) }),
        );
        expect(toast.info).not.toHaveBeenCalled();
      } finally {
        useAppStore.getState().setCloudflareFileTransferEnabled(false);
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([0, 3_999_999, 4_000_000, undefined])(
    "downloads through Relay without probing either route when size is %s",
    async (size) => {
      const fetchMock = vi.fn();
      const peer = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("RTCPeerConnection", peer);
      vi.stubGlobal(
        "navigator",
        Object.create(navigator, { serviceWorker: { value: { controller: {} } } }),
      );
      useAppStore.getState().setCloudflareFileTransferEnabled(true);
      try {
        const url = "/api/remote-files/small";
        await triggerFileDownload({
          relay: makeRelayWithResponse({ url, size }),
          sessionId: "s1",
          path: "x",
        });
        expect(clickSpy).toHaveBeenCalledOnce();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(peer).not.toHaveBeenCalled();
      } finally {
        useAppStore.getState().setCloudflareFileTransferEnabled(false);
        vi.unstubAllGlobals();
      }
    },
  );

  it("returns an error with the requested path when proxy reports failure", async () => {
    const relay = makeRelayWithResponse({
      success: false,
      error: "文件不存在",
    });

    const result = await triggerFileDownload({ relay, sessionId: "s1", path: "/missing.log" });

    expect(result).toEqual({ ok: false, error: "下载失败：/missing.log（文件不存在）" });
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it.each([ControlErrorCode.PATH_NOT_FOUND, ControlErrorCode.INVALID_PATH])(
    "downloads the standalone path when the joined terminal path returns %s",
    async (errorCode) => {
      const relay = makeRelayWithResponse({ url: "/api/remote-files/standalone" });
      vi.mocked(relay.requestRemoteFileUrl).mockResolvedValueOnce({
        sessionId: "s1",
        success: false,
        errorCode,
      });

      const path = "artifacts/README.md";
      const fallbackPath = "README.md";
      const result = await triggerFileDownload({ relay, sessionId: "s1", path, fallbackPath });

      expect(result).toEqual({ ok: true, path: fallbackPath });
      expect(relay.requestRemoteFileUrl).toHaveBeenNthCalledWith(1, "s1", path, "download");
      expect(relay.requestRemoteFileUrl).toHaveBeenNthCalledWith(2, "s1", fallbackPath, "download");
      expect(clickSpy).toHaveBeenCalledTimes(1);
    },
  );

  it("reports access denied without trying another file", async () => {
    const relay = makeRelayWithResponse({
      success: false,
      errorCode: ControlErrorCode.PATH_ACCESS_DENIED,
    });
    const result = await triggerFileDownload({
      relay,
      sessionId: "s1",
      path: "artifacts/README.md",
      fallbackPath: "README.md",
    });

    expect(result.ok).toBe(false);
    expect(relay.requestRemoteFileUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it("translates errorCode into Chinese and includes the requested path", async () => {
    const relay = makeRelayWithResponse({
      success: false,
      error: "ENOENT: no such file or directory, lstat '/abs/missing'",
      errorCode: ControlErrorCode.PATH_NOT_FOUND,
    });

    const result = await triggerFileDownload({ relay, sessionId: "s1", path: "/abs/missing" });

    expect(result).toEqual({ ok: false, error: "下载失败：/abs/missing（文件不存在）" });
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it("returns error when relay reports success but omits URL (defensive)", async () => {
    const relay = makeRelayWithResponse({
      success: true,
      url: undefined,
    });

    const result = await triggerFileDownload({ relay, sessionId: "s1", path: "/tmp/x.log" });

    expect(result).toEqual({ ok: false, error: "下载失败：/tmp/x.log" });
    expect(clickSpy).not.toHaveBeenCalled();
  });
});
