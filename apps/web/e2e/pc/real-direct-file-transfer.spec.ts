import { createHash, randomBytes } from "node:crypto";
import { readdir, unlink, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Response } from "@playwright/test";
import { expect, test } from "../fixtures/local-runtime";
import { spawnSessionViaRelay, type SessionViaRelay } from "../fixtures/relay-control";

// On macOS the standalone headless shell can still use the system proxy with this flag.
test.use({ channel: "chromium", launchOptions: { args: ["--no-proxy-server"] } });

function requestFileUrl(
  session: SessionViaRelay,
  type: "remote_file_upload_url_request" | "remote_file_url_request",
  options: Record<string, unknown>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = `file-e2e-${type}`;
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error("File URL was not issued"));
    }, 5_000);
    const unsubscribe = session.onJson((message) => {
      if (message.requestId !== requestId) return;
      clearTimeout(timeout);
      unsubscribe();
      const url = message.uploadUrl ?? message.url;
      if (!message.success || typeof url !== "string") {
        reject(new Error(`File URL request failed: ${JSON.stringify(message.error)}`));
        return;
      }
      resolve(url);
    });
    session.send({ ...options, sessionId: session.sessionId, requestId, type });
  });
}

test("sends and receives a file above the old ingress limit over a native peer", async ({
  localRuntime,
  page,
}) => {
  test.setTimeout(90_000);
  const session = await spawnSessionViaRelay(localRuntime, {
    kind: "terminal",
    mode: "pty",
    cols: 80,
    rows: 24,
  });
  const bytes = 24 * 1024 * 1024;
  let path: string | undefined;
  try {
    await page.route("**/file-peer-e2e", (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>File transfer regression</title>" }),
    );
    const relayHttp = localRuntime.relayUrl.replace(/^ws/u, "http");
    const restMethods: string[] = [];
    await page.route(/\/api\/remote-(uploads|files)\//u, async (route) => {
      restMethods.push(route.request().method());
      const request = new URL(route.request().url());
      const response = await route.fetch({ url: new URL(request.pathname, relayHttp).href });
      await route.fulfill({ response });
    });
    await page.goto("/file-peer-e2e");
    const uploadUrl = await requestFileUrl(session, "remote_file_upload_url_request", {
      kind: "file",
      fileName: "large.bin",
      mimeType: "application/octet-stream",
      size: bytes,
    });
    path = await page.evaluate(
      async ([moduleUrl, uploadUrl, bytes]) => {
        const { uploadFileDirect } = await import(moduleUrl);
        const data = new Uint8Array(bytes).fill(137);
        return uploadFileDirect(uploadUrl, new File([data], "large.bin"), {});
      },
      ["/src/lib/direct-file-transfer.ts", uploadUrl, bytes] as const,
    );
    expect(path).toBeTruthy();
    const expected = createHash("sha256").update(Buffer.alloc(bytes, 137)).digest("hex");
    const written = await readFile(path!);
    expect(createHash("sha256").update(written).digest("hex")).toBe(expected);

    const downloadUrl = await requestFileUrl(session, "remote_file_url_request", {
      path,
      disposition: "download",
    });
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/direct-download-sw.js");
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    const startDownload = (cancelAfter: number | null) =>
      page.evaluate(
        async ([moduleUrl, destinationUrl, downloadUrl, bytes, cancelAfter]) => {
          const { downloadFileDirect } = await import(moduleUrl);
          const { openDirectDownloadDestination } = await import(destinationUrl);
          const controller = new AbortController();
          const worker = navigator.serviceWorker.controller;
          if (!worker) throw new Error("No service worker controller");
          try {
            const completed = await downloadFileDirect(
              downloadUrl,
              async (size: number) => {
                if (size !== bytes) throw new Error("Incorrect file size");
                return openDirectDownloadDestination(worker, "large.bin", size, controller.signal);
              },
              {
                signal: controller.signal,
                onProgress: (written: number) => {
                  if (cancelAfter !== null && written >= cancelAfter) controller.abort();
                },
              },
            );
            if (!completed) throw new Error("Direct download could not connect");
            return "completed";
          } catch (error) {
            if (error instanceof Error && error.name === "AbortError") return error.name;
            throw error;
          }
        },
        [
          "/src/lib/direct-file-transfer.ts",
          "/src/lib/direct-download-destination.ts",
          downloadUrl,
          bytes,
          cancelAfter,
        ] as const,
      );
    const [download, result] = await Promise.all([
      page.waitForEvent("download"),
      startDownload(null),
    ]);
    expect(result).toBe("completed");
    const downloaded = await readFile(await download.path());
    expect(createHash("sha256").update(downloaded).digest("hex")).toBe(expected);
    await download.delete();

    const [cancelledDownload, cancelledResult] = await Promise.all([
      page.waitForEvent("download"),
      startDownload(1024 * 1024),
    ]);
    expect(cancelledResult).toBe("AbortError");
    expect(await cancelledDownload.failure()).toBeTruthy();

    const uploadDir = join(tmpdir(), "dev-anywhere");
    const ownCancelledFiles = async () =>
      (await readdir(uploadDir)).filter((file) => /\.p2pc(?:\.part)?$/u.test(file));
    const previousFiles = await ownCancelledFiles();
    const cancelledUrl = await requestFileUrl(session, "remote_file_upload_url_request", {
      kind: "file",
      fileName: "cancel.p2pc",
      mimeType: "application/octet-stream",
      size: bytes,
    });
    const abortName = await page.evaluate(
      async ([moduleUrl, uploadUrl, bytes]) => {
        const { uploadFileDirect } = await import(moduleUrl);
        const controller = new AbortController();
        try {
          await uploadFileDirect(uploadUrl, new File([new Uint8Array(bytes)], "cancel.p2pc"), {
            signal: controller.signal,
            onProgress: (sent: number) => {
              if (sent >= 1024 * 1024) controller.abort();
            },
          });
          return "not aborted";
        } catch (error) {
          return error instanceof Error ? error.name : "unknown";
        }
      },
      ["/src/lib/direct-file-transfer.ts", cancelledUrl, bytes] as const,
    );
    expect(abortName).toBe("AbortError");
    await expect.poll(ownCancelledFiles).toEqual(previousFiles);
    expect(restMethods).toEqual(["POST", "POST", "POST", "POST"]);

    await page.route("**/api/remote-uploads/*", async (route) => {
      await (route.request().method() === "POST"
        ? route.fulfill({ status: 503, body: "{}" })
        : route.fallback());
    });
    const fallbackSize = 128 * 1024;
    const fallbackUrl = await requestFileUrl(session, "remote_file_upload_url_request", {
      kind: "file",
      fileName: "fallback.bin",
      mimeType: "application/octet-stream",
      size: fallbackSize,
    });
    const fallback = await page.evaluate(
      async ([clientModule, sessionId, uploadUrl, size]) => {
        const { RelayClient } = await import(clientModule);
        let receive: (raw: string) => void;
        const client = new RelayClient(
          {
            onMessage(listener: (raw: string) => void) {
              receive = listener;
            },
            onStatusChange: () => () => undefined,
            markProtocolReady: () => undefined,
            failPermanently: () => {
              throw new Error("Invalid Relay response");
            },
            sendAdmission(raw: string) {
              receive(
                JSON.stringify({
                  type: "client_register_response",
                  protocolVersion: JSON.parse(raw).protocolVersion,
                  status: "new",
                }),
              );
            },
            send(raw: string) {
              receive(
                JSON.stringify({
                  type: "remote_file_upload_url_response",
                  requestId: JSON.parse(raw).requestId,
                  sessionId,
                  success: true,
                  uploadUrl,
                }),
              );
            },
          },
          crypto.randomUUID(),
        );
        client.register();
        const modes: string[] = [];
        const result = await client.uploadFile(
          sessionId,
          new File([new Uint8Array(size).fill(76)], "fallback.bin"),
          { onTransport: (mode: string) => modes.push(mode) },
        );
        return { ...result, modes };
      },
      ["/src/services/relay-client.ts", session.sessionId, fallbackUrl, fallbackSize] as const,
    );
    try {
      expect(fallback.success).toBe(true);
      expect(fallback.modes).toEqual(["relay"]);
      const content = await readFile(fallback.path);
      expect(content.equals(Buffer.alloc(fallbackSize, 76))).toBe(true);
      expect(restMethods).toEqual(["POST", "POST", "POST", "POST", "PUT"]);
    } finally {
      if (fallback.path) await unlink(fallback.path);
    }
  } finally {
    if (path) await unlink(path);
    await session.terminate();
  }
});

