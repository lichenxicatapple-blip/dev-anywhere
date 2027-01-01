import fs from "node:fs";
import os from "node:os";
import path from "path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type PreviewServer, type ViteDevServer } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const BROWSER_STATE_DUMP_ENDPOINT = "/__dev_anywhere_debug/browser-state-dumps";
const BROWSER_STATE_DUMP_LIMIT_BYTES = 20 * 1024 * 1024;
const VOICE_FIXTURE_ENDPOINT = "/__dev_anywhere_debug/voice-fixture";
const DEV_ROOT_CA_ENDPOINT = "/__dev_anywhere_debug/root-ca.pem";
// Keep Vite 6's targets, correcting Safari's destructuring support to 14.1.
// https://github.com/evanw/esbuild/issues/4436
const BROWSER_TARGETS = ["es2020", "edge88", "firefox78", "chrome87", "safari14.1"];

function normalizeRelayTarget(target: string | undefined): { http: string; ws: string } {
  const raw = (target || "http://localhost:3100").trim().replace(/\/$/, "");
  return {
    http: raw.replace(/^ws:/, "http:").replace(/^wss:/, "https:"),
    ws: raw.replace(/^http:/, "ws:").replace(/^https:/, "wss:"),
  };
}

const relayTarget = normalizeRelayTarget(process.env.DEV_ANYWHERE_WEB_RELAY_TARGET);

function loadHttpsConfig() {
  const keyPath = process.env.DEV_ANYWHERE_WEB_HTTPS_KEY;
  const certPath = process.env.DEV_ANYWHERE_WEB_HTTPS_CERT;
  if (!keyPath && !certPath) return undefined;
  if (!keyPath || !certPath) {
    throw new Error(
      "DEV_ANYWHERE_WEB_HTTPS_KEY and DEV_ANYWHERE_WEB_HTTPS_CERT must be set together",
    );
  }
  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };
}

const https = loadHttpsConfig();
// Relay compares Origin with the browser-facing scheme and Host, including
// the dev-server port. WebSocket upgrades use the same HTTP(S) cookie scope.
const relayOrigin = {
  changeOrigin: false,
  headers: { "x-forwarded-proto": https ? "https" : "http" },
};

