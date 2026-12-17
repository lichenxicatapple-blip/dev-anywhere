import { ControlErrorCode } from "@dev-anywhere/shared";
import type { RelayClient } from "@/services/relay-client";

export async function requestRemoteFileUrlWithFallback(
  relay: Pick<RelayClient, "requestRemoteFileUrl">,
  sessionId: string,
  path: string,
  disposition: "inline" | "download",
  fallbackPath?: string,
  signal?: AbortSignal,
) {
  const request = (value: string) =>
    signal
      ? relay.requestRemoteFileUrl(sessionId, value, disposition, undefined, signal)
      : relay.requestRemoteFileUrl(sessionId, value, disposition);
  const response = await request(path);
  if (
    fallbackPath &&
    !response.success &&
    (response.errorCode === ControlErrorCode.INVALID_PATH ||
      response.errorCode === ControlErrorCode.PATH_NOT_FOUND ||
      response.errorCode === ControlErrorCode.PATH_NOT_DIRECTORY)
  ) {
    const fallback = await request(fallbackPath);
    if (fallback.success && (fallback.url || fallback.direct))
      return { path: fallbackPath, response: fallback };
  }
  return { path, response };
}
