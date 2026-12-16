import { createClientUuid } from "./client-operation-id";
export function downloadFromUrl(url: string, fileName: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener noreferrer";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function openDirectDownloadDestination(
  worker: ServiceWorker,
  fileName: string,
  size: number,
  signal: AbortSignal,
  onCancel?: () => void,
): Promise<WritableStreamDefaultWriter<Uint8Array>> {
  signal.throwIfAborted();
  const id = createClientUuid();
  const { port1, port2 } = new MessageChannel();
  let ready = false;
  let saved = false;
  let credits = 0;
  const frame = document.createElement("iframe");
  let notify: (() => void) | undefined;
  let failure: unknown;
  const stop = (reason: unknown) => {
    failure ??= reason;
    port1.postMessage({ type: "abort" });
    port1.close();
    frame.remove();
    signal.removeEventListener("abort", abort);
    notify?.();
  };
  const abort = () => stop(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  port1.onmessage = ({ data }) => {
    if (data === "cancel") {
      stop(new DOMException("下载已取消", "AbortError"));
      onCancel?.();
      return;
    }
    if (data === "ready") ready = true;
    else if (data === "saved") saved = true;
    else if (
      data?.type === "credit" &&
      Number.isSafeInteger(data.count) &&
      data.count > 0 &&
      data.count <= 16 - credits
    )
      credits += data.count;
    else return stop(new Error("浏览器下载流状态无效"));
    notify?.();
  };
  const wait = async (available: () => boolean) => {
    while (!available() && !failure) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
      notify = undefined;
    }
    if (failure) throw failure;
  };
  const startup = setTimeout(() => stop(new Error("浏览器无法打开直连下载")), 3_000);
  try {
    worker.postMessage({ type: "direct-download-v2", id, name: fileName, size }, [port2]);
    await wait(() => ready);
  } catch (error) {
    if (!failure) stop(error);
    throw error;
  } finally {
    clearTimeout(startup);
  }
  // A navigation is intercepted by the worker. An anchor with the download
  // attribute can send the request directly to the browser's download stack.
  frame.hidden = true;
  frame.src = `/api/direct-downloads/${id}`;
  document.body.appendChild(frame);
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      if (!credits || failure) await wait(() => credits > 0);
      credits--;
      const copy = Uint8Array.from(chunk);
      port1.postMessage({ type: "chunk", chunk: copy }, [copy.buffer]);
    },
    async close() {
      // An empty file has no initial credit handshake. Its worker completes
      // from fetch instead of losing an early end sent before navigation.
      if (size) port1.postMessage({ type: "end" });
      await wait(() => saved);
      port1.close();
      // A small response can fit entirely in the worker queue. Removing the
      // iframe here can cancel navigation before the download manager sees it.
      setTimeout(() => frame.remove(), 5_000);
      signal.removeEventListener("abort", abort);
    },
    abort: stop,
  }).getWriter();
}
