import type { FileTransferOptions } from "./direct-file-transfer";

export async function uploadRelayFile(
  url: string,
  file: File,
  headers: Record<string, string>,
  options?: FileTransferOptions,
): Promise<{ ok: boolean; body: unknown }> {
  const { onProgress, signal } = options ?? {};
  signal?.throwIfAborted();
  if (!onProgress || typeof XMLHttpRequest === "undefined") {
    const response = await fetch(url, {
      method: "PUT",
      headers,
      body: file,
      ...(signal ? { signal } : {}),
    });
    return { ok: response.ok, body: await response.json().catch(() => ({})) };
  }

  // Use the browser's upload progress events. The Relay response still confirms the final write.
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.upload.addEventListener("progress", ({ loaded }) => {
      if (!signal?.aborted) onProgress(loaded, file.size);
    });
    request.open("PUT", url);
    request.responseType = "json";
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    const abort = () => request.abort();
    const cleanup = () => signal?.removeEventListener("abort", abort);
    request.onload = () =>
      resolve({ ok: request.status >= 200 && request.status < 300, body: request.response });
    request.onerror = () => reject(new Error("上传连接中断"));
    request.onabort = () => reject(signal?.reason ?? new DOMException("上传已取消", "AbortError"));
    request.onloadend = cleanup;
    signal?.addEventListener("abort", abort, { once: true });
    try {
      request.send(file);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