function browserStateDumpPlugin(): Plugin {
  return {
    name: "dev-anywhere-browser-state-dump",
    configureServer(server) {
      server.middlewares.use(BROWSER_STATE_DUMP_ENDPOINT, (req, res, next) => {
        if (req.method !== "POST") {
          next();
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;
        let closed = false;
        const reply = (status: number, body: unknown) => {
          if (closed) return;
          closed = true;
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(body));
        };

        req.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > BROWSER_STATE_DUMP_LIMIT_BYTES) {
            reply(413, { ok: false, error: "browser state dump is too large" });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on("error", (error) => {
          reply(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        });
        req.on("end", () => {
          if (closed) return;
          const payload = Buffer.concat(chunks).toString("utf8");
          try {
            JSON.parse(payload);
          } catch {
            reply(400, { ok: false, error: "invalid JSON payload" });
            return;
          }

          const dir =
            process.env.DEV_ANYWHERE_BROWSER_DUMP_DIR ??
            path.join(os.tmpdir(), "dev-anywhere", "browser-state-dumps");
          fs.mkdirSync(dir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          const filePath = path.join(dir, `browser-state-${stamp}-${process.pid}.json`);
          fs.writeFileSync(filePath, payload);
          reply(200, { ok: true, path: filePath, bytes: Buffer.byteLength(payload) });
        });
      });
    },
  };
}

function devRootCaPlugin(): Plugin {
  return {
    name: "dev-anywhere-local-root-ca",
    configureServer(server) {
      server.middlewares.use(DEV_ROOT_CA_ENDPOINT, (req, res, next) => {
        if (req.method !== "GET") {
          next();
          return;
        }
        const caPath = process.env.DEV_ANYWHERE_WEB_HTTPS_CA;
        if (!caPath || /key\.pem$/iu.test(caPath) || !fs.existsSync(caPath)) {
          res.statusCode = 404;
          res.end("Local dev CA certificate not configured");
          return;
        }
        const pem = fs.readFileSync(caPath);
        if (pem.toString("utf8").includes("PRIVATE KEY")) {
          res.statusCode = 500;
          res.end("Refusing to serve a private key");
          return;
        }
        // Serve only the public CA certificate so phones can trust local HTTPS once.
        res.statusCode = 200;
        res.setHeader("content-type", "application/x-pem-file");
        res.setHeader("content-disposition", 'attachment; filename="dev-anywhere-local-ca.pem"');
        res.setHeader("cache-control", "no-store");
        res.end(pem);
      });
    },
  };
}

function voiceFixturePlugin(): Plugin {
  const registerMiddleware = (server: ViteDevServer | PreviewServer): void => {
    server.middlewares.use(VOICE_FIXTURE_ENDPOINT, (req, res, next) => {
      if (req.method !== "GET") {
        next();
        return;
      }
      const fixturePath =
        process.env.DEV_ANYWHERE_VOICE_FIXTURE ??
        path.resolve(__dirname, "../../artifacts/voice-pilot-uat/vp_test-16k.wav");
      if (!fs.existsSync(fixturePath)) {
        res.statusCode = 404;
        res.end("Voice fixture not found");
        return;
      }
      res.statusCode = 200;
      const extension = path.extname(fixturePath).toLowerCase();
      const contentType =
        extension === ".wav"
          ? "audio/wav"
          : extension === ".m4a" || extension === ".mp4"
            ? "audio/mp4"
            : "application/octet-stream";
      res.setHeader("content-type", contentType);
      res.setHeader("cache-control", "no-store");
      fs.createReadStream(fixturePath).pipe(res);
    });
  };

  return {
    name: "dev-anywhere-voice-fixture",
    configureServer: registerMiddleware,
    configurePreviewServer(server) {
      if (process.env.VITE_DEV_ANYWHERE_VOICE_FIXTURE === "1") {
        registerMiddleware(server);
      }
    },
  };
}

// Keep reusable code in cache when the application shell changes. Let Rollup
// include transitive dependencies, including the CJS helpers shared by libraries.
function manualChunks(id: string) {
  if (id.includes("commonjsHelpers")) return "interop";
  if (id.includes("/packages/shared/dist/")) return "protocol";
  if (id.includes("/node_modules/")) {
    if (id.includes("/@xterm/")) return "terminal";
    if (id.includes("/highlight.js/")) return "syntax";
    if (/\/(katex|rehype-katex|remark-math)\//.test(id)) return "math";
    if (id.includes("/zod/")) return "protocol";
    if (/\/(react|react-dom|scheduler|react-router|zustand)\//.test(id)) return "react";
    if (
      /\/(@radix-ui|lucide-react|tailwind-merge|sonner|react-zoom-pan-pinch|cmdk|@tanstack)\//.test(
        id,
      )
    )
      return "ui";
    if (/\/(react-markdown|remark-gfm|lowlight|rehype-highlight|hast-util-to-text)\//.test(id))
      return "markdown";
    return;
  }

  const file = id.split("/web/src/")[1];
  if (!file) return;
  // Only the lazy Git reader needs tree construction and diff alignment.
  if (file.startsWith("lib/source-control-")) return;
  if (file.startsWith("components/chat/remark-")) return "markdown";
  // Keep router-dependent controllers with the app. The voice session imports
  // the agent, which reaches every page through the Relay setup hook.
  if (
    [
      "lib/router.tsx",
      "lib/ansi-keys.ts",
      "lib/pty-input.ts",
      "voice/voice-pilot-agent.ts",
      "voice/voice-pilot-session.ts",
    ].includes(file)
  )
    return;
  if (file.startsWith("voice/")) return "voice";
  if (
    /^(lib|stores|components\/ui)\//.test(file) ||
    /^services\/(relay-client|preview-controller|device-preview-h264-player|websocket)/.test(
      file,
    ) ||
    /^components\/chat\/use-pty-(selection|touch)/.test(file)
  )
    return "runtime";
}

export default defineConfig({
  build: {
    target: BROWSER_TARGETS,
    rollupOptions: { output: { manualChunks } },
  },
  // The optional worker is not discovered by Vite's initial dependency scan.
  // Prebundle it at startup so the first HEIC preview does not reload the page.
  optimizeDeps: {
    include: ["heic-to/next"],
    esbuildOptions: { target: BROWSER_TARGETS },
  },
  plugins: [
    browserStateDumpPlugin(),
    devRootCaPlugin(),
    voiceFixturePlugin(),
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["brand-icon.svg"],
      manifest: {
        name: "DEV Anywhere",
        short_name: "DEV Anywhere",
        description: "本地 AI CLI 透明代理和远程镜像: 在浏览器中实时查看和接管本地开发会话",
        id: "/",
        start_url: "/",
        scope: "/",
        display: "standalone",
        orientation: "any",
        background_color: "#F6F7F8",
        theme_color: "#F6F7F8",
        lang: "zh-CN",
        categories: ["developer", "productivity"],
        icons: [
          { src: "pwa-64x64.png", sizes: "64x64", type: "image/png" },
          { src: "pwa-192x192.png", sizes: "192x192", type: "image/png" },
          { src: "pwa-512x512.png", sizes: "512x512", type: "image/png" },
          {
            src: "maskable-icon-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        globIgnores: ["**/heic-preview.worker-*.js"],
        importScripts: ["notification-sw.js", "direct-download-sw.js"],
        // Prefer fresh index.html from Relay when online so newly added routes
        // (such as #/pair/... or #/preview/...) never hit a stale precached app shell.
        navigateFallback: null,
        runtimeCaching: [
          {
            urlPattern: ({ request, url, sameOrigin }) =>
              sameOrigin &&
              request.mode === "navigate" &&
              !/^\/(?:proxy|client|voice)(?:\/|$|\?)/.test(url.pathname) &&
              !/^\/(?:fonts|api)\//.test(url.pathname) &&
              !/^\/(?:health|status)/.test(url.pathname),
            handler: "NetworkFirst",
            options: {
              cacheName: "dev-anywhere-pages",
              networkTimeoutSeconds: 3,
            },
          },
          // 字体走 runtime cache: 体积大, 变更少, 不预缓存免占包
          {
            urlPattern: ({ url, sameOrigin }) =>
              sameOrigin &&
              /^\/(?:fonts\/.*|assets\/KaTeX_[^/]+)\.(woff2|woff|ttf|otf|css)$/.test(url.pathname),
            handler: "CacheFirst",
            options: {
              cacheName: "dev-anywhere-fonts",
              expiration: { maxEntries: 40, maxAgeSeconds: 60 * 60 * 24 * 180 },
            },
          },
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    https,
    port: 5173,
    proxy: {
      "/client": {
        target: relayTarget.ws,
        ws: true,
        ...relayOrigin,
      },
      "/voice": {
        target: relayTarget.ws,
        ws: true,
        ...relayOrigin,
      },
      "/fonts": {
        target: relayTarget.http,
        changeOrigin: true,
      },
      "/health": {
        target: relayTarget.http,
        changeOrigin: true,
      },
      "/api": {
        target: relayTarget.http,
        ...relayOrigin,
      },
      "/auth": {
        target: relayTarget.http,
        changeOrigin: true,
      },
    },
  },
});
