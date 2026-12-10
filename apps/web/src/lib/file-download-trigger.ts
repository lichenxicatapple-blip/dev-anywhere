import type { RelayClient } from "@/services/relay-client";
import { cloudflareDownloadUrl } from "./cloudflare-file-transfer";
import { toast } from "@/components/toast";
import { describeControlError } from "./control-error-message";
import { requestRemoteFileUrlWithFallback } from "./remote-file-url";
import { downloadFileDirect } from "./direct-file-transfer";
import { downloadFromUrl, openDirectDownloadDestination } from "./direct-download-destination";
import { transferFile } from "./file-transfer-routes";

type DownloadOpts = {
  relay: RelayClient;
  sessionId: string;
  path: string;
  fallbackPath?: string;
  toastId?: string | number;
};

type DownloadResult =
  | { ok: true; path: string }
  | { ok: false; error: string }
  | { ok: false; cancelled: true };

export function getDownloadFileName(path: string): string {
  return path.split(/[\\/]/).pop() || "download";
}

export async function triggerFileDownload(opts: DownloadOpts): Promise<DownloadResult> {
  const startedAt = Date.now();
  const { path, response: resp } = await requestRemoteFileUrlWithFallback(
    opts.relay,
    opts.sessionId,
    opts.path,
    "download",
    opts.fallbackPath,
  );
  if (!resp.success || !resp.url) {
    const reason = describeControlError({
      errorCode: resp.errorCode,
      rawError: resp.error,
      fallback: "下载失败",
    });
    const errorMessage = describeFileDownloadFailure(path, reason);
    console.debug("[file-download] failed", {
      sessionId: opts.sessionId,
      path,
      durationMs: Date.now() - startedAt,
      errorCode: resp.errorCode,
      errorMessage,
      rawError: resp.error,
    });
    return { ok: false, error: errorMessage };
  }
  const fileName = getDownloadFileName(path);
  const worker = navigator.serviceWorker?.controller;
  const controller = new AbortController();
  let toastId: string | number | undefined;
  const startToast = () => {
    const action = { label: "取消", onClick: () => controller.abort() };
    toastId ??= toast.loading(`正在下载 ${fileName}`, { id: opts.toastId, action });
  };
  const relayUrl = resp.url;
  let started = false;
  try {
    return await transferFile<DownloadResult>(opts.relay, resp.size, {
      signal: controller.signal,
      direct: worker
        ? async (route) => {
            startToast();
            try {
              const received = await downloadFileDirect(
                route,
                relayUrl,
                async (size, signal) => {
                  const destination = await openDirectDownloadDestination(
                    worker,
                    fileName,
                    size,
                    signal,
                  );
                  started = true;
                  return destination;
                },
                { signal: controller.signal, allowLanDownload: true },
              );
              if (received) return { ok: true, path };
            } catch (error) {
              // The browser already owns this download. A retry would start a second file.
              if (started || (error instanceof Error && error.name === "AbortError")) throw error;
            }
          }
        : undefined,
      cloudflare: async (origin) => {
        startToast();
        const url = await cloudflareDownloadUrl(relayUrl, controller.signal, origin);
        if (!url) return;
        controller.signal.throwIfAborted();
        downloadFromUrl(url, fileName);
        return { ok: true, path };
      },
      relay: () => {
        downloadFromUrl(relayUrl, fileName);
        console.debug("[file-download] ok", {
          sessionId: opts.sessionId,
          path,
          fileName,
          durationMs: Date.now() - startedAt,
        });
        return { ok: true, path };
      },
    });
  } catch (error) {
    if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      return { ok: false, cancelled: true };
    }
    return {
      ok: false,
      error: describeFileDownloadFailure(path, error instanceof Error ? error.message : "下载中断"),
    };
  } finally {
    if (toastId !== undefined) toast.dismiss(toastId);
  }
}

function describeFileDownloadFailure(path: string, reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed || trimmed === "下载失败") return `下载失败：${path}`;
  return `下载失败：${path}（${trimmed}）`;
}
