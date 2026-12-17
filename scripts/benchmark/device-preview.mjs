// Usage and metric definitions are in device-preview.md.
import { attachPreviewUdp } from "./device-preview-udp.mjs";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const { chromium } = createRequire(new URL("../../apps/web/package.json", import.meta.url))(
  "@playwright/test",
);
const [webUrl, proxyId, previewId, route = "relay"] = process.argv.slice(2);
if (!webUrl || !proxyId || !previewId || !["relay", "direct"].includes(route)) {
  throw new Error(
    "Usage: node scripts/benchmark/device-preview.mjs WEB_ORIGIN PROXY_ID PREVIEW_ID relay|direct",
  );
}
const url = new URL(webUrl);
if (
  url.protocol !== "https:" &&
  !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
) {
  throw new Error("Use HTTPS or a loopback origin for the preview client");
}
for (const id of [proxyId, previewId]) {
  if (!/^[a-zA-Z0-9_-]{1,256}$/.test(id)) throw new Error("Invalid preview or proxy ID");
}
const networkMode = process.env.PREVIEW_NETWORK_MODE || "cdp";
const udpMode = networkMode === "udp";
if (!["udp", "cdp"].includes(networkMode))
  throw new Error("PREVIEW_NETWORK_MODE must be udp or cdp");
