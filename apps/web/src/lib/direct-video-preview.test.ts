// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import type { DirectFileRoute } from "./direct-file-transfer";
import { openDirectVideoPreview } from "./direct-video-preview";

// Exercise the real page and service worker handlers, using an in-memory data
// channel instead of starting a browser or a peer connection.
async function openAudio(read: () => Promise<unknown>) {
  const origin = "https://relay.example";
  const handlers = new Map<string, (event: unknown) => void>();
  const worker = {
    postMessage(data: unknown, ports: unknown[]) {
      handlers.get("message")!({ data, ports });
    },
  };
  const page = Object.assign(new EventTarget(), { controller: worker });
  vi.stubGlobal("navigator", { serviceWorker: page });
  const client = {
    postMessage(data: unknown, ports: MessagePort[]) {
      page.dispatchEvent(Object.assign(new Event("message"), { data, ports, source: worker }));
    },
  };
  runInNewContext(
    readFileSync(new URL("../../public/direct-download-sw.js", import.meta.url), "utf8"),
    {
      self: {
        location: { origin },
        addEventListener: handlers.set.bind(handlers),
        clients: { get: async () => client },
      },
      URL,
      Response,
      MessageChannel,
      ReadableStream,
      setTimeout,
      clearTimeout,
    },
  );

  const lifetime = new AbortController();
  const close = vi.fn();
  const open = vi.fn(async (_sessionId, { range }, signal) => ({
    size: range.end - range.start + 1,
    channel: { read, send: vi.fn() },
    signal,
    close,
  }));
  const relayUrl = vi.fn(async () => "/api/remote-files/pinned");
  const url = await openDirectVideoPreview(
    {
      routes: {
        fileDirect: { ready: true, matches: () => true, open } as unknown as DirectFileRoute,
      },
      direct: {
        sessionId: "s",
        bindingId: "b",
        path: "/tmp/song.m4a",
        version: { size: 10, mtimeMs: 1 },
      },
      mimeType: "audio/mp4",
      relayUrl,
    },
    lifetime.signal,
  );
  expect(url).toMatch(/^\/api\/direct-video\//);
  const request = (method: string, range?: string) =>
    new Promise<Response>((resolve) => {
      handlers.get("fetch")!({
        request: new Request(origin + url, { method, headers: range ? { Range: range } : {} }),
        clientId: "page",
        respondWith: resolve,
      });
    });
  return { lifetime, open, close, relayUrl, request };
}

afterEach(() => vi.unstubAllGlobals());

it("serves audio metadata, invalid ranges and seeks from the direct route without a Relay URL", async () => {
  const frames = [Uint8Array.of(6, 7, 8, 9), { type: "finish" }];
  const { request, lifetime, open, relayUrl } = await openAudio(async () => frames.shift());
  const head = await request("HEAD");
  expect(head.status).toBe(200);
  expect(head.headers.get("Content-Type")).toBe("audio/mp4");
  expect(head.headers.get("Content-Length")).toBe("10");
  expect(head.headers.get("Accept-Ranges")).toBe("bytes");
  expect(head.body).toBeNull();
  const invalid = await request("GET", "bytes=20-");
  expect(invalid.status).toBe(416);
  expect(invalid.headers.get("Content-Range")).toBe("bytes */10");
  expect(open).not.toHaveBeenCalled();
  const response = await request("GET", "bytes=6-");
  expect(response.status).toBe(206);
  expect(response.headers.get("Content-Range")).toBe("bytes 6-9/10");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(6, 7, 8, 9));
  expect(open.mock.calls[0]?.[1].range).toEqual({ start: 6, end: 9, size: 10 });
  expect(relayUrl).not.toHaveBeenCalled();
  lifetime.abort();
});

it("continues a broken direct audio range once, from the next byte with no duplicate prefix", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(Uint8Array.of(3, 4))
    .mockRejectedValue(new Error("lost peer"));
  const { request, lifetime, relayUrl } = await openAudio(read);
  const fetch = vi.fn(
    async () =>
      new Response(Uint8Array.of(5, 6), {
        status: 206,
        headers: { "Content-Range": "bytes 5-6/10" },
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const response = await request("GET", "bytes=3-6");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(3, 4, 5, 6));
  expect(relayUrl).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "/api/remote-files/pinned",
    expect.objectContaining({ headers: { Range: "bytes=5-6" } }),
  );
  lifetime.abort();
});

it("aborts an active audio seek on close without starting a relay read", async () => {
  let rejectRead!: (error: Error) => void;
  const { request, lifetime, open, close, relayUrl } = await openAudio(
    () =>
      new Promise((_, reject) => {
        rejectRead = reject;
      }),
  );
  const response = await request("GET", "bytes=0-");
  const signal = open.mock.calls[0]![2] as AbortSignal;
  const bytes = response.arrayBuffer();
  lifetime.abort();
  expect(signal.aborted).toBe(true);
  rejectRead(new Error("closed"));
  await expect(bytes).rejects.toBeDefined();
  expect(close).toHaveBeenCalledWith(false);
  expect(relayUrl).not.toHaveBeenCalled();
});
