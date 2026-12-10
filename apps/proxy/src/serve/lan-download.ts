import { createCipheriv, randomBytes } from "node:crypto";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";
import {
  type DirectFileChannel,
  expectFileControl,
  LAN_DOWNLOAD_RECORD_BYTES,
  lanDownloadCiphertextLength,
  lanDownloadNonce,
} from "@dev-anywhere/shared";

interface LanDownloadOptions {
  file: string;
  size: number;
  localAddress: string;
  remoteAddress: string;
  origin: string;
  signal: AbortSignal;
  onActivity: () => void;
}

export function isLanDownloadOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.origin === origin && url.protocol === "https:";
  } catch {
    return false;
  }
}

async function* encryptedRecords(options: LanDownloadOptions, key: Buffer) {
  const input = await open(options.file, "r");
  const buffer = Buffer.allocUnsafe(LAN_DOWNLOAD_RECORD_BYTES);
  try {
    for (let offset = 0; offset < options.size; ) {
      options.signal.throwIfAborted();
      const length = Math.min(options.size - offset, buffer.length);
      for (let filled = 0; filled < length; ) {
        const { bytesRead } = await input.read(buffer, filled, length - filled, offset + filled);
        if (bytesRead === 0) throw new Error("文件大小在传输过程中发生变化");
        filled += bytesRead;
      }
      const nonce = lanDownloadNonce(offset / LAN_DOWNLOAD_RECORD_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      const data = Buffer.concat([
        cipher.update(buffer.subarray(0, length)),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      offset += length;
      options.onActivity();
      yield data;
    }
  } finally {
    await input.close();
  }
}

export async function openLanDownload(options: LanDownloadOptions) {
  const path = "/files/" + randomBytes(18).toString("base64url");
  const key = randomBytes(32);
  let used = false;
  const server = createServer((request, response) => {
    if (
      used ||
      request.method !== "GET" ||
      request.url !== path ||
      request.headers.origin !== options.origin ||
      request.socket.remoteAddress !== options.remoteAddress
    ) {
      response.writeHead(404).end();
      return;
    }
    used = true;
    options.onActivity();
    response.writeHead(200, {
      "Access-Control-Allow-Origin": options.origin,
      "Cache-Control": "no-store",
      "Content-Length": lanDownloadCiphertextLength(options.size),
      "Content-Type": "application/octet-stream",
    });
    void pipeline(encryptedRecords(options, key), response, { signal: options.signal }).catch(() =>
      response.destroy(),
    );
  });
  const close = () => {
    options.signal.removeEventListener("abort", close);
    if (server.listening) server.close();
    server.closeAllConnections();
  };
  try {
    options.signal.throwIfAborted();
    options.signal.addEventListener("abort", close, { once: true });
    const listening = once(server, "listening", { signal: options.signal });
    server.listen({ host: options.localAddress, port: 0, signal: options.signal });
    await listening;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("局域网下载监听失败");
    return {
      source: {
        url: `http://${options.localAddress}:${address.port}${path}`,
        key: key.toString("base64"),
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

export async function waitForLanDownloadSaved(
  channel: DirectFileChannel,
  size: number,
  onActivity: () => void,
): Promise<void> {
  const wireSize = lanDownloadCiphertextLength(size);
  let received = 0;
  let written = 0;
  for (;;) {
    const frame = await channel.read();
    if (frame instanceof Uint8Array || frame.type !== "lan-progress") {
      expectFileControl(frame, "saved");
      return;
    }
    if (
      frame.received < received ||
      frame.received > wireSize ||
      frame.written < written ||
      frame.written > size ||
      frame.written > frame.received
    ) {
      throw new Error("接收端确认的文件大小不一致");
    }
    if (frame.received > received || frame.written > written) onActivity();
    received = frame.received;
    written = frame.written;
  }
}
