import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  readdir,
  unlink,
  readFile,
  rmdir,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test, type LocalRuntime } from "../fixtures/local-runtime";
import { spawnSessionViaRelay, type SessionViaRelay } from "../fixtures/relay-control";

// On macOS the standalone headless shell can still use the system proxy with this flag.
test.use({ channel: "chromium", launchOptions: { args: ["--no-proxy-server"] } });

const uploadRoot = join(tmpdir(), "dev-anywhere");

function expectUploadPath(path: string, name: string) {
  expect(dirname(dirname(path))).toBe(uploadRoot);
  expect(basename(dirname(path))).toMatch(/^up-[\w-]{24}$/u);
  expect(basename(path)).toBe(name);
}

async function removeUploadedFile(path: string) {
  const folder = dirname(path);
  if (dirname(folder) !== uploadRoot || !/^up-[\w-]{24}$/u.test(basename(folder))) return;
  await unlink(path);
  await rmdir(folder);
}

const webModule = (path: string) => new URL(path, test.info().project.use.baseURL).href;
async function bindBrowser(page: Page, relayUrl: string, proxyId: string) {
  return page.evaluateHandle(
    async ([clientModule, wsModule, relayUrl, proxyId]) => {
      const { RelayClient } = await import(clientModule);
      const { WebSocketManager } = await import(wsModule);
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
      relayUrl,
      proxyId,
    ] as const,
  );
}

async function prepareClientPage(page: Page, localRuntime: LocalRuntime) {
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

function observeFileRequests(page: Page) {
  const requests: string[] = [];
  page.on("websocket", (socket) =>
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string" || !payload.includes("remote_file_")) return;
      const type = JSON.parse(payload).type;
      if (type === "remote_file_url_request" || type === "remote_file_upload_url_request")
        requests.push(type);
    }),
  );
  return requests;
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

async function writePreviewJpeg(page: Page, path: string) {
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 24;
    canvas.height = 16;
    return canvas.toDataURL("image/jpeg").split(",")[1]!;
  });
  await writeFile(path, Buffer.from(jpeg, "base64"));
}

const previewVideoFixture = new URL(
  "../../../../docs/assets/readme-agent-collaboration.mp4",
  import.meta.url,
);

