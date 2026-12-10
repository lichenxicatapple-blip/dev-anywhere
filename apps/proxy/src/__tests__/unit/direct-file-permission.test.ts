import { fileURLToPath } from "node:url";
import { DirectFileChannel, expectFileControl } from "@dev-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { DirectFileTransfers } from "#src/serve/direct-file-transfer.js";
import * as lan from "#src/serve/lan-download.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function offerDownload(permissionPending = true) {
  vi.useFakeTimers();
  const listener = {
    source: { url: "http://192.168.1.2/files/test", key: "A".repeat(43) + "=" },
    close: vi.fn(),
  };
  const open = vi.spyOn(lan, "openLanDownload").mockResolvedValue(listener);
  const session = { getSession: vi.fn().mockReturnValue({ cwd: process.cwd() }) };
  const transfers = new DirectFileTransfers(session, { sendRaw: vi.fn() });
  const data = {
    isOpen: () => true,
    close: vi.fn(),
    onClosed: vi.fn<(callback: () => void) => void>(),
    onError: vi.fn(),
    onMessage: vi.fn<(callback: (message: string) => void) => void>(),
    sendMessage: (frame: string) => browser.receive(frame),
    sendMessageBinary: (frame: Uint8Array) => browser.receive(frame),
  };
  const browser = new DirectFileChannel((value) => data.onMessage.mock.calls[0]![0](String(value)));
  const peer = {
    active: new Set(),
    connection: {
      getSelectedCandidatePair: () => ({
        local: { type: "host", address: "192.168.1.2" },
        remote: { type: "host", address: "192.168.1.3" },
      }),
    },
  };
  type Open = Parameters<DirectFileTransfers["openTransfer"]>;
  transfers["openTransfer"](data as unknown as Open[0], peer as unknown as Open[1], {
    type: "remote_file_direct_request",
    requestId: "request",
    peerId: "peer",
    clientId: "client",
    sessionId: "session",
    transfer: { direction: "download", path: fileURLToPath(import.meta.url) },
  });
  const { size } = expectFileControl(await browser.read(), "ready");
  browser.send({
    type: "ready",
    size,
    lanOrigin: "https://relay.example",
    ...(permissionPending && { lanPermissionPending: true }),
  });
  expect(expectFileControl(await browser.read(), "lan-download").source).toEqual(listener.source);
  return { data, browser, options: open.mock.calls[0]![0], listener };
}

it.each(["http", "lan-use", "lan-fallback"] as const)(
  "waits for permission and restores the idle timeout on %s",
  async (decision) => {
    const { data, browser, options } = await offerDownload();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(data.close).not.toHaveBeenCalled();
    if (decision === "http") options.onActivity();
    else {
      browser.send({ type: decision });
      if (decision === "lan-fallback") {
        expect(await browser.read()).toBeInstanceOf(Uint8Array);
        expectFileControl(await browser.read(), "finish");
      }
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(data.close).toHaveBeenCalledOnce();
    expect(options.signal.aborted).toBe(true);
  },
);

it("closes a pending permission offer immediately on disconnect", async () => {
  const { data, listener, options } = await offerDownload();
  await vi.advanceTimersByTimeAsync(90_000);
  expect(options.signal.aborted).toBe(false);
  data.onClosed.mock.calls[0]![0]();
  await vi.advanceTimersByTimeAsync(0);
  expect(options.signal.aborted).toBe(true);
  expect(listener.close).toHaveBeenCalledOnce();
});

it("keeps the idle timeout while an already authorized browser opens HTTP", async () => {
  const { data } = await offerDownload(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(data.close).toHaveBeenCalledOnce();
});
