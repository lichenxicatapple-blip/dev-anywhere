import { onFileNetworkChange } from "./file-network";
import {
  CloudflareFileUrlSchema,
  FILE_TUNNEL_HEALTH_PATH,
  FILE_TUNNEL_HEALTH_HEADER,
} from "@dev-anywhere/shared";
import type { FileTransferOptions } from "./direct-file-transfer";

const FETCH_OPTIONS = {
  cache: "no-store",
  credentials: "omit",
  referrerPolicy: "no-referrer",
  redirect: "error",
} as const;
// Each HTTP request fits through the tunnel's ingress while the file can span any number of requests.
const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const UPLOAD_CHUNK_TIMEOUT_MS = 120_000;
const UPLOAD_FINISH_TIMEOUT_MS = 30_000;
const PREVIEW_READ_IDLE_TIMEOUT_MS = 8_000;

function withDeadline(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** One browser binding owns its DNS/HTTPS check. No file grant is needed to warm the route. */
export class CloudflareFileRoute {
  private origin: string | null = null;
  private lifetime?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private probeFailed = false;
  readyOrigin: string | null = null;

  get unavailableReason() {
    if (!this.origin) return "cloudflare-no-endpoint";
    return this.probeFailed ? "cloudflare-probe-failed" : "cloudflare-probe-pending";
  }

  setEndpoint(origin: string | null): void {
    if (this.origin === origin) return;
    this.watch(origin);
  }

  private watch(origin: string | null): void {
    this.lifetime?.abort();
    clearTimeout(this.timer);
    this.origin = origin;
    this.readyOrigin = null;
    this.probeFailed = false;
    if (!origin) return;
    const lifetime = new AbortController();
    this.lifetime = lifetime;
    onFileNetworkChange(() => this.watch(origin), lifetime.signal);
    if (navigator.onLine === false) return;
    let retryMs = 1_000;
    const probe = async () => {
      const response = await fetch(origin + FILE_TUNNEL_HEALTH_PATH, {
        ...FETCH_OPTIONS,
        method: "HEAD",
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)]),
      }).catch(() => undefined);
      if (lifetime.signal.aborted) return;
      const ready =
        response?.status === 204 && response.headers.get(FILE_TUNNEL_HEALTH_HEADER) === "1";
      this.probeFailed = !ready;
      this.readyOrigin = ready ? origin : null;
      this.timer = setTimeout(() => void probe(), ready ? 60_000 : retryMs);
      retryMs = ready ? 1_000 : Math.min(15_000, retryMs * 2);
    };
    void probe();
  }
}

async function tunnelUrl(
  url: string,
  direction: "upload" | "download",
  signal?: AbortSignal,
  expectedOrigin?: string,
  disposition: "attachment" | "inline" = "attachment",
): Promise<string | undefined> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transport: "cloudflare" }),
      signal: withDeadline(60_000, signal),
      cache: "no-store",
    });
    if (!response.ok) return;
    const parsed = CloudflareFileUrlSchema.safeParse((await response.json()).url);
    if (!parsed.success || (expectedOrigin && new URL(parsed.data).origin !== expectedOrigin))
      return;
    const probe = await fetch(parsed.data, {
      ...FETCH_OPTIONS,
      method: "HEAD",
      signal: withDeadline(8_000, signal),
    });
    if (
      probe.ok &&
      (direction === "download"
        ? probe.headers.get("Content-Disposition")?.startsWith(`${disposition};`)
        : probe.headers.get("X-File-Upload") === "ready")
    )
      return parsed.data;
  } catch {
    signal?.throwIfAborted();
  }
  signal?.throwIfAborted();
}

export function cloudflareDownloadUrl(url: string, signal: AbortSignal, expectedOrigin?: string) {
  return tunnelUrl(url, "download", signal, expectedOrigin);
}

export function cloudflarePreviewUrl(url: string, signal: AbortSignal, expectedOrigin: string) {
  return tunnelUrl(url, "download", signal, expectedOrigin, "inline");
}

export async function fetchCloudflareFile(url: string, signal: AbortSignal, headers?: HeadersInit) {
  const idle = new AbortController();
  const readSignal = AbortSignal.any([signal, idle.signal]);
  const duringRead = async <Result>(read: () => Promise<Result>) => {
    const timer = setTimeout(
      () => idle.abort(new Error("预览文件读取超时")),
      PREVIEW_READ_IDLE_TIMEOUT_MS,
    );
    try {
      return await read();
    } finally {
      clearTimeout(timer);
    }
  };
  const response = await duringRead(() =>
    fetch(url, { ...FETCH_OPTIONS, signal: readSignal, headers }),
  );
  if (!response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const chunk = await duringRead(() => reader.read());
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: response.status, headers: response.headers });
}

class UploadRejected extends Error {}

export async function uploadFileViaCloudflare(
  url: string,
  file: File,
  options?: FileTransferOptions,
  expectedOrigin?: string,
) {
  const signal = options?.signal;
  const tunnel = await tunnelUrl(url, "upload", signal, expectedOrigin);
  if (!tunnel) return;
  let committing = false;
  try {
    options?.onTransport?.("cloudflare");
    for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK_BYTES) {
      const end = Math.min(file.size, offset + UPLOAD_CHUNK_BYTES);
      const response = await fetch(tunnel + "?offset=" + offset, {
        ...FETCH_OPTIONS,
        method: "POST",
        body: file.slice(offset, end),
        signal: withDeadline(UPLOAD_CHUNK_TIMEOUT_MS, signal),
      });
      if (!response.ok) {
        if (response.status === 422) {
          const detail = await response.json().catch(() => ({}));
          throw new UploadRejected(
            typeof detail.error === "string" ? detail.error : "开发机无法接收文件",
          );
        }
        return;
      }
      if ((await response.json()).bytes !== end) return;
      options?.onProgress?.(end, file.size);
    }
    signal?.throwIfAborted();
    committing = true;
    // Repeating finish returns the same receipt. Never replay the file after a possibly successful commit.
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      const result = await fetch(tunnel + "?finish", {
        ...FETCH_OPTIONS,
        method: "POST",
        signal: withDeadline(UPLOAD_FINISH_TIMEOUT_MS, signal),
      })
        .then(async (response) => (response.ok ? response.json() : undefined))
        .catch(() => undefined);
      if (typeof result?.path === "string" && result.path) {
        return result.path as string;
      }
    }
    throw new Error("无法确认开发机是否已保存文件");
  } catch (error) {
    signal?.throwIfAborted();
    if (committing || error instanceof UploadRejected) throw error;
    return;
  } finally {
    if (!committing) {
      // A broken public tunnel cannot reliably carry its own cancellation. Wait for the
      // developer machine to release the partial before retrying the file through Relay.
      await fetch(url, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: tunnel }),
        keepalive: true,
        signal: AbortSignal.timeout(8_000),
      }).catch(() => undefined);
    }
  }
}