test("previews a small terminal image over the warm WebRTC connection and falls back if setup fails", async ({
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
  const fileRequests = observeFileRequests(page);
  try {
    await page.route("**/api/remote-files/*", async (route) => {
      const method = route.request().method();
      requests.push(method);
      await route.continue();
    });
    await openTerminal(page, localRuntime, session);
    await waitForDirectRoute(page);
    await writePreviewJpeg(page, imagePath);
    const preview = page.locator('[data-slot="image-preview-img"]');
    const openImage = async () => {
      await openTerminalPreview(page, session, imagePath);
      await expect(preview).toHaveAttribute("data-loaded", "true");
    };
    await openImage();
    expect(requests).toEqual([]);
    expect(fileRequests).toEqual([]);
    await expect(preview).toHaveAttribute("src", /^blob:/);
    const source = await preview.getAttribute("src");
    expect(await preview.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(24);
    // The explicit save reuses the already verified original, even for a
    // hot preview with no HTTP ticket or service worker.
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('[data-slot="image-preview-download"]').click(),
    ]);
    expect(await readFile(await file.path())).toEqual(await readFile(imagePath));
    expect(file.suggestedFilename()).toBe(basename(imagePath));
    expect(new URL(file.url()).protocol).toBe("blob:");
    await file.delete();
    expect(requests).toEqual([]);
    expect(fileRequests).toEqual([]);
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

    // Lose the first file ready while leaving the control channel healthy.
    await page.evaluate(() => {
      const create = RTCPeerConnection.prototype.createDataChannel;
      RTCPeerConnection.prototype.createDataChannel = function (label, options) {
        const data = create.call(this, label, options);
        data.addEventListener("message", (event) => {
          if (typeof event.data === "string" && JSON.parse(event.data).type === "ready")
            event.stopImmediatePropagation();
        });
        return data;
      };
    });
    // Reopening first rechecks metadata but does not open a data channel.
    // The verified Blob survives closure even though its URL was revoked.
    await openImage();
    expect(await preview.getAttribute("src")).not.toBe(source);
    expect(requests).toEqual([]);
    expect(fileRequests).toEqual([]);
    await page.locator('[data-slot="image-preview-dialog"] [data-slot="dialog-close"]').click();
    await expect(preview).toHaveCount(0);
    const before = await stat(imagePath);
    await utimes(imagePath, before.atime, new Date(before.mtimeMs + 2000));
    await openImage();
    expect(requests).toEqual(["GET"]);
    expect(fileRequests).toEqual(["remote_file_url_request"]);
    await expect(preview).toHaveAttribute("src", /^blob:/);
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
  const requests: { method: string; range?: string }[] = [];
  const fileRequests = observeFileRequests(page);
  try {
    await copyFile(previewVideoFixture, path);
    await page.route("**/api/remote-files/*", async (route) => {
      const request = route.request();
      requests.push({ method: request.method(), range: request.headers().range });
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
    const headers = await video.evaluate(async (player: HTMLVideoElement) => {
      const head = await fetch(player.src, { method: "HEAD", headers: { Range: "bytes=5-7" } });
      const invalid = await fetch(player.src, { headers: { Range: "bytes=999999999-" } });
      return {
        status: head.status,
        length: head.headers.get("Content-Length"),
        range: head.headers.get("Content-Range"),
        invalid: invalid.status,
        total: invalid.headers.get("Content-Range"),
      };
    });
    const size = (await stat(path)).size;
    expect(headers).toEqual({
      status: 200,
      length: String(size),
      range: null,
      invalid: 416,
      total: "bytes */" + size,
    });
    await video.evaluate(async (player: HTMLVideoElement) => {
      player.currentTime = 33;
      await player.play();
    });
    await expect
      .poll(() => video.evaluate((player: HTMLVideoElement) => player.currentTime))
      .toBeGreaterThan(33.1);
    await video.evaluate((player: HTMLVideoElement) => player.pause());
    expect(requests).toEqual([]);
    expect(fileRequests).toEqual([]);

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
    expect(fileRequests).toEqual(["remote_file_url_request"]);
    const fallback = requests.find(
      (request) => request.method === "GET" && request.range?.endsWith(`-${end}`),
    );
    expect(Number(fallback?.range?.match(/^bytes=(\d+)-/)?.[1])).toBeGreaterThan(start);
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
  let savedBeforeLoss: string | undefined;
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
    const offsets: number[] = [];
    let statusChecks = 0;
    await page.route("**/api/remote-uploads/**", async (route) => {
      await allowUpload;
      const request = route.request();
      if (request.method() === "GET") statusChecks++;
      if (request.method() === "PUT") {
        offsets.push(Number(request.headers()["upload-offset"]));
        if (offsets.length === 1) {
          // The Proxy wrote the entire first chunk, but the browser never saw its receipt.
          const ack = await route.fetch();
          expect((await ack.json()).offset).toBe(256 * 1024);
          await route.abort("failed");
          return;
        }
      }
      if (request.url().endsWith("/finish") && !savedBeforeLoss) {
        const committed = await route.fetch();
        savedBeforeLoss = (await committed.json()).path;
        await route.abort("failed");
        return;
      }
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
    await expect.poll(() => uploadedPath).toBeTruthy();
    expectUploadPath(uploadedPath!, fileName);
    expect(offsets.slice(0, 2)).toEqual([0, 256 * 1024]);
    expect(statusChecks).toBe(2);
    expect(uploadedPath).toBe(savedBeforeLoss);
    expect((await readFile(uploadedPath!)).equals(payload)).toBe(true);
  } finally {
    resumeUpload();
    for (const path of new Set([uploadedPath, savedBeforeLoss])) {
      if (path) await removeUploadedFile(path).catch(() => undefined);
    }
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
  const fileRequests: string[] = [];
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
          if (message.type === "remote_file_peer_answer") sentAnswers.push(message.peerId);
          if (
            message.type === "remote_file_url_request" ||
            message.type === "remote_file_upload_url_request"
          )
            fileRequests.push(message.type);
        }
        server.send(raw);
      });
      server.onMessage((raw) => {
        if (typeof raw === "string") {
          const message = JSON.parse(raw);
          if (message.type === "remote_file_peer_offer") receivedOffers.push(message.peerId);
        }
        ws.send(raw);
      });
    });
    await prepareClientPage(page, localRuntime);
    page.on("request", (request) => {
      if (!/\/api\/remote-(uploads|files)\//.test(request.url())) return;
      if (request.method() === "GET") return; // Native downloads can run outside the page request events.
      if (request.url().endsWith("/finish")) {
        routes.push("finish");
        return;
      }
      routes.push(request.method());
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
      expectUploadPath(sent.path!, "fallback.bin");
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
    const downloadPath = (path: string) =>
      Promise.all([
        page.waitForEvent("download"),
        client.evaluate(
          async (relay, { module, sessionId, path }) => {
            const { triggerFileDownload } = await import(module);
            return triggerFileDownload({ relay, sessionId, path });
          },
          {
            module: webModule("/src/lib/file-download-trigger.ts"),
            sessionId: session.sessionId,
            path,
          },
        ),
      ]);
    const [relayDownload] = await downloadPath(first);
    expect(await readFile(await relayDownload.path())).toEqual(Buffer.alloc(128 * 1024, 137));
    expect(new URL(relayDownload.url()).pathname).toMatch(/^\/api\/remote-files\//);
    await relayDownload.delete();
    expect(routes).toEqual(["PUT", "finish"]);
    expect(probes).toBe(1);
    expect(fileRequests).toEqual(["remote_file_upload_url_request", "remote_file_url_request"]);
    fileRequests.length = 0;
    blockProbes = false;
    await changeNetwork();
    await expect.poll(() => client.evaluate((c) => c.fileDirect.ready)).toBe(true);
    expect(receivedOffers).toHaveLength(1);
    expect(sentAnswers).toEqual(receivedOffers);

    const empty = await upload(0, "empty.bin");
    if (empty.path) outputs.add(empty.path);
    expectUploadPath(empty.path!, "empty.bin");
    expect(empty.modes).toEqual(["direct"]);
    const [emptyDownload, result] = await downloadPath(empty.path!);
    expect(result.ok).toBe(true);
    expect(new URL(emptyDownload.url()).pathname).toMatch(/^\/api\/direct-downloads\//);
    expect(await readFile(await emptyDownload.path())).toHaveLength(0);
    await emptyDownload.delete();
    expect(fileRequests).toEqual([]);

    const sent = await upload(bytes, "large.bin");
    if (sent.path) outputs.add(sent.path);
    expectUploadPath(sent.path!, "large.bin");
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
          const { direct } = await client.requestRemoteFileUrl(sessionId, path, "download");
          const controller = new AbortController();
          if (cancel) Object.assign(window, { cancelDirectDownload: () => controller.abort() });
          try {
            return await downloadFileDirect(
              client.fileDirect,
              direct,
              (size: number) =>
                openDirectDownloadDestination(
                  navigator.serviceWorker.controller!,
                  "large.bin",
                  size,
                  controller.signal,
                ),
              { signal: controller.signal },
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
      // A whole credit window may be queued before Chromium exposes a download.
      // Cancel only after the browser has actually taken ownership.
      page.waitForEvent("download").then(async (download) => {
        await page.evaluate(() => Reflect.get(window, "cancelDirectDownload")());
        return download;
      }),
      startDownload(true),
    ]);
    expect(aborted).toBe("aborted");
    expect(await cancelled.failure()).toBeTruthy();
    const cancelledName = `cancel-${randomBytes(8).toString("hex")}.bin`;
    const profile = `${localRuntime.profileHome}/.dev-anywhere/profiles/${localRuntime.profileName}/data`;
    const partial = `.partial-${createHash("sha256").update(profile).digest("hex")}-up-`;
    expect((await upload(bytes, cancelledName, true)).aborted).toBe(true);
    await expect
      .poll(async () =>
        (await readdir(uploadRoot)).filter(
          (name) =>
            name.startsWith(partial) ||
            (name.startsWith("up-") && existsSync(join(uploadRoot, name, cancelledName))),
        ),
      )
      .toEqual([]);
    expect(routes).toEqual(["PUT", "finish"]);
    expect(fileRequests).toEqual([]);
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
    // A network change with a healthy control pong must preserve the active peer.
    expect(await client.evaluate((c) => c.fileDirect.ready)).toBe(true);
    expect(fileRequests).toEqual([]);
    await page.evaluate(() => {
      const send = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (value) {
        if (typeof value === "string" && value.includes('"type":"ping"')) return;
        Reflect.apply(send, this, [value]);
      };
    });
    await changeNetwork();
    await expect.poll(() => client.evaluate((c) => c.fileDirect.ready)).toBe(false);
    await expectRelay();
    expect(routes.slice(-2)).toEqual(["PUT", "finish"]);
  } finally {
    for (const path of outputs) await removeUploadedFile(path);
    await session.terminate();
  }
});

test("takes over a half-open direct upload, resumes the written prefix and recovers a missing receipt", async ({
  localRuntime,
  page,
}) => {
  const session = await spawnSessionViaRelay(localRuntime, {
    kind: "terminal",
    mode: "pty",
    cols: 80,
    rows: 24,
  });
  const outputs = new Set<string>();
  try {
    await prepareClientPage(page, localRuntime);
    const client = await bindBrowser(page, localRuntime.relayUrl, session.proxyId);
    const statuses: number[] = [];
    const offsets: number[] = [];
    page.on("response", (response) => {
      if (!response.url().includes("/api/remote-uploads/")) return;
      statuses.push(response.status());
      if (response.request().method() === "PUT")
        offsets.push(Number(response.request().headers()["upload-offset"]));
    });
    for (const failure of ["ready", "partial", "saved"] as const) {
      await expect.poll(() => client.evaluate((c) => c.fileDirect.ready)).toBe(true);
      offsets.length = 0;
      statuses.length = 0;
      const size = failure === "partial" ? 6 * 1024 * 1024 : 64 * 1024;
      const result = await client.evaluate(
        async (client, { sessionId, size, failure }) => {
          const create = RTCPeerConnection.prototype.createDataChannel;
          const send = WebSocket.prototype.send;
          const started = performance.now();
          let fallbackMs = 0;
          let cut = false;
          const modes: string[] = [];
          const progress: number[] = [];
          try {
            WebSocket.prototype.send = function (value) {
              if (typeof value === "string" && value.includes("remote_file_upload_url_request"))
                fallbackMs = performance.now() - started;
              return send.call(this, value);
            };
            RTCPeerConnection.prototype.createDataChannel = function (label, options) {
              const data = create.call(this, label, options);
              // Deliberately lose SCTP close so the Proxy still holds its writer on takeover.
              data.close = () => {};
              data.addEventListener("message", (event) => {
                if (typeof event.data !== "string" || JSON.parse(event.data).type !== failure)
                  return;
                cut = true;
                event.stopImmediatePropagation();
                if (failure === "saved") data.dispatchEvent(new Event("close"));
              });
              return data;
            };
            const result = await client.uploadFile(
              sessionId,
              new File([new Uint8Array(size).fill(93)], "takeover.bin"),
              {
                onTransport: (mode: string) => modes.push(mode),
                onProgress: (written: number) => {
                  progress.push(written);
                  if (failure === "partial" && !cut && written >= 256 * 1024) {
                    cut = true;
                    throw new Error("simulated direct interruption");
                  }
                },
              },
            );
            return { path: result.path as string, modes, cut, fallbackMs, progress };
          } finally {
            RTCPeerConnection.prototype.createDataChannel = create;
            WebSocket.prototype.send = send;
          }
        },
        { sessionId: session.sessionId, size, failure },
      );
      if (result.path) outputs.add(result.path);
      expectUploadPath(result.path!, "takeover.bin");
      expect(result.cut).toBe(true);
      expect(result.modes).toEqual(failure === "ready" ? ["relay"] : ["direct", "relay"]);
      expect((await readFile(result.path)).equals(Buffer.alloc(size, 93))).toBe(true);
      expect(result.progress.at(-1)).toBe(size);
      expect(result.progress.filter((n) => n === size)).toHaveLength(1);
      expect(statuses.length).toBeGreaterThan(0);
      expect(statuses.every((status) => status === 200)).toBe(true);
      if (failure === "ready") {
        expect(result.fallbackMs).toBeGreaterThanOrEqual(800);
        expect(result.fallbackMs).toBeLessThanOrEqual(1_000);
        expect(offsets[0]).toBe(0);
      } else if (failure === "partial") expect(offsets[0]).toBeGreaterThanOrEqual(256 * 1024);
      else expect(offsets).toEqual([]);
      console.log("direct recovery", failure, {
        fallbackMs: Math.round(result.fallbackMs),
        offset: offsets[0],
        statuses,
      });
    }
    // Issue a new binding on the wire without resetting the browser's old peer.
    // Only an active Relay -> Proxy revocation can terminate the pending stream.
    const path = [...outputs][0]!;
    const revoked = await client.evaluate(
      async (client, { sessionId, path, proxyId }) => {
        const { direct } = await client.requestRemoteFileUrl(sessionId, path, "download");
        const route = client.fileDirect;
        const stream = await route.open(sessionId, {
          direction: "download",
          path: direct.path,
          version: direct.version,
        });
        if (!stream) throw new Error("Expected a direct stream");
        const start = performance.now();
        client.sendControl({ type: "proxy_select", proxyId, requestId: crypto.randomUUID() });
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("revocation timeout")), 2_000);
          stream.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return {
          ms: Math.round(performance.now() - start),
          stale: !!(await route.metadata(sessionId, path)),
        };
      },
      { sessionId: session.sessionId, path, proxyId: session.proxyId },
    );
    console.log("direct revoke", revoked);
    expect(revoked.stale).toBe(false);
    expect(revoked.ms).toBeLessThan(1_000);
  } finally {
    for (const path of outputs) await removeUploadedFile(path).catch(() => undefined);
    await session.terminate();
  }
});

test("continues a browser-owned download in place and rejects an obsolete version on the same URL", async ({
  localRuntime,
  page,
}) => {
  const session = await spawnSessionViaRelay(localRuntime, {
    kind: "terminal",
    mode: "pty",
    cols: 80,
    rows: 24,
  });
  const path = join(localRuntime.profileHome, "resume.bin");
  const bytes = randomBytes(6 * 1024 * 1024 + 17);
  const requests = observeFileRequests(page);
  const ranges: string[] = [];
  const downloads: string[] = [];
  let url = "";
  try {
    await writeFile(path, bytes);
    await prepareClientPage(page, localRuntime);
    const client = await bindBrowser(page, localRuntime.relayUrl, session.proxyId);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/direct-download-sw.js");
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await expect.poll(() => client.evaluate((c) => c.fileDirect.ready)).toBe(true);
    page.on("download", (file) => downloads.push(new URL(file.url()).pathname));
    page.on("request", (request) => {
      if (!request.url().includes("/api/remote-files/")) return;
      url = request.url();
      ranges.push(request.headers().range ?? "");
    });
    const [file, result] = await Promise.all([
      page.waitForEvent("download"),
      client.evaluate(
        async (relay, { module, sessionId, path }) => {
          const { triggerFileDownload } = await import(module);
          const create = RTCPeerConnection.prototype.createDataChannel;
          let received = 0;
          try {
            RTCPeerConnection.prototype.createDataChannel = function (label, options) {
              const channel = create.call(this, label, options);
              channel.addEventListener("message", (event) => {
                if (typeof event.data === "string") return;
                if (received >= 512 * 1024) {
                  event.stopImmediatePropagation();
                  channel.dispatchEvent(new Event("close"));
                  return;
                }
                received += event.data.byteLength;
              });
              return channel;
            };
            return await triggerFileDownload({ relay, sessionId, path });
          } finally {
            RTCPeerConnection.prototype.createDataChannel = create;
          }
        },
        {
          module: webModule("/src/lib/file-download-trigger.ts"),
          sessionId: session.sessionId,
          path,
        },
      ),
    ]);
    expect(result.ok).toBe(true);
    expect(downloads).toEqual([expect.stringMatching(/^\/api\/direct-downloads\//)]);
    expect(requests).toEqual(["remote_file_url_request"]);
    expect(ranges).toHaveLength(1);
    const offset = Number(ranges[0]?.match(/^bytes=(\d+)-/)?.[1]);
    expect(offset).toBeGreaterThan(0);
    expect(offset).toBeLessThanOrEqual(512 * 1024);
    expect(ranges[0]).toBe("bytes=" + offset + "-" + (bytes.length - 1));
    expect((await readFile(await file.path())).equals(bytes)).toBe(true);
    await file.delete();
    // The URL was minted before the file changed. Its version must be checked
    // again when each Range is opened, even on a same-length file.
    await utimes(path, 1, 1);
    const stale = await page.request.get(url, { headers: { Range: "bytes=1-31" } });
    expect(stale.status()).toBe(409);
    console.log("direct download recovery", {
      offset,
      downloads: downloads.length,
      stale: stale.status(),
    });
  } finally {
    await session.terminate();
  }
});
