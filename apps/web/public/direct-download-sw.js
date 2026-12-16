// Batch credit covers both the MessagePort and the ReadableStream queue.
// A paused browser can hold at most 16 x 64 KiB before the page stops sending.
const downloadWindow = 16;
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
    data?.type !== "direct-download-v2" ||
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
  let outstanding = 0;
  const body = new ReadableStream(
    {
      start(controller) {
        if (size === 0) {
          controller.close();
          port.postMessage("saved");
          port.close();
          return;
        }
        port.onmessage = ({ data }) => {
          try {
            if (data.type === "chunk" && data.chunk instanceof Uint8Array) {
              if (!outstanding || !data.chunk.byteLength || data.chunk.byteLength > 65536) {
                throw new Error("下载流超出接收窗口");
              }
              outstanding--;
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
          }
        };
      },
      pull(controller) {
        const count = controller.desiredSize - outstanding;
        if (received < size && count >= downloadWindow / 2) {
          outstanding += count;
          port.postMessage({ type: "credit", count });
        }
      },
      cancel() {
        port.postMessage("cancel");
        port.close();
      },
    },
    { highWaterMark: downloadWindow },
  );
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
