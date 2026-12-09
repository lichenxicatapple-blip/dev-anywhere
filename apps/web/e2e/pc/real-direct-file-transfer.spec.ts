import { createHash, randomBytes } from "node:crypto";
import { copyFile, readdir, unlink, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page, Response } from "@playwright/test";
import { expect, test, type LocalRuntime } from "../fixtures/local-runtime";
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

const webModule = (path: string) => new URL(path, test.info().project.use.baseURL).href;
async function bindBrowser(page: Page, relayUrl: string, proxyId: string, cloudflare = false) {
  return page.evaluateHandle(
    async ([clientModule, wsModule, storeModule, relayUrl, proxyId, cloudflare]) => {
      const { RelayClient } = await import(clientModule);
      const { WebSocketManager } = await import(wsModule);
      const { useAppStore } = await import(storeModule);
      useAppStore.getState().setCloudflareFileTransferEnabled(cloudflare);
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
      relayUrl,
      proxyId,
      cloudflare,
    ] as const,
  );
}

async function openTerminal(page: Page, runtime: LocalRuntime, session: SessionViaRelay) {
  await page.goto(runtime.relayHttpUrl + "/#/");
  await page.locator('[data-slot="proxy-switcher-trigger"]').first().click();
  await page
    .locator(`[data-slot="proxy-item"][data-proxy-id="${session.proxyId}"]:visible`)
    .last()
    .click();
  await expect(
    page.locator(`[data-slot="session-row"][data-session-id="${session.sessionId}"]:visible`),
  ).toBeVisible();
  await page.goto(runtime.relayHttpUrl + `/#/chat/${session.sessionId}?mode=pty`);
  await expect(page.locator('[data-slot="chat-pty-view"]')).toHaveAttribute(
    "data-connection-ready",
    "true",
  );
}

async function waitForDirectRoute(page: Page) {
  await page.waitForFunction(() => {
    const runtime = (
      window as typeof window & {
        __devAnywhereRelayRuntime?: { relayClientRef?: { fileDirect: { ready: boolean } } };
      }
    ).__devAnywhereRelayRuntime;
    return runtime?.relayClientRef?.fileDirect.ready === true;
  });
}

async function openTerminalPreview(page: Page, session: SessionViaRelay, path: string) {
  session.send({
    type: "remote_input_raw",
    sessionId: session.sessionId,
    data: `printf '\\033[2J\\033[H%s\\n' '${path}'\r`,
  });
  const row = page
    .locator('[data-slot="pty-host"] .xterm-rows > div')
    .filter({ hasText: new RegExp(`^${path.replaceAll(".", "\\.")}$`) });
  await expect(row).toBeVisible();
  await row.click({ position: { x: 30, y: 5 }, modifiers: ["Meta"], force: true });
}

async function writePreviewJpeg(page: Page, path: string, size: number) {
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 24;
    canvas.height = 16;
    return canvas.toDataURL("image/jpeg").split(",")[1]!;
  });
  const bytes = Buffer.alloc(size);
  Buffer.from(jpeg, "base64").copy(bytes);
  await writeFile(path, bytes);
}

const previewVideoFixture = new URL(
  "../../../../docs/assets/readme-agent-collaboration.mp4",
  import.meta.url,
);

