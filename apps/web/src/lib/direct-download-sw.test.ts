// @vitest-environment node

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

// Read the real worker script, but keep its HTTP consumer under test control.
// A browser download manager can otherwise drain the whole queue immediately.
async function openDownload(size: number) {
  const handlers = new Map<string, (event: unknown) => void>();
  const origin = "https://relay.example";
  const script = readFileSync(
    new URL("../../public/direct-download-sw.js", import.meta.url),
    "utf8",
  );
  runInNewContext(script, {
    self: { location: { origin }, addEventListener: handlers.set.bind(handlers) },
    URL,
    Uint8Array,
    ReadableStream,
    Response,
    setTimeout,
    clearTimeout,
  });
  const id = crypto.randomUUID();
  const port = {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: (_event: { data: unknown }) => {},
  };
  handlers.get("message")!({
    data: { type: "direct-download-v2", id, name: "a.bin", size },
    ports: [port],
  });
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith("ready");
  const respondWith = vi.fn<(response: Response) => void>();
  handlers.get("fetch")!({
    request: new Request(origin + "/api/direct-downloads/" + id),
    respondWith,
  });
  const response = respondWith.mock.calls[0]![0];
  const reader = response.body!.getReader();
  await Promise.resolve();
  return { reader, send: (data: unknown) => port.onmessage({ data }), post: port.postMessage };
}

it("shares a fixed credit window between queued and in-flight messages and refills in batches", async () => {
  const { reader, send, post } = await openDownload(100);
  expect(post).toHaveBeenLastCalledWith({ type: "credit", count: 16 });
  for (let i = 0; i < 16; i++) send({ type: "chunk", chunk: Uint8Array.of(i) });
  for (let i = 0; i < 7; i++) expect((await reader.read()).value).toEqual(Uint8Array.of(i));
  expect(post).toHaveBeenCalledTimes(2);
  await reader.read();
  expect(post).toHaveBeenCalledTimes(3);
  expect(post).toHaveBeenLastCalledWith({ type: "credit", count: 8 });
  await reader.cancel();
  expect(post).toHaveBeenLastCalledWith("cancel");
});

it("rejects writes beyond the credit window while the browser is paused", async () => {
  const { reader, send, post } = await openDownload(100);
  for (let i = 0; i < 17; i++) send({ type: "chunk", chunk: Uint8Array.of(i) });
  await expect(reader.read()).rejects.toThrow("下载流超出接收窗口");
  expect(post).toHaveBeenLastCalledWith("cancel");
});

it("can finish an empty file without asking the producer for bytes", async () => {
  const { reader, post } = await openDownload(0);
  expect((await reader.read()).done).toBe(true);
  expect(post.mock.calls).toEqual([["ready"], ["saved"]]);
});
