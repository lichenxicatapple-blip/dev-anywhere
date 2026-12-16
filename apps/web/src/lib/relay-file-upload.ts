import { MAX_RELAY_UPLOAD_CHUNK_BYTES, type ControlErrorCodeType } from "@dev-anywhere/shared";
import type { FileTransferOptions } from "./direct-file-transfer";

const FIRST_CHUNK = 256 * 1024;
const TARGET_CHUNK_MS = 2_000;
const SLOW_CHUNK_PROBE_MS = 5_000;
const ACK_TIMEOUT_MS = 15_000;
const MAX_REQUEST_MS = 120_000;
const MAX_RECOVERIES = 3;

type Receipt = {
  success: boolean;
  offset: number;
  path?: string;
  error?: string;
  errorCode?: ControlErrorCodeType;
};

async function fetchReceipt(url: string, init: RequestInit, signal: AbortSignal) {
  const response = await fetch(url, { ...init, cache: "no-store", signal });
  const body = (await response.json().catch(() => undefined)) as Receipt | undefined;
  signal.throwIfAborted();
  return { response, body };
}

async function request(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  observe?: (offset: number) => boolean,
) {
  const deadline = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const expire = () => deadline.abort(new Error("等待开发机确认上传进度超时"));
  let idle = setTimeout(expire, ACK_TIMEOUT_MS);
  const maximum = setTimeout(expire, MAX_REQUEST_MS);
  // Normal requests finish before the first probe. On a slow link only a larger
  // Proxy offset can extend the idle deadline, never a browser send event.
  let probing = false;
  const poll = async () => {
    if (!observe || probing || lifetime.aborted) return;
    probing = true;
    try {
      const { response, body } = await fetchReceipt(url, { method: "GET" }, lifetime);
      if (response.ok && body?.success && observe(body.offset)) {
        clearTimeout(idle);
        idle = setTimeout(expire, ACK_TIMEOUT_MS);
      }
    } catch {
      // A failed status read grants no time. The PUT can still complete normally.
    } finally {
      probing = false;
    }
  };
  const interval = observe ? setInterval(() => void poll(), SLOW_CHUNK_PROBE_MS) : undefined;
  try {
    return await fetchReceipt(url, init, lifetime);
  } finally {
    clearInterval(interval);
    clearTimeout(maximum);
    clearTimeout(idle);
    if (probing) deadline.abort();
  }
}

function waitToRetry(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function discardUpload(url: string): Promise<void> {
  // Cancellation needs an independent signal. An unreachable Proxy also reclaims idle parts.
  await fetch(url, { method: "DELETE", signal: AbortSignal.timeout(5_000) }).catch(() => {});
}

export async function uploadRelayFile(
  url: string,
  file: File,
  options?: FileTransferOptions,
  resume = false,
): Promise<
  | { success: true; path: string }
  | { success: false; error: string; errorCode?: ControlErrorCodeType }
> {
  const { signal, onProgress } = options ?? {};
  let offset = 0;
  let confirmed = 0;
  let limit = resume ? file.size : 0;
  const report = (bytes: number) => {
    if (!Number.isSafeInteger(bytes) || bytes <= confirmed || bytes > limit) return false;
    confirmed = bytes;
    if (bytes < file.size) onProgress?.(bytes, file.size);
    return true;
  };
  let chunkSize = FIRST_CHUNK;
  let checking = resume;
  let takeover = resume;
  let failures = 0;
  for (;;) {
    signal?.throwIfAborted();
    const finishing = !checking && offset === file.size;
    const end = Math.min(file.size, offset + chunkSize);
    const started = performance.now();
    try {
      if (!checking) limit = end;
      const { response, body } = checking
        ? await request(
            url,
            { method: "GET", headers: takeover ? { "Upload-Takeover": "direct" } : undefined },
            signal,
          )
        : finishing
          ? await request(url.replace(/^[^?]+/u, "$&/finish"), { method: "POST" }, signal)
          : await request(
              url,
              {
                method: "PUT",
                headers: {
                  "Content-Type": file.type || "application/octet-stream",
                  "Upload-Offset": String(offset),
                },
                body: file.slice(offset, end),
              },
              signal,
              report,
            );
      if (!response.ok) {
        const error = body?.error ?? "上传失败";
        if (response.status >= 500 || [408, 409, 429].includes(response.status))
          throw new Error(error);
        return { success: false, error, errorCode: body?.errorCode };
      }
      if (
        !body?.success ||
        !Number.isSafeInteger(body.offset) ||
        body.offset < confirmed ||
        body.offset > limit ||
        (!checking && body.offset !== end)
      )
        throw new Error("开发机返回的上传进度无效");
      if (body.path) {
        if ((!finishing && !checking) || body.offset !== file.size || typeof body.path !== "string")
          throw new Error("开发机返回的上传回执无效");
        onProgress?.(file.size, file.size);
        return { success: true, path: body.path };
      }
      if (finishing) throw new Error("未收到文件保存回执");
      if (!checking) {
        const elapsed = Math.max(1, performance.now() - started);
        const target = Math.floor(((body.offset - offset) * TARGET_CHUNK_MS) / elapsed);
        chunkSize = Math.max(
          FIRST_CHUNK,
          Math.min(MAX_RELAY_UPLOAD_CHUNK_BYTES, target, chunkSize * 4),
        );
        failures = 0;
      }
      takeover = false;
      checking = false;
      report(body.offset);
      offset = body.offset;
    } catch (error) {
      signal?.throwIfAborted();
      if (++failures > MAX_RECOVERIES) throw error;
      // Never replay an ambiguous PUT. After finish, a status reply can only
      // confirm the saved path or leave us at EOF for another idempotent finish.
      checking = true;
      chunkSize = FIRST_CHUNK;
      await waitToRetry(150 * 2 ** (failures - 1), signal);
    }
  }
}
