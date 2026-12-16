import { DIRECT_FILE_CHUNK_BYTES } from "@dev-anywhere/shared";

/** Continue a version-pinned direct read in the same writer. Reject a 200
 * response to a partial request so an ignored Range cannot duplicate bytes. */
export async function readRelayRange(
  relayUrl: () => Promise<string>,
  range: { start: number; end: number; size: number },
  write: (chunk: Uint8Array) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const { start, end, size } = range;
  if (start > end) return;
  signal?.throwIfAborted();
  const url = await relayUrl();
  const response = await fetch(url, {
    signal,
    headers: { Range: `bytes=${start}-${end}` },
    cache: "no-store",
  });
  const hasRange =
    response.status === 206 &&
    response.headers.get("Content-Range") === `bytes ${start}-${end}/${size}`;
  const hasWholeFile =
    response.status === 200 &&
    start === 0 &&
    end === size - 1 &&
    response.headers.get("Content-Length") === String(size);
  if ((!hasRange && !hasWholeFile) || !response.body) {
    await response.body?.cancel();
    throw new Error("请求的文件片段不可用");
  }
  const reader = response.body.getReader();
  let remaining = end - start + 1;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        if (remaining) throw new Error("文件片段不完整");
        return;
      }
      if (chunk.value.byteLength > remaining) throw new Error("文件片段超出范围");
      remaining -= chunk.value.byteLength;
      for (let i = 0; i < chunk.value.byteLength; i += DIRECT_FILE_CHUNK_BYTES) {
        await write(chunk.value.subarray(i, i + DIRECT_FILE_CHUNK_BYTES));
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
