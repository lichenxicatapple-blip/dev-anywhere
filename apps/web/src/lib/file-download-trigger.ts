import type { RelayClient } from "@/services/relay-client";
import { shouldUseRelayForSmallFile, useAppStore } from "@/stores/app-store";
import { cloudflareDownloadUrl } from "./cloudflare-file-transfer";
import { toast } from "@/components/toast";
import { describeControlError } from "./control-error-message";
import { requestRemoteFileUrlWithFallback } from "./remote-file-url";
import { downloadFileDirect } from "./direct-file-transfer";
import { downloadFromUrl, openDirectDownloadDestination } from "./direct-download-destination";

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
  const fileName = path.split(/[\\/]/).pop() || "download";
  const worker = navigator.serviceWorker?.controller;
  const allowCloudflare = useAppStore.getState().cloudflareFileTransferEnabled;
  const canTryDirect = worker && opts.relay.fileDirect.ready;
  if (
    !shouldUseRelayForSmallFile(resp.size) &&
    (canTryDirect || (allowCloudflare && opts.relay.fileTunnel.readyOrigin))
  ) {
    const controller = new AbortController();
    const action = { label: "取消", onClick: () => controller.abort() };
    const toastId = toast.loading(`正在连接 ${fileName}`, { id: opts.toastId, action });
    let started = false;
    try {
      if (
        canTryDirect &&
        (await downloadFileDirect(
          opts.relay.fileDirect,
          resp.url,
          async (size) => {
            const destination = await openDirectDownloadDestination(
              worker,
              fileName,
              size,
              controller.signal,
            );
            started = true;
            return destination;
          },
          {
            signal: controller.signal,
            onTransport: () => toast.loading(`正在直连下载 ${fileName}`, { id: toastId, action }),
          },
        ))
      ) {
        toast.dismiss(toastId);
        return { ok: true, path };
      }
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        toast.dismiss(toastId);
        return { ok: false, cancelled: true };
      }
      if (started) {
        toast.dismiss(toastId);
        return {
          ok: false,
          error: describeFileDownloadFailure(
            path,
            error instanceof Error ? error.message : "下载中断",
          ),
        };
      }
    }
    const origin =
      useAppStore.getState().cloudflareFileTransferEnabled && opts.relay.fileTunnel.readyOrigin;
    if (origin) {
      toast.loading(`正在连接 Cloudflare 下载 ${fileName}`, { id: toastId, action });
      const url = await cloudflareDownloadUrl(resp.url, controller.signal, origin).catch(
        () => undefined,
      );
      if (controller.signal.aborted) {
        toast.dismiss(toastId);
        return { ok: false, cancelled: true };
      }
      if (url) {
        downloadFromUrl(url, fileName);
        toast.dismiss(toastId);
        return { ok: true, path };
      }
    }
    toast.info(`正在通过 Relay 下载 ${fileName}`, { id: toastId });
  }
  downloadFromUrl(resp.url, fileName);
  console.debug("[file-download] ok", {
    sessionId: opts.sessionId,
    path,
    fileName,
    durationMs: Date.now() - startedAt,
  });
  return { ok: true, path };
}

function describeFileDownloadFailure(path: string, reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed || trimmed === "下载失败") return `下载失败：${path}`;
  return `下载失败：${path}（${trimmed}）`;
}