test("uploads and downloads the same file through a public Cloudflare file tunnel", async ({
  localRuntime,
  page,
}) => {
  test.skip(
    process.env.TEST_PUBLIC_FILE_TUNNEL !== "1",
    "Requires cloudflared and a public Quick Tunnel",
  );
  test.setTimeout(360_000);
  const session = await spawnSessionViaRelay(localRuntime, {
    kind: "terminal",
    mode: "pty",
    cols: 80,
    rows: 24,
  });
  const negotiatedOrigins: string[] = [];
  const transfers = new Map<string, Response>();
  page.on("response", (response) => {
    const url = new URL(response.url());
    const method = response.request().method();
    if (
      response.ok() &&
      url.pathname.startsWith("/files/") &&
      (method === "GET" || (method === "POST" && url.searchParams.has("offset")))
    ) {
      transfers.set(method, response);
    }
  });
  const source = Buffer.alloc(2 * 1024 * 1024, 137);
  let path: string | undefined;
  try {
    await page.route(/\/api\/remote-(files|uploads)\//, async (route) => {
      expect(route.request().method()).toBe("POST");
      const url = new URL(new URL(route.request().url()).pathname, localRuntime.relayHttpUrl);
      const response = await route.fetch({ url: url.href, timeout: 65_000 });
      expect(response.ok()).toBe(true);
      negotiatedOrigins.push(new URL((await response.json()).url).origin);
      await route.fulfill({ response });
    });
    // Use the real Relay origin for the browser WebSocket, as a deployed client does.
    await page.goto(localRuntime.relayHttpUrl + "/health");
    const webModule = (path: string) => new URL(path, test.info().project.use.baseURL).href;
    const browserClient = await page.evaluateHandle(
      async ([clientModule, wsModule, storeModule, relayUrl, proxyId]) => {
        const { RelayClient } = await import(clientModule);
        const { WebSocketManager } = await import(wsModule);
        const { useAppStore } = await import(storeModule);
        useAppStore.getState().setCloudflareFileTransferEnabled(true);
        const ws = new WebSocketManager();
        const client = new RelayClient(ws, crypto.randomUUID());
        ws.onStatusChange(
          (_connected: boolean, info?: { transportOpen: boolean; protocolReady: boolean }) => {
            if (info?.transportOpen && !info.protocolReady) client.register();
          },
        );
        const registered = new Promise<void>((resolve) => {
          client.onMessage((msg: { type: string }) => {
            if (msg.type === "client_register_response") resolve();
          });
        });
        ws.connect(relayUrl + "/client");
        await registered;
        const selected = await client.selectProxy(proxyId);
        if (!selected.success) throw new Error("Could not bind the file transfer browser");
        return client;
      },
      [
        webModule("/src/services/relay-client.ts"),
        webModule("/src/services/websocket.ts"),
        webModule("/src/stores/app-store.ts"),
        localRuntime.relayUrl,
        session.proxyId,
      ] as const,
    );
    await expect
      .poll(() => browserClient.evaluate((c) => c.fileTunnel.readyOrigin), {
        timeout: 180_000,
        intervals: [1_000],
        message: "Browser must verify the public route before the first file",
      })
      .toBeTruthy();
    const readyOrigin: string = await browserClient.evaluate((c) => c.fileTunnel.readyOrigin);
    expect(negotiatedOrigins).toEqual([]);

    const upload = await requestFileUrl(session, "remote_file_upload_url_request", {
      kind: "file",
      fileName: "file.bin",
      mimeType: "application/octet-stream",
      size: source.length,
    });
    path = await page.evaluate(
      async ([moduleUrl, uploadUrl, size, origin]) => {
        const { uploadFileViaCloudflare } = await import(moduleUrl);
        return uploadFileViaCloudflare(
          uploadUrl,
          new File([new Uint8Array(size).fill(137)], "file.bin"),
          undefined,
          origin,
        );
      },
      [
        webModule("/src/lib/cloudflare-file-transfer.ts"),
        upload,
        source.length,
        readyOrigin,
      ] as const,
    );
    expect(path).toBeTruthy();
    expect((await readFile(path!)).equals(source)).toBe(true);
    const download = await requestFileUrl(session, "remote_file_url_request", {
      path,
      disposition: "download",
    });
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      page.evaluate(
        async ([moduleUrl, destinationModule, downloadUrl, origin]) => {
          const { cloudflareDownloadUrl } = await import(moduleUrl);
          const { downloadFromUrl } = await import(destinationModule);
          const url = await cloudflareDownloadUrl(
            downloadUrl,
            new AbortController().signal,
            origin,
          );
          if (!url) throw new Error("Cloudflare download is unreachable");
          downloadFromUrl(url, "file.bin");
        },
        [
          webModule("/src/lib/cloudflare-file-transfer.ts"),
          webModule("/src/lib/direct-download-destination.ts"),
          download,
          readyOrigin,
        ] as const,
      ),
    ]);
    expect((await readFile(await file.path())).equals(source)).toBe(true);
    expect(negotiatedOrigins).toEqual([readyOrigin, readyOrigin]);
    for (const method of ["POST", "GET"]) {
      const transfer = transfers.get(method);
      expect(transfer, `Missing public file ${method}`).toBeDefined();
      expect(new URL(transfer!.url()).origin).toBe(readyOrigin);
      const peer = await transfer!.serverAddr();
      expect(peer?.port, "The browser must reach the public HTTPS endpoint").toBe(443);
      expect(peer!.ipAddress, "The file transfer must bypass the local proxy").not.toMatch(
        /^(?:127\.|\[?::1\]?$|\[?::ffff:127\.)/i,
      );
    }
    await file.delete();

    // Let the first chunk reach the real origin, then lose the public connection.
    // The remaining control connection must clean the partial before the Relay PUT.
    await page.unroute(/\/api\/remote-(files|uploads)\//);
    const ext = randomBytes(3).toString("hex");
    const fileName = "fallback." + ext;
    const partials = async () =>
      (await readdir(join(tmpdir(), "dev-anywhere"))).filter((name) =>
        name.endsWith("." + ext + ".part"),
      );
    let beforeReset: string[] | undefined;
    let beforeRetry: string[] | undefined;
    const chunkBytes = 8 * 1024 * 1024;
    await page.route(
      (url) => url.origin === readyOrigin && url.search === "?offset=" + chunkBytes,
      async (route) => {
        beforeReset = await partials();
        await route.abort("connectionreset");
      },
    );
    await page.route("**/api/remote-uploads/*", async (route) => {
      const req = route.request();
      if (req.method() === "POST" && req.postDataJSON()?.offer) {
        await route.fulfill({ status: 503, body: "{}" });
        return;
      }
      if (req.method() === "PUT") beforeRetry = await partials();
      await route.continue();
    });
    const fallback = await browserClient.evaluate(
      async (client, { sessionId, size, fileName }) => {
        const modes: string[] = [];
        const result = await client.uploadFile(
          sessionId,
          new File([new Uint8Array(size).fill(92)], fileName),
          {
            onTransport: (mode: string) => modes.push(mode),
          },
        );
        return { ...result, modes };
      },
      { sessionId: session.sessionId, size: chunkBytes + 1, fileName },
    );
    try {
      expect(fallback.modes).toEqual(["cloudflare", "relay"]);
      expect(beforeReset).toHaveLength(1);
      expect(beforeRetry).toEqual([]);
      expect(fallback.success).toBe(true);
      expect((await readFile(fallback.path)).equals(Buffer.alloc(chunkBytes + 1, 92))).toBe(true);
    } finally {
      if (fallback.path) await unlink(fallback.path);
    }
  } finally {
    if (path) await unlink(path);
    await session.terminate();
  }
});
