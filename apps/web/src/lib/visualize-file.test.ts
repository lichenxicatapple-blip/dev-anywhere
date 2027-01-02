import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadFileDirect, type DirectFileRoute } from "./direct-file-transfer";
import { VisualizeCache } from "./visualize-file";

vi.mock("./direct-file-transfer", () => ({ downloadFileDirect: vi.fn() }));

const encoded = new TextEncoder().encode("<p>可视化</p>");
const version = { size: encoded.byteLength, mtimeMs: 1234.5 };
const scope = { proxyId: "dev", bindingId: "one" };
const path = "/tmp/chart.html";
const ticket = { sessionId: "s", success: true, path, url: "/api/remote-files/token", ...version };
const direct = { sessionId: "s", bindingId: scope.bindingId, path, version };
const max = 2 * 1024 * 1024;

function setup() {
  const cache = new VisualizeCache(scope);
  const request = vi.fn().mockResolvedValue(ticket);
  const relay = {
    requestRemoteFileUrl: request,
    getPreviewScope: vi.fn(() => scope),
    fileDirect: { ready: true } as DirectFileRoute,
  };
  const controller = new AbortController();
  const load = (refresh = false, raw = "chart.html", session = "s") =>
    cache.load(relay, session, raw, controller.signal, refresh);
  return { load, request, cache, relay, controller };
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(encoded)),
  );
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("visualization file snapshots", () => {
  it("uses direct bytes and validates the metadata version even on cache hits", async () => {
    const { load, request, relay } = setup();
    request.mockResolvedValue({ ...ticket, direct, url: undefined });
    vi.mocked(downloadFileDirect).mockImplementation(async (_route, _direct, open, { signal }) => {
      const sink = await open(version.size, signal!);
      await sink.write(encoded.subarray(0, 6));
      await sink.write(encoded.subarray(6));
      await sink.close();
      return true;
    });
    const first = await load();
    expect(first.html).toBe("<p>可视化</p>");
    expect(await load()).toBe(first);
    expect(request).toHaveBeenCalledTimes(2);
    expect(downloadFileDirect).toHaveBeenCalledExactlyOnceWith(
      relay.fileDirect,
      direct,
      expect.any(Function),
      { signal: expect.any(AbortSignal) },
    );
    await load(true);
    expect(downloadFileDirect).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("discards partial direct bytes and falls back to the version-locked Relay ticket", async () => {
    const { load, request } = setup();
    const relayUrl = vi.fn().mockResolvedValue(ticket.url);
    request.mockResolvedValue({ ...ticket, direct, url: undefined, relayUrl });
    vi.mocked(downloadFileDirect).mockImplementation(async (_route, _direct, open, { signal }) => {
      const sink = await open(version.size, signal!);
      await sink.write(new Uint8Array([255]));
      throw new Error("peer closed");
    });
    expect((await load()).html).toBe("<p>可视化</p>");
    expect(relayUrl).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      ticket.url,
      expect.objectContaining({
        cache: "no-store",
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("rejects remote paths, unexpected tickets, metadata and oversized files before reading", async () => {
    const { load, request } = setup();
    await expect(load(false, "//server/a.html")).rejects.toThrow("无效");
    expect(request).not.toHaveBeenCalled();
    for (const changes of [
      { path: "//evil/chart.html" },
      { path: "/tmp/file.js" },
      { path: "src/a.html" },
      { path: "https://evil/a.html" },
      { sessionId: "other" },
      { mtimeMs: undefined },
      { size: 0 },
      { size: -1 },
      { size: 1.5 },
      { url: "https://evil/file" },
      { url: "/api/sessions" },
      { url: ticket.url + "?variant=art" },
      { direct: { ...direct, bindingId: "other" } },
      { direct: { ...direct, path: "/other.html" } },
      { direct: { ...direct, version: { ...version, size: 1 } } },
    ]) {
      request.mockResolvedValueOnce({ ...ticket, ...changes });
      await expect(load()).rejects.toThrow("无效");
    }
    request.mockResolvedValueOnce({ ...ticket, size: max + 1 });
    await expect(load()).rejects.toThrow("2 MiB");
    expect(fetch).not.toHaveBeenCalled();
    expect(downloadFileDirect).not.toHaveBeenCalled();
  });

  it("cancels a body advertising or delivering more than 2 MiB", async () => {
    const { load, request } = setup();
    request.mockResolvedValue({ ...ticket, size: max });
    for (const header of [true, false]) {
      const cancel = vi.fn();
      const body = new ReadableStream({
        start(s) {
          if (!header) {
            s.enqueue(new Uint8Array(max));
            s.enqueue(new Uint8Array([1]));
          }
        },
        cancel,
      });
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response(body, header ? { headers: { "content-length": String(max + 1) } } : {}),
      );
      await expect(load()).rejects.toThrow("2 MiB");
      expect(cancel).toHaveBeenCalledOnce();
    }
  });

  it("never caches a failed, short, changed, or invalid UTF-8 response", async () => {
    const { load } = setup();
    for (const body of [
      new Response("conflict", { status: 409 }),
      new Response("no", { status: 404 }),
      new Response(encoded.slice(0, -1)),
      new Response(encoded, { headers: { "content-length": "2" } }),
      new Response(new Uint8Array(version.size).fill(255)),
      new Response(new Uint8Array(version.size)),
    ]) {
      vi.mocked(fetch).mockResolvedValueOnce(body);
      await expect(load()).rejects.toThrow();
    }
    expect((await load()).html).toBe("<p>可视化</p>");
    expect(fetch).toHaveBeenCalledTimes(7);
  });

  it("partitions by path, session and version, evicts least recently used files and clears state", async () => {
    const { load, request, cache } = setup();
    const first = await load();
    cache.saveState(first.key, '{"modelContent":"I"}');
    request.mockResolvedValueOnce({ ...ticket, mtimeMs: 56 });
    expect(await load()).not.toBe(first);
    request.mockResolvedValueOnce({ ...ticket, sessionId: "s2" });
    expect(await load(false, "chart.html", "s2")).not.toBe(first);
    for (let n = 0; n < 21; n++) await load(false, n + ".html");
    expect(await load()).toBe(first);
    await load(false, "extra.html");
    expect(await load()).toBe(first);
    request.mockResolvedValueOnce({ ...ticket, mtimeMs: 56 });
    await load();
    expect(fetch).toHaveBeenCalledTimes(26);
    cache.clear();
    expect(cache.state(first.key)).toBe("null");
    expect(await load()).not.toBe(first);
  });

  it("enforces a byte budget independent of entry count and accepts exactly 2 MiB", async () => {
    const { load, request } = setup();
    request.mockResolvedValue({ ...ticket, size: max });
    const text = "a".repeat(max);
    vi.mocked(fetch).mockImplementation(async () => new Response(text));
    const first = await load();
    expect(first.html.length).toBe(max);
    for (let n = 0; n < 3; n++) await load(false, n + ".html");
    expect(await load()).not.toBe(first);
  });

  it.each(["unmount", "disconnect"])(
    "stops an in-flight read on %s and never silently retries",
    async (action) => {
      const { load, cache, controller, request } = setup();
      let notify!: (signal: AbortSignal) => void;
      const started = new Promise<AbortSignal>((resolve) => {
        notify = resolve;
      });
      vi.mocked(fetch).mockImplementationOnce(
        (_url, options) =>
          new Promise((_resolve, reject) => {
            const signal = options!.signal!;
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            notify(signal);
          }),
      );
      const reading = load();
      const signal = await started;
      if (action === "disconnect") cache.clear();
      else controller.abort();
      expect(signal.aborted).toBe(true);
      await expect(reading).rejects.toMatchObject({ name: "AbortError" });
      expect(request).toHaveBeenCalledOnce();
    },
  );

  it("stops before reading metadata from a stale binding", async () => {
    const { load, request, relay } = setup();
    relay.getPreviewScope.mockReturnValue({ ...scope, bindingId: "new" });
    await expect(load()).rejects.toThrow("切换");
    expect(request).not.toHaveBeenCalled();
  });

  it("caches up to 64 height hints with LRU eviction and clears them on scope reset", () => {
    const { cache } = setup();
    cache.saveHeight("k0", { width: 320, height: 420, fileKey: "v1" });
    for (let i = 1; i <= 64; i++) {
      cache.saveHeight(`k${i}`, { width: 320, height: 180 + i });
    }
    expect(cache.heightHint("k0")).toBeUndefined();
    expect(cache.heightHint("k1")).toEqual({ width: 320, height: 181 });
    expect(cache.heightHint("k64")).toEqual({ width: 320, height: 244 });
    cache.saveHeight("bad", { width: 320, height: 0 });
    expect(cache.heightHint("bad")).toBeUndefined();
    cache.clear();
    expect(cache.heightHint("k64")).toBeUndefined();
  });
});
