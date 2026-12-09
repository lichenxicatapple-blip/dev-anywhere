import { afterEach, expect, it, vi } from "vitest";
import { FILE_TUNNEL_HEALTH_HEADER } from "@dev-anywhere/shared";
import {
  CloudflareFileRoute,
  fetchCloudflareFile,
  uploadFileViaCloudflare,
} from "./cloudflare-file-transfer";

const grant = "https://file-test.trycloudflare.com/files/" + "a".repeat(32);
afterEach(() => vi.unstubAllGlobals());

it("allows a preview to fall back when Cloudflare stops sending bytes after headers", async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (_url, { signal }: RequestInit) =>
          new Response(
            new ReadableStream({
              start(controller) {
                signal?.addEventListener("abort", () => controller.error(signal.reason), {
                  once: true,
                });
                controller.enqueue(new Uint8Array([7]));
              },
            }),
            { status: 206 },
          ),
      ),
    );
    const response = await fetchCloudflareFile(grant, new AbortController().signal);
    const reader = response.body!.getReader();
    expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([7]) });
    const failed = expect(reader.read()).rejects.toThrow("预览文件读取超时");
    await vi.advanceTimersByTimeAsync(8_000);
    await failed;
  } finally {
    vi.useRealTimers();
  }
});

it("uploads consecutive chunks and retries only the receipt when confirmation is lost", async () => {
  const size = 8 * 1024 * 1024 + 3;
  const file = new File([new Uint8Array(size)], "data.bin");
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ url: grant }))
    .mockResolvedValueOnce(
      new Response(null, { status: 204, headers: { "x-file-upload": "ready" } }),
    )
    .mockResolvedValueOnce(Response.json({ bytes: size - 3 }))
    .mockResolvedValueOnce(Response.json({ bytes: size }))
    .mockRejectedValueOnce(new Error("connection lost after commit"))
    .mockResolvedValueOnce(Response.json({ path: "/tmp/complete.bin" }));
  vi.stubGlobal("fetch", request);
  const onTransport = vi.fn();
  expect(await uploadFileViaCloudflare("/api/remote-uploads/test", file, { onTransport })).toBe(
    "/tmp/complete.bin",
  );
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "/api/remote-uploads/test",
    grant,
    grant + "?offset=0",
    grant + "?offset=" + (size - 3),
    grant + "?finish",
    grant + "?finish",
  ]);
  expect(request.mock.calls[2]![1].body.size).toBe(size - 3);
  expect(request.mock.calls[3]![1].body.size).toBe(3);
  expect(onTransport).toHaveBeenCalledWith("cloudflare");
});

it("cancels a partial upload without committing or starting another transfer", async () => {
  const controller = new AbortController();
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ url: grant }))
    .mockResolvedValueOnce(
      new Response(null, { status: 204, headers: { "x-file-upload": "ready" } }),
    )
    .mockImplementationOnce(() => {
      controller.abort();
      throw controller.signal.reason;
    })
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", request);
  await expect(
    uploadFileViaCloudflare("/file", new File(["bytes"], "f"), { signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(request.mock.calls.map(([, options]) => options.method)).toEqual([
    "POST",
    "HEAD",
    "POST",
    "DELETE",
  ]);
  expect(request.mock.lastCall).toEqual([
    "/file",
    expect.objectContaining({
      method: "DELETE",
      body: JSON.stringify({ url: grant }),
    }),
  ]);
});

it("abandons a stalled chunk and waits for cleanup before allowing fallback", async () => {
  const deadline = new AbortController();
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) => (ms === 120_000 ? deadline.signal : originalTimeout(ms)));
  let chunkStarted!: (signal: AbortSignal | undefined) => void;
  const chunk = new Promise<AbortSignal | undefined>((resolve) => {
    chunkStarted = resolve;
  });
  let completeCleanup!: (response: Response) => void;
  const cleanup = new Promise<Response>((resolve) => {
    completeCleanup = resolve;
  });
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ url: grant }))
    .mockResolvedValueOnce(
      new Response(null, { status: 204, headers: { "x-file-upload": "ready" } }),
    )
    .mockImplementationOnce((_url, options: RequestInit) => {
      const signal = options.signal ?? undefined;
      chunkStarted(signal);
      return new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    })
    .mockReturnValueOnce(cleanup);
  vi.stubGlobal("fetch", request);
  const fallback = vi.fn();
  try {
    const transfer = uploadFileViaCloudflare("/file", new File(["bytes"], "f")).then(fallback);
    expect(await chunk).toBe(deadline.signal);
    deadline.abort(new DOMException("Timed out", "TimeoutError"));
    await vi.waitFor(() =>
      expect(request.mock.lastCall?.[1]).toMatchObject({
        method: "DELETE",
        body: JSON.stringify({ url: grant }),
      }),
    );
    expect(fallback).not.toHaveBeenCalled();
    completeCleanup(new Response(null, { status: 204 }));
    await transfer;
    expect(fallback).toHaveBeenCalledWith(undefined);
  } finally {
    timeout.mockRestore();
  }
});

it("only marks the current endpoint ready after the browser reaches the file health marker", async () => {
  vi.useFakeTimers();
  const healthy = () =>
    new Response(null, { status: 204, headers: { [FILE_TUNNEL_HEALTH_HEADER]: "1" } });
  let finish!: (response: Response) => void;
  const fetchMock = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(healthy());
  vi.stubGlobal("fetch", fetchMock);
  const route = new CloudflareFileRoute();
  try {
    expect(route.unavailableReason).toBe("cloudflare-no-endpoint");
    route.setEndpoint("https://old.trycloudflare.com");
    expect(route.unavailableReason).toBe("cloudflare-probe-pending");
    route.setEndpoint("https://new.trycloudflare.com");
    finish(healthy());
    await vi.advanceTimersByTimeAsync(0);
    expect(route.readyOrigin).toBeNull();
    expect(route.unavailableReason).toBe("cloudflare-probe-failed");
    await vi.advanceTimersByTimeAsync(1000);
    expect(route.readyOrigin).toBe("https://new.trycloudflare.com");
    route.setEndpoint("https://new.trycloudflare.com");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    route.setEndpoint(null);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(route.readyOrigin).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  } finally {
    route.setEndpoint(null);
    vi.useRealTimers();
  }
});

it("clears readiness on network change and verifies the same tunnel on the new network", async () => {
  const origin = "https://file-test.trycloudflare.com";
  const healthy = () =>
    new Response(null, { status: 204, headers: { [FILE_TUNNEL_HEALTH_HEADER]: "1" } });
  let complete!: (response: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(healthy())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      ),
  );
  const route = new CloudflareFileRoute();
  try {
    route.setEndpoint(origin);
    await vi.waitFor(() => expect(route.readyOrigin).toBe(origin));
    window.dispatchEvent(new Event("online"));
    expect(route.readyOrigin).toBeNull();
    complete(healthy());
    await vi.waitFor(() => expect(route.readyOrigin).toBe(origin));
  } finally {
    route.setEndpoint(null);
  }
});

it("rejects a file grant for a different tunnel before contacting its origin", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ url: grant }));
  vi.stubGlobal("fetch", fetchMock);
  expect(
    await uploadFileViaCloudflare(
      "/file",
      new File(["x"], "x"),
      undefined,
      "https://old.trycloudflare.com",
    ),
  ).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
