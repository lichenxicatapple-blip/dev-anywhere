import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ControlErrorCode,
  DirectFileChannel,
  DirectFileConnectionError,
} from "@dev-anywhere/shared";
import type { ControlErrorCode as ControlErrorCodeType } from "@dev-anywhere/shared";
import { toast } from "@/components/toast";
import * as destination from "./direct-download-destination";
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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

  function warmDownload(size?: number) {
    vi.stubGlobal("navigator", { serviceWorker: { controller: {} } });
    const relay = makeRelayWithResponse({ url: "/api/remote-files/file", size });
    const channel = new DirectFileChannel(vi.fn());
    const open = vi.fn().mockResolvedValue({
      channel,
      size: size ?? 1,
      signal: new AbortController().signal,
      close: vi.fn(),
    });
    Object.assign(relay.fileDirect, { ready: true, open, matches: () => true });
    vi.mocked(relay.requestRemoteFileUrl).mockResolvedValue({
      sessionId: "s1",
      success: true,
      size,
      direct: {
        bindingId: "b",
        sessionId: "s1",
        path: "/file.txt",
        version: { size: size ?? 1, mtimeMs: 1 },
      },
      relayUrl: async () => "/api/remote-files/file",
    });
    const write = vi.fn();
    const writer = new WritableStream<Uint8Array>({ write }).getWriter();
    const openDestination = vi
      .spyOn(destination, "openDirectDownloadDestination")
      .mockResolvedValue(writer);
    const download = () => triggerFileDownload({ relay, sessionId: "s1", path: "file.txt" });
    return { download, channel, open, openDestination, write };
  }

  it.each([0, 1, undefined])(
    "prefers a warm peer even when the advertised size is %s",
    async (size) => {
      const { download, channel, open, openDestination, write } = warmDownload(size);
      const actual = size ?? 1;
      if (actual) channel.receive(Uint8Array.of(1));
      channel.receive(JSON.stringify({ type: "finish" }));
      await expect(download()).resolves.toEqual({ ok: true, path: "file.txt" });
      expect(open).toHaveBeenCalledOnce();
      expect(openDestination).toHaveBeenCalledWith(
        expect.anything(),
        "file.txt",
        actual,
        expect.any(AbortSignal),
        expect.any(Function),
      );
      expect(write).toHaveBeenCalledTimes(actual);
      expect(clickSpy).not.toHaveBeenCalled();
      expect(toast.dismiss).toHaveBeenCalledWith("download-id");
    },
  );

  it("falls back to the Relay URL once if direct setup fails", async () => {
    const { download, open, openDestination } = warmDownload(1);
    open.mockRejectedValueOnce(new Error("peer disconnected"));
    await expect(download()).resolves.toEqual({ ok: true, path: "file.txt" });
    expect(openDestination).not.toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalledOnce();
  });

  it("continues an interrupted download in its original writer at the next unwritten byte", async () => {
    const { download, channel, write } = warmDownload(4);
    const fetchMock = vi.fn(
      async () =>
        new Response(Uint8Array.of(3, 4), {
          status: 206,
          headers: { "Content-Range": "bytes 2-3/4" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    channel.receive(Uint8Array.of(1, 2));
    const pending = download();
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    channel.close(new DirectFileConnectionError("connection lost"));
    await expect(pending).resolves.toEqual({ ok: true, path: "file.txt" });
    expect(write.mock.calls.map(([bytes]) => [...bytes])).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "/api/remote-files/file",
      expect.objectContaining({ headers: { Range: "bytes=2-3" } }),
    );
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it.each([
    { status: 200, range: "", body: [1, 2, 3, 4] },
    { status: 206, range: "bytes 0-1/4", body: [1, 2] },
    { status: 206, range: "bytes 2-3/5", body: [3, 4] },
    { status: 206, range: "bytes 2-3/4", body: [3, 4, 5] },
  ])(
    "refuses an unsafe resume response ($status, $range) without replaying the prefix",
    async ({ status, range, body }) => {
      const { download, channel, write } = warmDownload(4);
      const response = new Response(Uint8Array.from(body), {
        status,
        headers: { "Content-Range": range, "Content-Length": String(body.length) },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => response),
      );
      channel.receive(Uint8Array.of(1, 2));
      const result = download();
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      channel.close();
      await expect(result).resolves.toMatchObject({ ok: false });
      expect(write).toHaveBeenCalledOnce();
      expect(clickSpy).not.toHaveBeenCalled();
    },
  );

  it("does not start a second download once the browser has taken ownership", async () => {
    const { download, channel } = warmDownload(1);
    channel.receive(JSON.stringify({ type: "error", message: "interrupted" }));
    await expect(download()).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("interrupted"),
    });
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it("does not fall back when the user cancels the browser download", async () => {
    const { download, openDestination } = warmDownload(1);
    openDestination.mockRejectedValueOnce(new DOMException("cancelled", "AbortError"));
    await expect(download()).resolves.toEqual({ ok: false, cancelled: true });
    expect(clickSpy).not.toHaveBeenCalled();
  });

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
