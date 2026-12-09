import { shouldUseRelayForSmallFile, useAppStore } from "@/stores/app-store";
import type { CloudflareFileRoute } from "./cloudflare-file-transfer";
import type { DirectFileRoute } from "./direct-file-transfer";

export type FileTransferRoutes = {
  fileDirect?: DirectFileRoute;
  fileTunnel?: CloudflareFileRoute;
};

type TransferAttempts<Result> = {
  direct?: (route: DirectFileRoute) => Promise<Result | undefined>;
  cloudflare?: (origin: string) => Promise<Result | undefined>;
  relay: () => Result | Promise<Result>;
  signal?: AbortSignal;
};

export async function transferFile<Result>(
  routes: FileTransferRoutes,
  size: number | undefined,
  attempts: TransferAttempts<Result>,
): Promise<Result> {
  attempts.signal?.throwIfAborted();
  if (shouldUseRelayForSmallFile(size)) return attempts.relay();

  if (attempts.direct && routes.fileDirect?.ready) {
    const result = await attempts.direct(routes.fileDirect);
    if (result !== undefined) return result;
    attempts.signal?.throwIfAborted();
  }
  const origin =
    useAppStore.getState().cloudflareFileTransferEnabled && routes.fileTunnel?.readyOrigin;
  if (attempts.cloudflare && origin) {
    const result = await attempts.cloudflare(origin);
    if (result !== undefined) return result;
    attempts.signal?.throwIfAborted();
  }
  return attempts.relay();
}

export type RemotePreviewFile = {
  routes: FileTransferRoutes;
  size?: number;
  mimeType?: string;
};
