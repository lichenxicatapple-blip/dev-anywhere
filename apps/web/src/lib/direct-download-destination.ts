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
): Promise<WritableStreamDefaultWriter<Uint8Array>> {
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  const { port1, port2 } = new MessageChannel();
  const messages: string[] = [];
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
      return;
    }
    messages.push(String(data));
    notify?.();
  };
  const wait = async (type: string) => {
    for (;;) {
      if (failure) throw failure;
      const index = messages.indexOf(type);
      if (index !== -1) {
        messages.splice(index, 1);
        return;
      }
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  };
  const startup = setTimeout(() => stop(new Error("浏览器无法打开直连下载")), 3_000);
  try {
    worker.postMessage({ type: "direct-download", id, name: fileName, size }, [port2]);
    await wait("ready");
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
      await wait("pull");
      const copy = Uint8Array.from(chunk);
      port1.postMessage({ type: "chunk", chunk: copy }, [copy.buffer]);
    },
    async close() {
      port1.postMessage({ type: "end" });
      await wait("saved");
      port1.close();
      frame.remove();
      signal.removeEventListener("abort", abort);
    },
    abort: stop,
  }).getWriter();
}
