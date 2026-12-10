import { webcrypto } from "node:crypto";
import { LAN_DOWNLOAD_RECORD_BYTES, lanDownloadNonce } from "@dev-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { openLanDownload, receiveLanDownload } from "./lan-download";

afterEach(() => vi.unstubAllGlobals());

it("avoids contacting a private address outside the WebRTC offer", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const connection = {
    remoteDescription: { sdp: "a=candidate:1 1 UDP 1 192.168.1.2 5000 typ host\r\n" },
  } as RTCPeerConnection;

  await expect(
    openLanDownload(
      { url: "http://192.168.1.3:5001/files/abcdefghijklmnopqrstuvwx", key: "A".repeat(43) + "=" },
      connection,
      1024,
      Object.assign(new EventTarget(), { state: "granted" }) as PermissionStatus,
      100,
      new AbortController().signal,
    ),
  ).resolves.toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([false, true])(
  "verifies stream records split across HTTP chunks (tampered %s)",
  async (tampered) => {
    vi.stubGlobal("crypto", webcrypto);
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const first = new Uint8Array(LAN_DOWNLOAD_RECORD_BYTES).fill(39);
    const last = new Uint8Array(19).fill(17);
    const encrypted = await Promise.all(
      [first, last].map(
        async (chunk, index) =>
          new Uint8Array(
            await crypto.subtle.encrypt(
              { name: "AES-GCM", iv: lanDownloadNonce(index) },
              key,
              chunk,
            ),
          ),
      ),
    );
    if (tampered) encrypted[1][0] ^= 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encrypted[0].subarray(0, 31));
        controller.enqueue(encrypted[0].subarray(31));
        controller.enqueue(encrypted[1]);
        controller.close();
      },
    });
    const write = vi.fn(async (_chunk: Uint8Array) => {});
    const task = receiveLanDownload({ body, key }, first.length + last.length, write);
    if (tampered) {
      await expect(task).rejects.toThrow();
      expect(write).toHaveBeenCalledExactlyOnceWith(first);
    } else {
      await expect(task).resolves.toBeUndefined();
      expect(write.mock.calls).toEqual([[first], [last]]);
    }
  },
);
