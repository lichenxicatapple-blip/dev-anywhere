// The page supplies WebRTC bytes. The browser owns the download and asks for each chunk.
const directDownloads = new Map();
const directDownloadPrefix = "/api/direct-downloads/";
const directVideoPrefix = "/api/direct-video/";

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  const port = event.ports[0];
  if (data?.type === "direct-video-support" && port && data.stream instanceof ReadableStream) {
    port.postMessage("ready");
    port.close();
    return;
  }
  if (
    data?.type !== "direct-download" ||
    !port ||
    !/^[0-9a-f-]{36}$/u.test(data.id) ||
    typeof data.name !== "string" ||
    !Number.isSafeInteger(data.size) ||
    data.size < 0
  ) {
    return;
  }
  const timer = setTimeout(() => {
    directDownloads.delete(data.id);
    port.postMessage("cancel");
    port.close();
  }, 15_000);
  directDownloads.set(data.id, { ...data, port, timer });
  port.onmessage = ({ data: message }) => {
    if (message?.type !== "abort") return;
    clearTimeout(timer);
    directDownloads.delete(data.id);
    port.close();
  };
  port.postMessage("ready");
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith(directVideoPrefix)) {
    event.respondWith(readVideoRange(event, url.pathname.slice(directVideoPrefix.length)));
    return;
  }
  if (!url.pathname.startsWith(directDownloadPrefix)) return;
  const id = url.pathname.slice(directDownloadPrefix.length);
  const download = directDownloads.get(id);
  if (!download || event.request.method !== "GET") {
    event.respondWith(new Response(null, { status: 404 }));
    return;
  }
  directDownloads.delete(id);
  clearTimeout(download.timer);
  const { port, size, name } = download;
  let received = 0;
  let finishPull;
  const body = new ReadableStream({
    start(controller) {
      port.onmessage = ({ data }) => {
        try {
          if (data.type === "chunk" && data.chunk instanceof Uint8Array) {
            received += data.chunk.byteLength;
            if (received > size) throw new Error("文件超过预期大小");
            controller.enqueue(data.chunk);
          } else if (data.type === "end" && received === size) {
            controller.close();
            port.postMessage("saved");
            port.close();
          } else {
            throw new Error("文件下载中断");
          }
        } catch (error) {
          controller.error(error);
          port.postMessage("cancel");
          port.close();
        } finally {
          finishPull?.();
          finishPull = undefined;
        }
      };
    },
    pull() {
      return new Promise((resolve) => {
        finishPull = resolve;
        port.postMessage("pull");
      });
    },
    cancel() {
      port.postMessage("cancel");
      port.close();
      finishPull?.();
    },
  });
  const nameParameter = encodeURIComponent(name).replace(
    /['()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  event.respondWith(
    new Response(body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${nameParameter}`,
        "Content-Length": String(size),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    }),
  );
});

async function readVideoRange(event, id) {
  const { method, headers } = event.request;
  if ((method !== "GET" && method !== "HEAD") || !/^[0-9a-f-]{36}$/u.test(id)) {
    return new Response(null, { status: 404 });
  }
  const client = await self.clients.get(event.clientId);
  if (!client) return new Response(null, { status: 404 });
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve) => {
    const finish = (response) => {
      clearTimeout(timer);
      port1.close();
      resolve(response);
    };
    const timer = setTimeout(() => finish(new Response(null, { status: 504 })), 2_000);
    port1.onmessage = ({ data }) => {
      finish(new Response(data.body ?? null, { status: data.status, headers: data.headers }));
    };
    client.postMessage(
      { type: "direct-video-range", id, method, range: headers.get("Range") ?? undefined },
      [port2],
    );
  });
}