test("previews a terminal image over the warm LAN connection and falls back if setup fails", async ({
  localRuntime,
  page,
}) => {
  const session = await spawnSessionViaRelay(localRuntime, {
    kind: "terminal",
    mode: "pty",
    cols: 80,
    rows: 24,
  });
  const imagePath = join(localRuntime.profileHome, "overview.jpg");
  const requests: string[] = [];
  let failDirect = false;
  try {
    await page.route("**/api/remote-files/*", async (route) => {
      const method = route.request().method();
      requests.push(method);
      if (failDirect && method === "POST") await route.fulfill({ status: 503 });
      else await route.continue();
    });
    await openTerminal(page, localRuntime, session);
    await waitForDirectRoute(page);
    await writePreviewJpeg(page, imagePath, 4_249_049);
    const preview = page.locator('[data-slot="image-preview-img"]');
    const openImage = async () => {
      await openTerminalPreview(page, session, imagePath);
      await expect(preview).toHaveAttribute("data-loaded", "true");
    };
    await openImage();
    expect(requests).toEqual(["POST"]);
    await expect(preview).toHaveAttribute("src", /^blob:/);
    const source = await preview.getAttribute("src");
    expect(await preview.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(24);
    await page.locator('[data-slot="image-preview-dialog"] [data-slot="dialog-close"]').click();
    await expect(preview).toHaveCount(0);
    expect(
      await page.evaluate(
        (url) =>
          fetch(url!).then(
            () => true,
            () => false,
          ),
        source,
      ),
    ).toBe(false);

    failDirect = true;
    requests.length = 0;
    await openImage();
    expect(requests).toEqual(["POST", "GET"]);
    await expect(preview).toHaveAttribute("src", /^\/api\/remote-files\//);
  } finally {
    await session.terminate();
  }
});

test("seeks a real video over LAN and resumes a partial video range over Relay", async ({
  localRuntime,
  page,
}) => {
  const session = await spawnSessionViaRelay(localRuntime, {
    kind: "terminal",
    mode: "pty",
    cols: 80,
    rows: 24,
  });
  const path = join(localRuntime.profileHome, "clip.mp4");
  const requests: { method: string; start?: number; end?: number; range?: string }[] = [];
  try {
    await copyFile(previewVideoFixture, path);
    await page.route("**/api/remote-files/*", async (route) => {
      const request = route.request();
      if (request.method() === "POST") {
        const body = request.postDataJSON();
        requests.push({ method: body.transport, start: body.range?.start, end: body.range?.end });
      } else {
        requests.push({ method: request.method(), range: request.headers().range });
      }
      await route.continue();
    });
    await openTerminal(page, localRuntime, session);
    await waitForDirectRoute(page);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await openTerminalPreview(page, session, path);
    const video = page.locator('[data-slot="video-preview-player"]');
    await expect(video).toHaveAttribute("src", /^\/api\/direct-video\//);
    await expect
      .poll(() => video.evaluate((player: HTMLVideoElement) => player.duration))
      .toBeGreaterThan(40);
    await video.evaluate(async (player: HTMLVideoElement) => {
      player.currentTime = 33;
      await player.play();
    });
    await expect
      .poll(() => video.evaluate((player: HTMLVideoElement) => player.currentTime))
      .toBeGreaterThan(33.1);
    await video.evaluate((player: HTMLVideoElement) => player.pause());
    expect(requests.some((request) => request.method === "direct")).toBe(true);
    expect(requests.every((request) => request.method === "direct")).toBe(true);

    const start = 128;
    const end = 6_000_000;
    const body = await page.evaluate(
      async ({ src, start, end }) => {
        const response = await fetch(src!, { headers: { Range: `bytes=${start}-${end}` } });
        const reader = response.body!.getReader();
        const first = await reader.read();
        if (first.done) throw new Error("No direct video data arrived");
        const runtime = (
          window as typeof window & {
            __devAnywhereRelayRuntime: { relayClientRef: { fileDirect: { reset(): void } } };
          }
        ).__devAnywhereRelayRuntime;
        runtime.relayClientRef.fileDirect.reset();
        const result = new Uint8Array(end - start + 1);
        result.set(first.value);
        let length = first.value.byteLength;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          result.set(value, length);
          length += value.byteLength;
        }
        const hash = await crypto.subtle.digest("SHA-256", result);
        return { status: response.status, length, hash: Array.from(new Uint8Array(hash)) };
      },
      { src: await video.getAttribute("src"), start, end },
    );
    expect(body.status).toBe(206);
    expect(body.length).toBe(end - start + 1);
    expect(Buffer.from(body.hash).toString("hex")).toBe(
      createHash("sha256")
        .update((await readFile(path)).subarray(start, end + 1))
        .digest("hex"),
    );
    expect(requests).toContainEqual({ method: "direct", start, end });
    const fallback = requests.find(
      (request) => request.method === "GET" && request.range?.endsWith(`-${end}`),
    );
    expect(Number(fallback?.range?.match(/^bytes=(\d+)-/)?.[1])).toBeGreaterThan(start);
  } finally {
    await session.terminate();
  }
});

test("previews an image and seeks video over public Cloudflare when LAN is unavailable", async ({
  localRuntime,
  page,
}) => {
  test.skip(
    process.env.TEST_PUBLIC_FILE_TUNNEL !== "1",
    "Requires cloudflared and a public Quick Tunnel",
  );
  test.setTimeout(150_000);
  const session = await spawnSessionViaRelay(localRuntime, {
    kind: "terminal",
    mode: "pty",
    cols: 80,
    rows: 24,
  });
  const imagePath = join(localRuntime.profileHome, "overview.jpg");
  const smallImagePath = join(localRuntime.profileHome, "small.jpg");
  const videoPath = join(localRuntime.profileHome, "clip.mp4");
  const relayRequests: string[] = [];
  const cloudflareReads: Array<{ type: string; range: string }> = [];
  try {
    await page.addInitScript(() =>
      localStorage.setItem("dev_anywhere_cloudflareFileTransferEnabled", "1"),
    );
    await page.routeWebSocket("**/client", (client) => {
      const server = client.connectToServer();
      client.onMessage((raw) => {
        if (typeof raw === "string" && JSON.parse(raw).type === "remote_file_peer_start") return;
        server.send(raw);
      });
    });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/remote-files/"))
        relayRequests.push(request.method());
    });
    page.on("response", (response) => {
      if (
        response.ok() &&
        new URL(response.url()).hostname.endsWith(".trycloudflare.com") &&
        response.request().method() === "GET"
      ) {
        cloudflareReads.push({
          type: response.headers()["content-type"] ?? "",
          range: response.headers()["content-range"] ?? "",
        });
      }
    });
    await openTerminal(page, localRuntime, session);
    await page.waitForFunction(
      () => {
        const runtime = (
          window as typeof window & {
            __devAnywhereRelayRuntime?: {
              relayClientRef?: { fileTunnel: { readyOrigin: string | null } };
            };
          }
        ).__devAnywhereRelayRuntime;
        return !!runtime?.relayClientRef?.fileTunnel.readyOrigin;
      },
      undefined,
      { timeout: 110_000 },
    );

    await writePreviewJpeg(page, smallImagePath, 4_000_000);
    await openTerminalPreview(page, session, smallImagePath);
    await expect(page.locator('[data-slot="image-preview-img"]')).toHaveAttribute(
      "data-loaded",
      "true",
    );
    expect(relayRequests).toEqual(["GET"]);
    expect(cloudflareReads).toEqual([]);
    await page.locator('[data-slot="image-preview-dialog"] [data-slot="dialog-close"]').click();

    await writePreviewJpeg(page, imagePath, 4_249_049);
    await openTerminalPreview(page, session, imagePath);
    await expect(page.locator('[data-slot="image-preview-img"]')).toHaveAttribute(
      "data-loaded",
      "true",
      { timeout: 45_000 },
    );
    expect(cloudflareReads.some((read) => read.type.startsWith("image/jpeg"))).toBe(true);
    await page.locator('[data-slot="image-preview-dialog"] [data-slot="dialog-close"]').click();

    await copyFile(previewVideoFixture, videoPath);
    await openTerminalPreview(page, session, videoPath);
    const video = page.locator('[data-slot="video-preview-player"]');
    await expect(video).toHaveAttribute("src", /^https:\/\/[\w-]+\.trycloudflare\.com\/files\//);
    await expect
      .poll(() => video.evaluate((player: HTMLVideoElement) => player.duration), {
        timeout: 20_000,
      })
      .toBeGreaterThan(40);
    await video.evaluate(async (player: HTMLVideoElement) => {
      player.currentTime = 33;
      await player.play();
    });
    await expect
      .poll(() => video.evaluate((player: HTMLVideoElement) => player.currentTime))
      .toBeGreaterThan(33.1);
    expect(
      cloudflareReads.some(
        (read) => read.type.startsWith("video/mp4") && read.range.startsWith("bytes "),
      ),
    ).toBe(true);
    expect(relayRequests).toEqual(["GET", "POST", "POST"]);
  } finally {
    await session.terminate();
  }
});

test("keeps terminal input and echo live while a large Relay upload is active", async ({
  localRuntime,
  page,
}) => {
  test.setTimeout(100_000);
  const session = await spawnSessionViaRelay(localRuntime, {
    kind: "terminal",
    mode: "pty",
    cols: 80,
    rows: 24,
  });
  const fileName = "large-relay-upload.bin";
  const payload = Buffer.alloc(24 * 1024 * 1024, 137);
  let resumeUpload!: () => void;
  const allowUpload = new Promise<void>((resolve) => {
    resumeUpload = resolve;
  });
  let uploadedPath: string | undefined;
  try {
    await page.routeWebSocket("**/client", (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((raw) => {
        if (typeof raw === "string") {
          const message = JSON.parse(raw);
          if (message.type === "remote_file_peer_start") return;
          if (
            message.type === "remote_input_raw" &&
            message.sessionId === session.sessionId &&
            typeof message.data === "string" &&
            message.data.startsWith("@")
          ) {
            uploadedPath = message.data.slice(1).trimEnd();
          }
        }
        server.send(raw);
      });
    });
    await page.route("**/api/remote-uploads/*", async (route) => {
      await allowUpload;
      await route.continue();
    });
    await page.goto(localRuntime.relayHttpUrl + "/#/");
    await page.locator('[data-slot="proxy-switcher-trigger"]').first().click();
    await page
      .locator(`[data-slot="proxy-item"][data-proxy-id="${session.proxyId}"]:visible`)
      .last()
      .click();
    await expect(
      page.locator(`[data-slot="session-row"][data-session-id="${session.sessionId}"]:visible`),
    ).toBeVisible();
    await page.goto(localRuntime.relayHttpUrl + `/#/chat/${session.sessionId}?mode=pty`);
    await expect(page.locator('[data-slot="chat-pty-view"]')).toHaveAttribute(
      "data-connection-ready",
      "true",
    );

    await page.locator('[data-slot="pty-terminal"]:visible').click();
    await page.locator('input[data-slot="chat-menu-upload-file-input"]').setInputFiles({
      name: fileName,
      mimeType: "application/octet-stream",
      buffer: payload,
    });
    await expect(page.getByText(`正在上传 ${fileName} (1/1)`)).toBeVisible();
    await page.keyboard.type("upload_echo_marker");
    await expect(page.locator('[data-slot="pty-host"] .xterm-screen > .xterm-rows')).toContainText(
      "upload_echo_marker",
    );
    await expect(page.locator('[data-slot="connection-lost-panel"]')).toHaveCount(0);
    resumeUpload();
    await page.keyboard.type(" upload_echo_in_flight");
    await expect(page.locator('[data-slot="pty-host"] .xterm-screen > .xterm-rows')).toContainText(
      "upload_echo_in_flight",
    );
    const success = page.getByText(`已上传 ${fileName}`, { exact: true });
    await expect(success).toBeVisible({ timeout: 90_000 });
    await expect.poll(() => uploadedPath).toMatch(/\/up-[\w-]+\.bin$/);
    expect(await readFile(uploadedPath!)).toEqual(payload);
  } finally {
    resumeUpload();
    if (uploadedPath) await unlink(uploadedPath).catch(() => undefined);
    await session.terminate();
  }
});

test("reuses a warm LAN peer and starts files immediately while a replacement is unreachable", async ({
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
  const routes: string[] = [];
  const peerIds = new Set<string>();
  const outputs = new Set<string>();
  const bytes = 24 * 1024 * 1024;
  let blockProbes = true;
  let probes = 0;
  const receivedOffers: string[] = [];
  const sentAnswers: string[] = [];
  try {
    await page.routeWebSocket("**/client", (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((raw) => {
        if (typeof raw === "string") {
          const message = JSON.parse(raw);
          if (message.type === "remote_file_peer_start") {
            probes++;
            if (blockProbes) return;
          }
          if (message.type === "remote_file_peer_answer") sentAnswers.push(message.requestId);
        }
        server.send(raw);
      });
      server.onMessage((raw) => {
        if (typeof raw === "string") {
          const message = JSON.parse(raw);
          if (message.type === "remote_file_peer_offer") receivedOffers.push(message.requestId);
        }
        ws.send(raw);
      });
    });
    await page.goto(localRuntime.relayHttpUrl + "/health");
    // The raw Relay page imports Vite modules without running its HTML preamble.
    await page.evaluate(async (refreshModule) => {
      const { injectIntoGlobalHook } = await import(refreshModule);
      injectIntoGlobalHook(window);
      Object.assign(window, {
        $RefreshReg$: () => {},
        $RefreshSig$: () => (type: unknown) => type,
      });
    }, webModule("/@react-refresh"));
    page.on("request", (request) => {
      if (!/\/api\/remote-(uploads|files)\//.test(request.url())) return;
      if (request.method() === "GET") return; // Native downloads can run outside the page request events.
      routes.push(request.method());
      if (request.method() === "POST") peerIds.add(request.postDataJSON().peerId);
    });
    const client = await bindBrowser(page, localRuntime.relayUrl, session.proxyId);
    const upload = (size: number, name: string, cancel = false, roam = false) =>
      client.evaluate(
        async (client, { sessionId, size, name, cancel, roam }) => {
          const controller = new AbortController();
          const modes: string[] = [];
          try {
            const result = await client.uploadFile(
              sessionId,
              new File([new Uint8Array(size).fill(137)], name),
              {
                signal: controller.signal,
                onTransport: (mode: string) => modes.push(mode),
                onProgress: (written: number) => {
                  if (cancel && written >= 1024 * 1024) controller.abort();
                  if (roam && written >= 1024 * 1024) {
                    roam = false;
                    (navigator as Navigator & { connection: EventTarget }).connection.dispatchEvent(
                      new Event("change"),
                    );
                  }
                },
              },
            );
            return { path: result.path as string | undefined, modes, aborted: false };
          } catch (error) {
            if (!controller.signal.aborted) throw error;
            return { path: undefined, modes, aborted: true };
          }
        },
        { sessionId: session.sessionId, size, name, cancel, roam },
      );
    const changeNetwork = () =>
      page.evaluate(() => {
        (navigator as Navigator & { connection: EventTarget }).connection.dispatchEvent(
          new Event("change"),
        );
      });
    const expectRelay = async () => {
      const sent = await upload(128 * 1024, "fallback.bin");
      if (sent.path) outputs.add(sent.path);
      expect(sent.modes).toEqual(["relay"]);
      expect(await readFile(sent.path!)).toEqual(Buffer.alloc(128 * 1024, 137));
      return sent.path!;
    };
    // The signaling answer is withheld throughout both transfers. No foreground negotiation.
    await expect.poll(() => probes).toBe(1);
    const first = await expectRelay();
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/direct-download-sw.js");
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    const [relayDownload] = await Promise.all([
      page.waitForEvent("download"),
      client.evaluate(
        async (relay, { module, sessionId, path }) => {
          const { triggerFileDownload } = await import(module);
          return triggerFileDownload({ relay, sessionId, path });
        },
        {
          module: webModule("/src/lib/file-download-trigger.ts"),
          sessionId: session.sessionId,
          path: first,
        },
      ),
    ]);
    expect(await readFile(await relayDownload.path())).toEqual(Buffer.alloc(128 * 1024, 137));
    expect(new URL(relayDownload.url()).pathname).toMatch(/^\/api\/remote-files\//);
    await relayDownload.delete();
    expect(routes).toEqual(["PUT"]);
    expect(probes).toBe(1);
    blockProbes = false;
    await changeNetwork();
    await expect.poll(() => client.evaluate((c) => c.fileDirect.ready)).toBe(true);
    expect(receivedOffers).toHaveLength(1);
    expect(sentAnswers).toEqual(receivedOffers);

    const sent = await upload(bytes, "large.bin");
    if (sent.path) outputs.add(sent.path);
    expect(sent.modes).toEqual(["direct"]);
    const expected = createHash("sha256").update(Buffer.alloc(bytes, 137)).digest("hex");
    expect(
      createHash("sha256")
        .update(await readFile(sent.path!))
        .digest("hex"),
    ).toBe(expected);
    const startDownload = (cancel: boolean) =>
      client.evaluate(
        async (client, { source, destination, sessionId, path, cancel }) => {
          const { downloadFileDirect } = await import(source);
          const { openDirectDownloadDestination } = await import(destination);
          const { url } = await client.requestRemoteFileUrl(sessionId, path, "download");
          const controller = new AbortController();
          try {
            return await downloadFileDirect(
              client.fileDirect,
              url,
              (size: number) =>
                openDirectDownloadDestination(
                  navigator.serviceWorker.controller!,
                  "large.bin",
                  size,
                  controller.signal,
                ),
              {
                signal: controller.signal,
                onProgress: (n: number) => {
                  if (cancel && n >= 1024 * 1024) controller.abort();
                },
              },
            );
          } catch (error) {
            if (controller.signal.aborted) return "aborted";
            throw error;
          }
        },
        {
          source: webModule("/src/lib/direct-file-transfer.ts"),
          destination: webModule("/src/lib/direct-download-destination.ts"),
          sessionId: session.sessionId,
          path: sent.path!,
          cancel,
        },
      );
    const [file, ok] = await Promise.all([page.waitForEvent("download"), startDownload(false)]);
    expect(ok).toBe(true);
    expect(
      createHash("sha256")
        .update(await readFile(await file.path()))
        .digest("hex"),
    ).toBe(expected);
    await file.delete();
    const [cancelled, aborted] = await Promise.all([
      page.waitForEvent("download"),
      startDownload(true),
    ]);
    expect(aborted).toBe("aborted");
    expect(await cancelled.failure()).toBeTruthy();
    const ext = randomBytes(4).toString("hex");
    expect((await upload(bytes, "cancel." + ext, true)).aborted).toBe(true);
    await expect
      .poll(async () =>
        (await readdir(join(tmpdir(), "dev-anywhere"))).filter(
          (f) => f.endsWith("." + ext) || f.endsWith("." + ext + ".part"),
        ),
      )
      .toEqual([]);
    expect(routes).toEqual(["PUT", "POST", "POST", "POST", "POST"]);
    expect(peerIds.size).toBe(1);
    expect(probes).toBe(2);

    blockProbes = true;
    const moving = await upload(bytes, "moving.bin", false, true);
    if (moving.path) outputs.add(moving.path);
    expect(moving.modes).toEqual(["direct"]);
    expect(
      createHash("sha256")
        .update(await readFile(moving.path!))
        .digest("hex"),
    ).toBe(expected);
    expect(await client.evaluate((c) => c.fileDirect.ready)).toBe(false);
    await expectRelay();
    expect(routes.at(-1)).toBe("PUT");
  } finally {
    for (const path of outputs) await unlink(path);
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
    const browserClient = await bindBrowser(page, localRuntime.relayUrl, session.proxyId, true);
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
      if (req.method() === "POST" && req.postDataJSON()?.transport === "direct") {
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
