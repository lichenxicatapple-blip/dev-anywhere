// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DirectFileRoute } from "./direct-file-transfer";
import { ImagePreviewLoader } from "./image-preview-loader";
import { FileVersionConflict } from "@dev-anywhere/shared";
import type { ImageSource } from "./image-snapshot-reader";

const bytes = (value: string) => new TextEncoder().encode(value);
const original = "abcdef";
function source(path = "a", mtimeMs = 1): ImageSource {
  return {
    proxyId: "proxy",
    path,
    size: original.length,
    mtimeMs,
    mimeType: "image/png",
    relay: vi.fn(async () => ({ url: path, previewUrl: path + "?variant=art" })),
  };
}

function direct(frames: unknown[]) {
  const file = source();
  const open = vi.fn(async () => ({
    size: file.size,
    channel: {
      send: vi.fn(),
      read: async () => {
        if (!frames.length) throw new Error("connection lost");
        return frames.shift();
      },
    },
    close: vi.fn(),
    signal: new AbortController().signal,
  }));
  file.direct = {
    route: { ready: true, matches: () => true, open } as unknown as DirectFileRoute,
    source: {
      sessionId: "s",
      bindingId: "b",
      path: file.path,
      version: { size: file.size, mtimeMs: file.mtimeMs },
    },
  };
  return file;
}
function response(content = original, kind = "original", offset = 0) {
  return new Response(content, {
    status: offset ? 206 : 200,
    headers: {
      "Content-Type": kind === "original" ? "image/png" : "image/webp",
      "X-File-Representation": kind,
      "Content-Length": String(content.length),
      ...(offset && { "Content-Range": `bytes ${offset}-5/6` }),
    },
  });
}
function hold(signal: AbortSignal, prefix = "") {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (prefix) controller.enqueue(bytes(prefix));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }),
    { headers: { "X-File-Representation": "original", "Content-Length": String(original.length) } },
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("versioned image leases", () => {
  it("never resolves a Relay ticket on a healthy direct read", async () => {
    const loader = new ImagePreviewLoader();
    const file = direct([bytes("abc"), bytes("def"), { type: "finish" }]);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const lease = loader.acquire(file, vi.fn());
    expect(await (await lease.original()).text()).toBe(original);
    lease.release();
    const cached = vi.fn();
    loader.acquire(file, cached).release();
    expect(cached).toHaveBeenCalledWith({ original: true, blob: expect.any(Blob) });
    expect(file.direct?.route.open).toHaveBeenCalledTimes(1);
    expect(file.relay).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not resume a direct transfer after an explicit version conflict", async () => {
    const file = direct([
      bytes("abc"),
      { type: "error", errorCode: "OPERATION_CONFLICT", message: "changed" },
    ]);
    const view = new ImagePreviewLoader().acquire(file, vi.fn());
    await expect(view.original()).rejects.toBeInstanceOf(FileVersionConflict);
    expect(file.relay).not.toHaveBeenCalled();
    view.release();
  });

  it("uses art before a direct first byte, and only the missing original suffix after it", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response("fast", "webp95"))
      .mockResolvedValueOnce(response("def", "original", 3));
    vi.stubGlobal("fetch", fetch);
    const notify = vi.fn();
    const first = new ImagePreviewLoader().acquire(direct([]), notify);
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith({ original: false, blob: expect.any(Blob) }),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe("a?variant=art");
    first.release();
    const second = new ImagePreviewLoader().acquire(direct([bytes("abc")]), vi.fn());
    expect(await (await second.original()).text()).toBe(original);
    expect(fetch).toHaveBeenLastCalledWith(
      "a",
      expect.objectContaining({ headers: { Range: "bytes=3-" } }),
    );
    second.release();
  });

  it("preempts A for B's first paint, resumes at the received offset, and serializes originals", async () => {
    const loader = new ImagePreviewLoader();
    let first: AbortSignal | undefined;
    let second: AbortSignal | undefined;
    const fetch = vi.fn(
      async (url: string, init: { signal: AbortSignal; headers?: { Range: string } }) => {
        if (url.includes("?")) return response("q", "webp95");
        if (url === "a" && !init.headers) {
          first = init.signal;
          return hold(first, "abc");
        }
        if (url === "a") return response("def", "original", 3);
        second = init.signal;
        return hold(second);
      },
    );
    vi.stubGlobal("fetch", fetch);
    const onA = vi.fn(),
      onB = vi.fn();
    const a = loader.acquire(source(), onA);
    await vi.waitFor(() => expect(onA).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(1);
    a.displayed();
    await vi.waitFor(() => expect(first).toBeDefined());
    const b = loader.acquire(source("b"), onB);
    expect(first?.aborted).toBe(true);
    await vi.waitFor(() => expect(onB).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls.map((call) => call[0])).toEqual([
      "a?variant=art",
      "a",
      "b?variant=art",
    ]);
    b.displayed();
    await vi.waitFor(() => expect(second).toBeDefined());
    expect(fetch.mock.calls[3]).toMatchObject(["a", { headers: { Range: "bytes=3-" } }]);
    expect(await (await a.original()).text()).toBe(original);
    expect(onA).toHaveBeenCalledTimes(2);
    b.release();
    expect(second?.aborted).toBe(true);
    a.release();
    const next = loader.acquire(source("b"), vi.fn());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(6));
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("b?variant=art");
    next.release();
  });

  it("shares an in-flight stream, cancels pending copies, and aborts on the last close", async () => {
    const loader = new ImagePreviewLoader();
    let signal: AbortSignal | undefined;
    const fetch = vi.fn(async (_: string, options: { signal: AbortSignal }) => {
      signal = options.signal;
      return hold(signal, "abc");
    });
    vi.stubGlobal("fetch", fetch);
    const first = loader.acquire(source(), vi.fn());
    const second = loader.acquire(source(), vi.fn());
    const copy = first.original();
    await vi.waitFor(() => expect(signal).toBeDefined());
    first.release();
    await expect(copy).rejects.toMatchObject({ name: "AbortError" });
    expect(signal?.aborted).toBe(false);
    second.release();
    expect(signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(response());
    const reopened = loader.acquire(source(), vi.fn());
    expect(await (await reopened.original()).text()).toBe(original);
    expect(fetch.mock.calls[1]?.[1]).not.toHaveProperty("headers");
    reopened.release();
  });

  it("lets explicit saves survive close, but invalidates them on unbind", async () => {
    const loader = new ImagePreviewLoader();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response("q", "webp95"))
      .mockResolvedValueOnce(response())
      .mockImplementation((_url, { signal }) => hold(signal));
    vi.stubGlobal("fetch", fetch);
    const first = loader.acquire(source(), vi.fn());
    const download = first.download();
    first.release();
    expect(await (await download).text()).toBe(original);
    expect(fetch).toHaveBeenCalledTimes(2);
    const other = loader.acquire(source("b"), vi.fn());
    const pending = other.download();
    other.release();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    loader.dispose();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch.mock.calls[2]?.[1].signal.aborted).toBe(true);
    expect(() => loader.acquire(source(), vi.fn())).toThrow();
  });

  it("does not refetch an original returned by the art URL, and keys reuse by proxy, path, size and exact mtime", async () => {
    const loader = new ImagePreviewLoader();
    const fetch = vi.fn(async () => response());
    vi.stubGlobal("fetch", fetch);
    const file = source();
    for (const item of [
      file,
      source(),
      { ...file, proxyId: "other" },
      source("b"),
      source("a", 1.002),
    ]) {
      const lease = loader.acquire(item, vi.fn());
      expect(await (await lease.original()).text()).toBe(original);
      lease.displayed();
      lease.release();
    }
    fetch.mockResolvedValueOnce(response("bigger!"));
    const resized = loader.acquire({ ...file, size: 7 }, vi.fn());
    expect((await resized.original()).size).toBe(7);
    resized.release();
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it.each([
    [12, 24],
    [100, 2],
  ])(
    "respects both LRU limits without evicting open windows (%i bytes, %i items)",
    async (bytes, entries) => {
      const loader = new ImagePreviewLoader(bytes, entries);
      const fetch = vi.fn(async () => response());
      vi.stubGlobal("fetch", fetch);
      const a = loader.acquire(source(), vi.fn());
      await a.original();
      async function load(path: string) {
        const lease = loader.acquire(source(path), vi.fn());
        await lease.original();
        lease.release();
      }
      await load("b");
      await load("c");
      a.release();
      await load("a");
      await load("b");
      expect(fetch.mock.calls).toHaveLength(4);
    },
  );

  it("discards partial and stale bodies and never accepts a full response as a requested suffix", async () => {
    const loader = new ImagePreviewLoader();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(
        new Response("short", { headers: { "X-File-Representation": "original" } }),
      )
      .mockResolvedValueOnce(response());
    vi.stubGlobal("fetch", fetch);
    const wrong = loader.acquire(direct([bytes("abc")]), vi.fn());
    await expect(wrong.original()).rejects.toThrow("不匹配");
    wrong.release();
    for (let i = 0; i < 2; i++) {
      const bad = loader.acquire(source(), vi.fn());
      await expect(bad.original()).rejects.toBeInstanceOf(FileVersionConflict);
      bad.release();
    }
    const ok = loader.acquire(source(), vi.fn());
    expect(await (await ok.original()).text()).toBe(original);
    ok.release();
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
