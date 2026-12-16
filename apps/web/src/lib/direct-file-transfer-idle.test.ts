import { afterEach, expect, it, vi } from "vitest";
import { DirectFileRoute, downloadFileDirect } from "./direct-file-transfer";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function startDownload(options: { blockWriter?: boolean; signal?: AbortSignal } = {}) {
  vi.useFakeTimers();
  const data = Object.assign(new EventTarget(), {
    readyState: "open",
    close: vi.fn(),
    send: vi.fn(),
  });
  const deliver = (frame: object) => {
    data.dispatchEvent(
      new MessageEvent("message", {
        data: frame instanceof Uint8Array ? frame.buffer : JSON.stringify(frame),
      }),
    );
  };
  const route = new DirectFileRoute();
  // Exercise the per-file timer on a peer that has already completed ICE.
  const grant = vi.fn(async () => ({ type: "opened", channelId: "download" }));
  Object.assign(route, {
    bindingId: "binding",
    peer: {
      request: grant,
      transfers: new AbortController(),
      id: "peer",
      active: 0,
      control: { readyState: "open" },
      pc: {
        connectionState: "connected",
        createDataChannel() {
          queueMicrotask(() => deliver({ type: "ready", size: 2 }));
          return data;
        },
      },
    },
  });
  const write = vi.fn();
  const open = vi.fn(async (_size: number, signal: AbortSignal) => {
    if (options.blockWriter) {
      write.mockImplementation(
        () =>
          new Promise<void>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      );
    }
    return new WritableStream<Uint8Array>({ write }).getWriter();
  });
  const result = downloadFileDirect(
    route,
    { sessionId: "s1", bindingId: "binding", path: "/download", version: { size: 2, mtimeMs: 1 } },
    open,
    { signal: options.signal },
  ).catch((error: unknown) => error);
  await vi.waitFor(() =>
    expect(data.send).toHaveBeenCalledWith(JSON.stringify({ type: "ready", size: 2 })),
  );
  return { data, result, deliver, grant, write, signal: open.mock.calls[0]![1] };
}

it("keeps a progressing WebRTC download alive and confirms the completed write", async () => {
  const download = await startDownload();
  for (const byte of [1, 2]) {
    await vi.advanceTimersByTimeAsync(55_000);
    download.deliver(Uint8Array.of(byte));
    await vi.advanceTimersByTimeAsync(0);
    expect(download.data.close).not.toHaveBeenCalled();
    expect(download.write).toHaveBeenLastCalledWith(Uint8Array.of(byte), expect.anything());
  }
  download.deliver({ type: "finish" });
  expect(await download.result).toBe(true);
  expect(download.grant).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "open",
      sessionId: "s1",
      transfer: expect.objectContaining({ path: "/download" }),
    }),
    expect.any(AbortSignal),
  );
  expect(download.data.send).toHaveBeenCalledWith(JSON.stringify({ type: "saved" }));
  expect(download.signal.aborted).toBe(false);
  expect(download.data.close).toHaveBeenCalledOnce();
});

it.each(["network", "writer"])("aborts an idle WebRTC %s after 60 seconds", async (stage) => {
  const download = await startDownload({ blockWriter: stage === "writer" });
  if (stage === "writer") {
    download.deliver(Uint8Array.of(1));
    await vi.waitFor(() => expect(download.write).toHaveBeenCalledOnce());
  }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(download.data.close).toHaveBeenCalledOnce();
  expect(download.signal.aborted).toBe(true);
  expect(await download.result).toBeInstanceOf(Error);
  expect(download.data.send).not.toHaveBeenCalledWith(JSON.stringify({ type: "saved" }));
});

it("propagates user cancellation to a pending destination write immediately", async () => {
  const user = new AbortController();
  const download = await startDownload({ blockWriter: true, signal: user.signal });
  download.deliver(Uint8Array.of(1));
  await vi.waitFor(() => expect(download.write).toHaveBeenCalledOnce());
  user.abort();
  expect(await download.result).toBe(user.signal.reason);
  expect(download.signal.reason).toBe(user.signal.reason);
});
