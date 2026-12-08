import { afterEach, expect, it, vi } from "vitest";
import { FILE_TUNNEL_HEALTH_HEADER } from "@dev-anywhere/shared";
import { CloudflareFileRoute, uploadFileViaCloudflare } from "./cloudflare-file-transfer";

const grant = "https://file-test.trycloudflare.com/files/" + "a".repeat(32);
afterEach(() => vi.unstubAllGlobals());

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
    route.setEndpoint("https://old.trycloudflare.com");
    route.setEndpoint("https://new.trycloudflare.com");
    finish(healthy());
    await vi.advanceTimersByTimeAsync(0);
    expect(route.readyOrigin).toBeNull();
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
