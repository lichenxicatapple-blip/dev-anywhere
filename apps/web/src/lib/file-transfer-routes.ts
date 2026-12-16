import type { DirectDownload, DirectFileRoute } from "./direct-file-transfer";

type FileTransferRoutes = {
  fileDirect?: DirectFileRoute;
};

type TransferAttempts<Result> = {
  // Once a download is handed to the browser never start a second download.
  direct?: (route: DirectFileRoute, onCommit: () => void) => Promise<Result | undefined>;
  relay: () => Result | Promise<Result>;
  signal?: AbortSignal;
};

// Browser download cancellation may arrive as a DOMException from a different realm.
export function isTransferAbort(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
  );
}

export async function transferFile<Result>(
  routes: FileTransferRoutes,
  attempts: TransferAttempts<Result>,
): Promise<Result> {
  const { signal, direct } = attempts;
  signal?.throwIfAborted();
  if (direct && routes.fileDirect?.ready) {
    let committed = false;
    try {
      const result = await direct(routes.fileDirect, () => {
        committed = true;
      });
      if (result !== undefined) return result;
      if (committed) throw new Error("未收到文件传输确认");
    } catch (error) {
      signal?.throwIfAborted();
      if (committed || isTransferAbort(error)) throw error;
    }
    signal?.throwIfAborted();
  }
  return attempts.relay();
}

export type RemotePreviewFile = {
  routes: FileTransferRoutes;
  direct: DirectDownload;
  relayUrl(): Promise<string>;
  mimeType?: string;
};
