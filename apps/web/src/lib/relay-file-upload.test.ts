import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_RELAY_UPLOAD_CHUNK_BYTES } from "@dev-anywhere/shared";
import { uploadRelayFile } from "./relay-file-upload";

const first = 256 * 1024;
const url = "/api/remote-uploads/token";
const file = (size: number) => new File([new Uint8Array(size)], "payload.bin");
const ack = (offset: number, path?: string) => Response.json({ success: true, offset, path });
const start = (init: RequestInit) => Number(new Headers(init.headers).get("Upload-Offset"));
const end = (init: RequestInit) => start(init) + (init.body as Blob).size;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Relay upload receipts", () => {
  it("adapts bounded chunks to confirmed throughput and reports only acknowledged bytes", async () => {
    const chunks: number[] = [];
    const progress: number[] = [];
    const size = 12 * 1024 * 1024;
    let now = 0;
    let written = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (target: string, init: RequestInit) => {
        if (init.method === "POST") {
          expect(target).toBe(url + "/finish");
          expect(written).toBe(size);
          expect(progress.at(-1)).toBeLessThan(size);
          return ack(size, "/tmp/saved");
        }
        expect(target).toBe(url);
        expect(init.method).toBe("PUT");
        expect(start(init)).toBe(written);
        expect(progress.at(-1) ?? 0).toBe(written);
        const bytes = (init.body as Blob).size;
        chunks.push(bytes);
        now += chunks.length === 3 ? 8_000 : 100;
        written += bytes;
        return ack(written);
      }),
    );
    await expect(
      uploadRelayFile(url, file(size), {
        onProgress: (offset) => progress.push(offset),
      }),
    ).resolves.toEqual({ success: true, path: "/tmp/saved" });
    expect(chunks.slice(0, 4)).toEqual([first, 4 * first, MAX_RELAY_UPLOAD_CHUNK_BYTES, 4 * first]);
    expect(Math.max(...chunks)).toBe(MAX_RELAY_UPLOAD_CHUNK_BYTES);
    expect(progress.at(-1)).toBe(size);
  });

  it("recovers after a stalled body from a partial disk offset, ignoring the browser's buffered bytes", async () => {
    vi.useFakeTimers();
    const progress = vi.fn();
    const size = 2 * first;
    const methods: string[] = [];
    let timedOut = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        methods.push(init.method!);
        if (methods.length === 1) {
          return new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener("abort", () => {
              timedOut = true;
              reject(init.signal?.reason);
            }),
          );
        }
        if (init.method === "GET") return ack(timedOut ? 78_901 : 0);
        if (init.method === "POST") return ack(size, "/tmp/resumed");
        if (methods.length === 5) expect(start(init)).toBe(78_901);
        return ack(end(init));
      }),
    );
    const saved = uploadRelayFile(url, file(size), { onProgress: progress });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(progress).not.toHaveBeenCalled();
    expect(methods).toEqual(["PUT", "GET", "GET"]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(saved).resolves.toMatchObject({ path: "/tmp/resumed" });
    expect(methods).toEqual(["PUT", "GET", "GET", "GET", "PUT", "PUT", "POST"]);
    expect(progress.mock.calls).toEqual([
      [78_901, size],
      [78_901 + first, size],
      [size, size],
    ]);
  });

  it("extends the idle deadline only while the Proxy reports new bytes", async () => {
    vi.useFakeTimers();
    const progress = vi.fn();
    const offsets = [10, 20, 30, 100];
    let writer!: AbortSignal;
    let finish!: (value: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        if (init.method === "GET") return ack(offsets.shift()!);
        if (init.method === "POST") return ack(100, "/tmp/slow");
        writer = init.signal!;
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      }),
    );
    const saved = uploadRelayFile(url, file(100), { onProgress: progress });
    await vi.advanceTimersByTimeAsync(21_000);
    expect(writer.aborted).toBe(false);
    expect(progress.mock.calls).toEqual([
      [10, 100],
      [20, 100],
      [30, 100],
    ]);
    finish(ack(100));
    await expect(saved).resolves.toMatchObject({ path: "/tmp/slow" });
    expect(progress).toHaveBeenLastCalledWith(100, 100);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])(
    "never replays data after a lost finish (published=%s)",
    async (published) => {
      vi.useFakeTimers();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(ack(10))
        .mockRejectedValueOnce(new TypeError("connection reset"))
        .mockResolvedValueOnce(ack(10, published ? "/tmp/done" : undefined))
        .mockResolvedValueOnce(ack(10, "/tmp/done"));
      vi.stubGlobal("fetch", fetchMock);
      const progress = vi.fn();
      const saved = uploadRelayFile(url, file(10), { onProgress: progress });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(saved).resolves.toEqual({ success: true, path: "/tmp/done" });
      expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(
        published ? ["PUT", "POST", "GET"] : ["PUT", "POST", "GET", "POST"],
      );
      expect(progress).toHaveBeenCalledExactlyOnceWith(10, 10);
    },
  );

  it("resumes a direct prefix with no speculative PUT at byte zero", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ack(7))
      .mockResolvedValueOnce(ack(10))
      .mockResolvedValueOnce(ack(10, "/tmp/resumed"));
    vi.stubGlobal("fetch", fetchMock);
    const progress = vi.fn();
    await expect(
      uploadRelayFile(url, file(10), { onProgress: progress }, true),
    ).resolves.toMatchObject({ path: "/tmp/resumed" });
    expect(fetchMock.mock.calls[0]![1].method).toBe("GET");
    expect(start(fetchMock.mock.calls[1]![1])).toBe(7);
    expect(progress.mock.calls).toEqual([
      [7, 10],
      [10, 10],
    ]);
  });

  it("bounds status retries and rejects offsets beyond the attempted chunk", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => ack(first + 1));
    vi.stubGlobal("fetch", fetchMock);
    const onProgress = vi.fn();
    const failed = expect(uploadRelayFile(url, file(2 * first), { onProgress })).rejects.toThrow(
      "上传进度无效",
    );
    await vi.advanceTimersByTimeAsync(3_000);
    await failed;
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("makes no data requests for an empty file", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(ack(0, "/tmp/empty"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(uploadRelayFile(url, file(0))).resolves.toMatchObject({ path: "/tmp/empty" });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      url + "/finish",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
