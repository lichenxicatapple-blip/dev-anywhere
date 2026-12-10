import { createCipheriv, randomBytes, webcrypto } from "node:crypto";
import { lanDownloadNonce } from "@dev-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { DirectFileRoute, downloadFileDirect } from "./direct-file-transfer";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function startDownload(
  options: {
    blockWriter?: boolean;
    signal?: AbortSignal;
    permission?: PermissionState;
    holdHeaders?: boolean;
  } = {},
) {
  vi.useFakeTimers();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("location", new URL("https://relay.example"));
  const permission = Object.assign(new EventTarget(), { state: options.permission ?? "granted" });
  vi.stubGlobal("navigator", { permissions: { query: async () => permission } });
  const setPermission = (state: PermissionState) => {
    permission.state = state;
    permission.dispatchEvent(new Event("change"));
  };
  const key = randomBytes(32);
  const plaintext = randomBytes(32);
  const cipher = createCipheriv("aes-256-gcm", key, lanDownloadNonce(0));
  const record = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const source = {
    url: "http://192.168.1.2:5001/files/abcdefghijklmnopqrstuvwx",
    key: key.toString("base64"),
  };
  const data = Object.assign(new EventTarget(), {
    readyState: "open",
    close: vi.fn(),
    send: vi.fn((value: string) => {
      const frame = JSON.parse(value);
      if (frame.type === "ready" && frame.lanOrigin) {
        deliver({ type: "lan-download", source });
      } else if (frame.type === "ready" || frame.type === "lan-fallback") {
        data.dispatchEvent(new MessageEvent("message", { data: plaintext }));
        deliver({ type: "finish" });
      }
    }),
  });
  function deliver(frame: object) {
    data.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
  const route = new DirectFileRoute();
  // ICE and the Relay grant have already connected. Exercise the normal per-file route and timer.
  Object.assign(route, {
    peer: {
      id: "peer",
      active: 0,
      control: { readyState: "open" },
      pc: {
        connectionState: "connected",
        remoteDescription: { sdp: "a=candidate:1 1 UDP 1 192.168.1.2 5000 typ host\r\n" },
        createDataChannel() {
          queueMicrotask(() =>
            deliver({ type: "ready", size: plaintext.length, lanDownload: true }),
          );
          return data;
        },
      },
    },
  });
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let releaseHeaders!: () => void;
  let dismissPrompt!: () => void;
  const fetchLan = vi.fn(
    (_: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const requestSignal = init.signal!;
        const aborted = () => reject(requestSignal.reason);
        requestSignal.addEventListener("abort", aborted, { once: true });
        releaseHeaders = () => {
          requestSignal.removeEventListener("abort", aborted);
          resolve(
            new Response(
              new ReadableStream({
                start(controller) {
                  body = controller;
                  requestSignal.addEventListener("abort", () =>
                    controller.error(requestSignal.reason),
                  );
                },
              }),
              { headers: { "Content-Length": String(record.length) } },
            ),
          );
        };
        dismissPrompt = () => reject(new TypeError("Failed to fetch"));
        if (!options.holdHeaders) releaseHeaders();
      }),
  );
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    init.method === "POST" ? Response.json({ channelId: "download" }) : fetchLan(url, init),
  );
  let destinationSignal: AbortSignal | undefined;
  const write = vi.fn(() => {
    if (options.blockWriter) {
      return new Promise<void>((_, reject) =>
        destinationSignal?.addEventListener("abort", () => reject(destinationSignal?.reason), {
          once: true,
        }),
      );
    }
  });
  const open = vi.fn(async (_size: number, connectionSignal?: AbortSignal) => {
    destinationSignal = connectionSignal;
    return new WritableStream<Uint8Array>({ write }).getWriter();
  });
  const result = downloadFileDirect(route, "/download", open, {
    allowLanDownload: true,
    signal: options.signal,
  }).catch((error: unknown) => error);
  await vi.waitFor(() => expect(options.holdHeaders ? fetchLan : open).toHaveBeenCalledOnce());
  return {
    data,
    result,
    get body() {
      return body;
    },
    fetchLan,
    write,
    record,
    plaintext,
    open,
    setPermission,
    releaseHeaders,
    dismissPrompt,
  };
}