if (udpMode && (route !== "direct" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
  throw new Error("UDP shaping requires a local benchmark origin and the direct route");
const mbps = Number(process.env.PREVIEW_MBPS?.trim() || (udpMode ? 3 : 0));
const delayMs = Number(process.env.PREVIEW_DELAY_MS?.trim() || 45);
if (udpMode && mbps <= 0) throw new Error("UDP shaping needs a positive PREVIEW_MBPS");
if (!Number.isFinite(delayMs) || delayMs < 0)
  throw new Error("PREVIEW_DELAY_MS must be nonnegative");
if (!Number.isFinite(mbps) || mbps < 0) throw new Error("PREVIEW_MBPS must be nonnegative");
const networkEmulation = udpMode ? "udp" : mbps > 0 ? "cdp" : "none";
const directFps = process.env.PREVIEW_DIRECT_FPS ? Number(process.env.PREVIEW_DIRECT_FPS) : null;
const measureSourceFrames = process.env.PREVIEW_SOURCE_FRAMES === "1";
if (
  directFps !== null &&
  (route !== "direct" || !Number.isInteger(directFps) || directFps < 1 || directFps > 60)
) {
  throw new Error("PREVIEW_DIRECT_FPS requires direct mode and an integer from 1 to 60");
}
let udp;
const browser = await chromium.launch({ channel: "chrome" });
try {
  const webDist = process.env.PREVIEW_WEB_DIST;
  const page = await browser.newPage({
    viewport: { width: 430, height: 932 },
    hasTouch: true,
    ...(webDist && { serviceWorkers: "block" }),
  });
  if (udpMode) udp = await attachPreviewUdp(page, url.origin, mbps, delayMs);
  if (webDist) {
    // Substitute the build in this browser only. Media and signalling use the origin's servers.
    const assets = new Map([["/", join(webDist, "index.html")]]);
    for (const entry of readdirSync(webDist, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const parts = relative(webDist, path).split(sep);
      if (parts.length === 1 || parts[0] === "assets") {
        assets.set("/" + parts.map(encodeURIComponent).join("/"), path);
      }
    }
    await page.route(
      (requestUrl) => requestUrl.origin === url.origin && assets.has(requestUrl.pathname),
      (route) => route.fulfill({ path: assets.get(new URL(route.request().url()).pathname) }),
    );
  }
  page.setDefaultTimeout(12_000);
  const cdp = await page.context().newCDPSession(page);
  const mediaResponses = new Set();
  let httpMediaRequests = 0;
  const relayInputAcks = { ok: 0, failed: 0 };
  const requestedJpegMaxFps = [];
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string" || !payload.includes('"device_preview_stream_url_request"'))
        return;
      const request = JSON.parse(payload);
      if (
        request.type === "device_preview_stream_url_request" &&
        request.previewId === previewId &&
        request.profile?.format === "jpeg"
      ) {
        requestedJpegMaxFps.push(request.profile.maxFps ?? null);
      }
    });
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string" || !payload.includes('"device_preview_input_ack"')) return;
      const message = JSON.parse(payload);
      if (message.type === "device_preview_input_ack")
        relayInputAcks[message.success ? "ok" : "failed"]++;
    });
  });
  let mediaBytes = 0;
  await cdp.send("Network.enable");
  function isMediaUrl(value) {
    const endpoint = new URL(value);
    return (
      endpoint.origin === url.origin &&
      /^\/api\/device-preview-streams\/[A-Za-z0-9_-]+$/u.test(endpoint.pathname)
    );
  }
  cdp.on("Network.requestWillBeSent", ({ requestId, request }) => {
    mediaResponses.delete(requestId); // CDP reuses the ID across redirects.
    if (request.method === "GET" && isMediaUrl(request.url)) httpMediaRequests++;
  });
  cdp.on("Network.responseReceived", ({ requestId, response }) => {
    if (response.status === 200 && isMediaUrl(response.url)) mediaResponses.add(requestId);
  });
  cdp.on("Network.dataReceived", ({ requestId, dataLength }) => {
    if (mediaResponses.has(requestId)) mediaBytes += dataLength;
  });

  await page.addInitScript(
    ({ origin, token, route, directFps }) => {
      if (location.origin !== origin) return;
      if (token) localStorage.setItem("dev_anywhere_relayClientToken", token);
      const state = (window.previewBench = {
        draws: [],
        mediaChannels: [],
        directInputAcks: { ok: 0, failed: 0 },
        rtcBytes: 0,
        changes: [],
        sampleMarker: false,
        sourceFrameIds: null,
      });
      if (route === "relay") {
        Object.defineProperty(window, "RTCPeerConnection", {
          value: undefined,
          configurable: true,
        });
      } else {
        if (directFps !== null) {
          const send = WebSocket.prototype.send;
          WebSocket.prototype.send = function (data) {
            if (typeof data === "string" && data.includes('"device_preview_stream_url_request"')) {
              const msg = JSON.parse(data);
              if (
                msg.type === "device_preview_stream_url_request" &&
                msg.profile?.directMaxFps !== undefined
              ) {
                msg.profile.directMaxFps = Math.min(msg.profile.directMaxFps, directFps);
                state.requestedDirectFps = msg.profile.directMaxFps;
                data = JSON.stringify(msg);
              }
            }
            return send.call(this, data);
          };
        }
        const create = RTCPeerConnection.prototype.createDataChannel;
        RTCPeerConnection.prototype.createDataChannel = function (label, init) {
          const channel = create.call(this, label, init);
          if (label.startsWith("device-preview-input-v1:")) {
            channel.addEventListener("message", ({ data }) => {
              if (typeof data !== "string") return;
              const ack = JSON.parse(data);
              if (ack.type === "device_preview_input_ack")
                state.directInputAcks[ack.success ? "ok" : "failed"]++;
            });
          }
          if (label.startsWith("device-preview-v2:")) {
            state.mediaChannels.push(channel);
            channel.addEventListener("message", ({ data }) => {
              if (data instanceof ArrayBuffer) {
                state.rtcBytes += data.byteLength;
                window.__recordPreviewUdpBytes?.(this, data.byteLength);
              }
            });
          }
          return channel;
        };
      }
      const sample = document.createElement("canvas");
      sample.width = 3;
      sample.height = 1;
      const ctx = sample.getContext("2d", { willReadFrequently: true });
      const strip = document.createElement("canvas");
      strip.width = 12;
      strip.height = 128;
      const stripCtx = strip.getContext("2d", { willReadFrequently: true });
      stripCtx.imageSmoothingEnabled = false;
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      let markerY = null;
      function decodeBarcodeRow(pixels, row) {
        let code = 0;
        for (let i = row * 48; i < (row + 1) * 48; i += 4) {
          const r = pixels[i],
            g = pixels[i + 1],
            b = pixels[i + 2];
          const white = Math.min(r, g, b) > 190;
          if (!white && Math.max(r, g, b) > 65) return null;
          code = (code << 1) | Number(white);
        }
        return code >> 10 === 1 && (code & 3) === 2 ? (code >> 2) & 255 : null;
      }
      function readFrameId(source, width, height) {
        const left = (width * 68) / 360;
        const stripWidth = (width * 48) / 360;
        if (markerY !== null) {
          draw.call(stripCtx, source, left, markerY, stripWidth, 1, 0, 0, 12, 1);
          const id = decodeBarcodeRow(stripCtx.getImageData(0, 0, 12, 1).data, 0);
          if (id !== null) return id;
        }
        // Simulator and mobile browser chrome shift the chart vertically. Locate
        // two matching guard rows and sample their midpoint on subsequent frames.
        const top = height / 4;
        const band = height / 2;
        draw.call(stripCtx, source, left, top, stripWidth, band, 0, 0, 12, strip.height);
        const pixels = stripCtx.getImageData(0, 0, 12, strip.height).data;
        let previous = null;
        for (let row = 0; row < strip.height; row++) {
          const id = decodeBarcodeRow(pixels, row);
          if (id !== null && id === previous) {
            markerY = Math.floor(top + (row * band) / strip.height);
            return id;
          }
          previous = id;
        }
        markerY = null;
        return null;
      }
      function record(source) {
        const at = performance.now();
        state.draws.push(at);
        if (
          state.lossAt &&
          !state.recoveredAt &&
          document.querySelector('[data-slot="device-preview-page"]')?.dataset.streamTransport ===
            "relay"
        ) {
          state.recoveredAt = at;
        }
        const width = source.videoWidth || source.width;
        const height = source.videoHeight || source.height;
        if (state.sourceFrameIds) state.sourceFrameIds.push(readFrameId(source, width, height));
        if (!state.sampleMarker) return;
        for (let i = 0; i < 3; i++) {
          draw.call(ctx, source, (width * (i + 0.5)) / 3, height / 2, 1, 1, i, 0, 1, 1);
        }
        const p = ctx.getImageData(0, 0, 3, 1).data;
        if (!(p[0] > 180 && p[1] < 80 && p[2] > 180 && p[8] < 80 && p[9] > 180 && p[10] > 180))
          return;
        const color =
          p[4] > 180 && p[5] < 80 ? "red" : p[4] < 80 && p[5] > 180 ? "green" : undefined;
        if (color && color !== state.changes.at(-1)?.color) state.changes.push({ at, color });
      }
      CanvasRenderingContext2D.prototype.drawImage = function (...args) {
        const result = draw.apply(this, args);
        if (this.canvas.dataset.slot === "device-preview-canvas") record(this.canvas);
        return result;
      };
      document.addEventListener(
        "loadstart",
        ({ target }) => {
          if (
            !(target instanceof HTMLVideoElement) ||
            target.dataset.slot !== "device-preview-video" ||
            target.dataset.benchObserved
          )
            return;
          target.dataset.benchObserved = "1";
          const callback = () => {
            record(target);
            target.requestVideoFrameCallback(callback);
          };
          target.requestVideoFrameCallback(callback);
        },
        true,
      );
    },
    { origin: url.origin, token: process.env.PREVIEW_CLIENT_TOKEN, route, directFps },
  );

  await page.goto(url.origin, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page
    .locator(`[data-slot="proxy-item"][data-proxy-id="${proxyId}"]:visible`)
    .first()
    .click();
  const preview = page
    .locator(`[data-preview-id="${previewId}"] [data-slot="device-preview-row-open"]:visible`)
    .first();
  await preview.waitFor();
  if (mbps > 0 && !udpMode) {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: delayMs,
      downloadThroughput: mbps * 125_000,
      uploadThroughput: mbps * 125_000,
      connectionType: "cellular4g",
    });
  }
  await preview.evaluate((link) =>
    link.addEventListener(
      "click",
      () => {
        window.previewBench.opened = performance.now();
      },
      { once: true },
    ),
  );
  await preview.click();
  const firstFrameTimeoutMs = 12_000;
  try {
    await page.waitForFunction(() => window.previewBench.draws.length > 0, null, {
      timeout: firstFrameTimeoutMs,
    });
  } catch (error) {
    if (error.name === "TimeoutError") {
      console.log(
        JSON.stringify({
          route,
          networkEmulation,
          networkLimitMbps: mbps || null,
          firstFrameMs: null,
          firstFrameTimeoutMs,
          httpMediaRequests,
        }),
      );
    }
    throw error;
  }
  const root = page.locator('[data-slot="device-preview-page"]');
  await page.waitForFunction(
    (route) => {
      const el = document.querySelector('[data-slot="device-preview-page"]');
      return (
        el?.dataset.streamStatus === "streaming" &&
        (el.dataset.streamTransport ?? "relay") === route
      );
    },
    route,
    { timeout: 15_000 },
  );
  await sleep(750);
  if (
    directFps !== null &&
    (await page.evaluate(() => window.previewBench.requestedDirectFps)) !== directFps
  ) {
    throw new Error("The iOS client did not negotiate the requested direct frame rate");
  }
  const firstFrameMs = await page.evaluate(() =>
    Math.round(window.previewBench.draws[0] - window.previewBench.opened),
  );
  if (udp) await udp.startSample();
  const startingBytes = mediaBytes;
  const started = await page.evaluate((measure) => {
    if (measure) window.previewBench.sourceFrameIds = [];
    return {
      time: performance.now(),
      bytes: window.previewBench.rtcBytes,
      udpBytes: window.__previewUdpBytes?.(),
    };
  }, measureSourceFrames);
  await sleep(6_000);
  const end = await page.evaluate((since) => {
    const now = performance.now();
    const times = window.previewBench.draws.filter((at) => at >= since);
    const sourceFrameIds = window.previewBench.sourceFrameIds;
    window.previewBench.sourceFrameIds = null;
    window.previewBench.sampleMarker = true;
    const media = document.querySelector(
      '[data-slot="device-preview-video"]:not([hidden]), [data-slot="device-preview-canvas"]:not([hidden])',
    );
    const frameSize = media && {
      width: media.videoWidth || media.width,
      height: media.videoHeight || media.height,
    };
    return {
      times,
      now,
      frameSize,
      sourceFrameIds,
      bytes: window.previewBench.rtcBytes,
      udpBytes: window.__previewUdpBytes?.(),
    };
  }, started.time);
  const relayBytes = mediaBytes - startingBytes;
  const elapsed = end.now - started.time;
  let sourceFrameMetrics;
  if (measureSourceFrames) {
    const ids = end.sourceFrameIds;
    if (!ids.length || ids.includes(null) || ids.length !== end.times.length) {
      throw new Error(
        `Source-frame barcode unreadable on ${ids.filter((id) => id === null).length} of ${end.times.length} draws. Use the fixture URL with ?sourceFrames=1.`,
      );
    }
    // A repeated canvas submission keeps its original ID. The eight-bit source ID
    // wraps once per 8.53 seconds at 30 Hz, beyond our six-second window.
    if (elapsed >= (256 * 1000) / 30)
      throw new Error("Sampling exceeded the source-frame barcode period");
    const sourceFrames = new Set(ids).size;
    sourceFrameMetrics = {
      sourceFrames,
      sourceFramesPerSecond: +((sourceFrames * 1000) / elapsed).toFixed(1),
    };
  }
  const directBytes = end.bytes - started.bytes;
  const udpShaper = await udp?.finishSample(
    started.udpBytes,
    end.udpBytes,
    directBytes,
    relayBytes,
  );
  const gaps = end.times.slice(1).map((at, index) => at - end.times[index]);
  const percentile = (values, fraction) =>
    values.length
      ? Math.round(values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1])
      : null;
  // Refuse to send touches unless the colored markers identify our controlled scene.
  await page.waitForFunction(() => window.previewBench.changes.length > 0);
  if ((await root.getAttribute("data-control-mode")) !== "controller")
    throw new Error("The benchmark preview lease does not own input");
  const touch = await page.locator('[data-slot="device-preview-input-surface"]').boundingBox();
  const tapMs = [];
  for (let i = 0; i < 7; i++) {
    const next = await page.evaluate(() => {
      const state = window.previewBench;
      const surface = document.querySelector('[data-slot="device-preview-input-surface"]');
      surface.addEventListener(
        "pointerdown",
        () => {
          state.tap = performance.now();
        },
        { once: true, capture: true },
      );
      return state.changes.length;
    });
    await page.mouse.click(touch.x + touch.width / 2, touch.y + touch.height / 2);
    const found = await page
      .waitForFunction((n) => window.previewBench.changes.length > n, next, { timeout: 2300 })
      .then(
        () => true,
        () => false,
      );
    if (!found) {
      tapMs.push(null);
      break;
    } // A delayed toggle would contaminate the next sample.
    tapMs.push(
      await page.evaluate(
        (n) => Math.round(window.previewBench.changes[n].at - window.previewBench.tap),
        next,
      ),
    );
    await sleep(350);
  }
  let recoveryMs = null;
  if (route === "direct") {
    const lossAt = await page.evaluate(() => {
      const channels = window.previewBench.mediaChannels.filter((c) => c.readyState === "open");
      if (channels.length !== 1) throw new Error("Expected one active preview data channel");
      const at = performance.now();
      window.previewBench.lossAt = at;
      channels[0].close();
      return at;
    });
    await page.waitForFunction(() => window.previewBench.recoveredAt > 0);
    recoveryMs = await page.evaluate(
      (at) => Math.round(window.previewBench.recoveredAt - at),
      lossAt,
    );
  }
  const directInputAcks = await page.evaluate(() => window.previewBench.directInputAcks);
  console.log(
    JSON.stringify({
      route,
      networkEmulation,
      networkLimitMbps: mbps || null,
      directFps,
      requestedJpegMaxFps,
      ...(udpShaper && { udpShaper }),
      firstFrameMs,
      frameSize: end.frameSize,
      sampleDurationMs: Math.round(elapsed),
      drawsPerSecond: +((end.times.length * 1000) / elapsed).toFixed(1),
      ...sourceFrameMetrics,
      gapP95Ms: percentile(gaps, 0.95),
      gapMaxMs: percentile(gaps, 1),
      relayBytes,
      directBytes,
      tapMs,
      inputAcks: {
        ok: relayInputAcks.ok + directInputAcks.ok,
        failed: relayInputAcks.failed + directInputAcks.failed,
      },
      directInputAcks,
      relayInputAcks,
      tapMedianMs: percentile(tapMs.filter(Number.isFinite), 0.5),
      recoveryMs,
      httpMediaRequests,
      finalRoute:
        (await root.getAttribute("data-stream-transport")) ?? (mediaBytes > 0 ? "relay" : null),
    }),
  );
  if (
    !end.times.length ||
    tapMs.includes(null) ||
    (route === "relay" && !relayBytes) ||
    (route === "direct" && (!directBytes || relayBytes))
  )
    process.exitCode = 1;
} finally {
  udp?.close();
  await browser.close();
}