it("keeps the file channel open while a LAN HTTP record is arriving for over a minute", async () => {
  const download = await startDownload();
  for (const [index, byte] of download.record.subarray(0, 3).entries()) {
    await vi.advanceTimersByTimeAsync(55_000);
    download.body.enqueue(Uint8Array.of(byte));
    await vi.advanceTimersByTimeAsync(0);
    expect(download.data.send).toHaveBeenCalledWith(
      JSON.stringify({ type: "lan-progress", received: index + 1, written: 0 }),
    );
  }
  expect(download.data.close).not.toHaveBeenCalled();
  download.body.enqueue(download.record.subarray(3));
  download.body.close();
  expect(await download.result).toBe(true);
  expect(download.write).toHaveBeenCalledExactlyOnceWith(
    new Uint8Array(download.plaintext),
    expect.anything(),
  );
  expect(download.data.send).toHaveBeenCalledWith(JSON.stringify({ type: "saved" }));
  expect(download.fetchLan.mock.calls[0]![1].signal?.aborted).toBe(false);
});

it.each(["network", "writer"])("aborts a genuinely idle LAN %s after 60 seconds", async (stage) => {
  const download = await startDownload({ blockWriter: stage === "writer" });
  if (stage === "writer") {
    download.body.enqueue(download.record);
    await vi.waitFor(() => expect(download.write).toHaveBeenCalledOnce());
  }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(download.data.close).toHaveBeenCalledOnce();
  expect(download.fetchLan.mock.calls[0]![1].signal?.aborted).toBe(true);
  expect(await download.result).toBeInstanceOf(Error);
  expect(download.data.send).not.toHaveBeenCalledWith(JSON.stringify({ type: "saved" }));
});

it("propagates user cancellation to a pending destination write immediately", async () => {
  const user = new AbortController();
  const download = await startDownload({ blockWriter: true, signal: user.signal });
  download.body.enqueue(download.record);
  await vi.waitFor(() => expect(download.write).toHaveBeenCalledOnce());
  user.abort();
  expect(await download.result).toBe(user.signal.reason);
  expect(download.fetchLan.mock.calls[0]![1].signal?.reason).toBe(user.signal.reason);
});

it("lets Chrome ask on the first download, even when consent takes longer than the transfer idle timeout", async () => {
  const download = await startDownload({ permission: "prompt", holdHeaders: true });
  expect(download.data.send).toHaveBeenCalledWith(
    JSON.stringify({
      type: "ready",
      size: download.plaintext.byteLength,
      lanOrigin: "https://relay.example",
      lanPermissionPending: true,
    }),
  );
  await vi.advanceTimersByTimeAsync(120_000);
  expect(download.fetchLan.mock.calls[0]![1].signal?.aborted).toBe(false);
  expect(download.data.close).not.toHaveBeenCalled();
  download.setPermission("granted");
  download.releaseHeaders();
  await vi.waitFor(() => expect(download.open).toHaveBeenCalledOnce());
  download.body.enqueue(download.record);
  download.body.close();
  expect(await download.result).toBe(true);
  expect(download.data.send).toHaveBeenCalledWith(JSON.stringify({ type: "lan-use" }));
  expect(download.write).toHaveBeenCalledExactlyOnceWith(
    new Uint8Array(download.plaintext),
    expect.anything(),
  );
});

it.each(["denied", "dismissed", "timed out after grant"] as const)(
  "finishes the same download over WebRTC when the first LAN request is %s",
  async (reason) => {
    const download = await startDownload({ permission: "prompt", holdHeaders: true });
    await vi.advanceTimersByTimeAsync(65_000);
    if (reason === "dismissed") download.dismissPrompt();
    else if (reason === "denied") download.setPermission("denied");
    else {
      download.setPermission("granted");
      await vi.advanceTimersByTimeAsync(1_800);
    }
    expect(await download.result).toBe(true);
    expect(download.data.send).toHaveBeenCalledWith(JSON.stringify({ type: "lan-fallback" }));
    expect(download.open).toHaveBeenCalledOnce();
    expect(download.write).toHaveBeenCalledExactlyOnceWith(
      new Uint8Array(download.plaintext),
      expect.anything(),
    );
  },
);

it("cancels the entire download while waiting for permission", async () => {
  const user = new AbortController();
  const download = await startDownload({
    signal: user.signal,
    permission: "prompt",
    holdHeaders: true,
  });
  user.abort();
  expect(await download.result).toBe(user.signal.reason);
  expect(download.open).not.toHaveBeenCalled();
  expect(download.data.send).not.toHaveBeenCalledWith(JSON.stringify({ type: "lan-fallback" }));
});

it("uses WebRTC without an HTTP request if permission has already been denied", async () => {
  const download = await startDownload({ permission: "denied" });
  expect(await download.result).toBe(true);
  expect(download.fetchLan).not.toHaveBeenCalled();
});
