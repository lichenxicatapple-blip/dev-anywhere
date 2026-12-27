import express from "express";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { DEVICE_PREVIEW_FRAME_MAX_BYTES } from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import { RelayRegistry } from "./registry.js";
import { healthRouter } from "./health.js";
import { SubagentBridge } from "./subagent-bridge.js";
import { AgentDelegation } from "./agent-delegation.js";
import { loadDelegationKey } from "./delegation-key.js";
import { handleProxyConnection } from "./handlers/proxy.js";
import { handleClientConnection } from "./handlers/client.js";
import { setupHeartbeat } from "./heartbeat.js";
import { createRelayChaos, type RelayChaosOptions } from "./chaos.js";
import { createVoiceConfigStore, type VoiceDefaults } from "./voice/config-store.js";
import { handleVoiceRealtimeConnection } from "./voice/realtime-ws.js";
import { createDoubaoVoiceProvider } from "./voice/provider.js";
import type { VoiceSocketFactory } from "./voice/volcengine-socket.js";
import type { VoiceConfigTester } from "./voice/config-test.js";
import { RemoteFileBridge } from "./remote-file-bridge.js";
import { mountWebApp } from "./web-app.js";
import { PtySnapshotRouteRegistry } from "./pty-snapshot-route-registry.js";
import { SessionHistoryRouteRegistry } from "./session-history-route-registry.js";
import { WebPreviewRouteRegistry } from "./web-preview-route-registry.js";
import { RemoteDesktopBridge } from "./remote-desktop-bridge.js";
import { DevicePreviewBridge } from "./device-preview-bridge.js";

export interface RelayServerOptions {
  port?: number;
  heartbeatInterval?: number;
  // Maximum time a raw /proxy WebSocket may occupy resources before completing registration.
  // Primarily configurable for embedding and deterministic integration tests.
  proxyAdmissionTimeoutMs?: number;
  // Only counts time waiting for upstream file data, not downstream socket backpressure.
  fileStreamIdleTimeoutMs?: number;
  // Maximum time a raw /client WebSocket may occupy resources before completing registration.
  // Primarily configurable for embedding and deterministic integration tests.
  clientAdmissionTimeoutMs?: number;
  logger: Logger;
  dataDir?: string;
  // proxy 注册预共享 token; 不传 / 空串则关闭鉴权 (开发默认)
  proxyToken?: string;
  // client 连接预共享 token; 不传 / 空串则关闭鉴权 (开发默认)
  clientToken?: string;
  // ws upgrade 时校验的 Origin 列表 (匹配 request.headers.origin)。空数组 / undefined 不
  // 校验, 向后兼容现有部署 (本地 dev 跨端口 / Capacitor 等)。设置后只放白名单, 阻挡
  // CSWSH——攻击者站点诱导用户浏览器直接发 ws upgrade 到 relay 时, 没有合法 Origin。
  allowedOrigins?: readonly string[];
  chaos?: RelayChaosOptions;
  fontAssetDir?: string;
  webAssetDir?: string | false;
  voiceAppId?: string;
  voiceAccessToken?: string;
  voiceOpenApiAccessKeyId?: string;
  voiceOpenApiSecretKey?: string;
  voiceDefaults?: VoiceDefaults;
  voiceSocketFactory?: VoiceSocketFactory;
  voiceConfigTester?: VoiceConfigTester;
  voiceFetchImpl?: typeof fetch;
}

export interface RelayServer {
  httpServer: Server;
  registry: RelayRegistry;
  close: () => Promise<void>;
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGED_FONTS_DIR = resolve(MODULE_DIR, "../assets/fonts");
const PACKAGED_WEB_DIR = resolve(MODULE_DIR, "../assets/web");
const DATA_CHANNEL_MAX_PAYLOAD_BYTES = 10 * 1024 * 1024;
const DATA_CHANNEL_COMPRESSION = {
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
  threshold: 32 * 1024,
  concurrencyLimit: 4,
  zlibDeflateOptions: {
    level: 3,
    memLevel: 7,
  },
} as const;

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function requestRemoteAddress(request: IncomingMessage): string | undefined {
  const forwardedFor = firstHeaderValue(request.headers["x-forwarded-for"]);
  const firstForwarded = forwardedFor?.split(",")[0]?.trim();
  return firstForwarded || request.socket.remoteAddress;
}

// 创建中转服务器，Express HTTP + ws WebSocket 双端点
export function createRelayServer(options: RelayServerOptions): RelayServer {
  const { heartbeatInterval = 30000, logger, dataDir, proxyToken, clientToken, chaos } = options;
  const proxyTokenRequired = typeof proxyToken === "string" && proxyToken.length > 0;
  const clientTokenRequired = typeof clientToken === "string" && clientToken.length > 0;
  const allowedOriginsSet =
    options.allowedOrigins && options.allowedOrigins.length > 0
      ? new Set(options.allowedOrigins)
      : null;
  const checkOrigin = (origin: string | undefined): boolean => {
    if (!allowedOriginsSet) return true;
    return typeof origin === "string" && allowedOriginsSet.has(origin);
  };
  if (!proxyTokenRequired) {
    logger.warn(
      "proxy auth token not set, /proxy endpoint is open — ok for dev, not for public relay",
    );
  }
  if (!clientTokenRequired) {
    logger.warn(
      "client auth token not set, /client endpoint is open — ok for dev, not for public relay",
    );
  }

  const registry = new RelayRegistry();
  const subagents = new SubagentBridge(registry, proxyTokenRequired && clientTokenRequired);
  const agentDelegation = new AgentDelegation(registry, loadDelegationKey(dataDir));
  const ptySnapshotRoutes = new PtySnapshotRouteRegistry();
  const sessionHistoryRoutes = new SessionHistoryRouteRegistry();
  const webPreviewRoutes = new WebPreviewRouteRegistry();
  const remoteFileBridge = new RemoteFileBridge({
    delegationFiles: agentDelegation.files,
    registry,
    logger,
    streamIdleTimeoutMs: options.fileStreamIdleTimeoutMs,
  });
  const voiceConfigStore = createVoiceConfigStore({
    dataDir,
    defaults: options.voiceDefaults,
    environmentAppId: options.voiceAppId,
    environmentAccessToken: options.voiceAccessToken,
    environmentOpenApiAccessKeyId: options.voiceOpenApiAccessKeyId,
    environmentOpenApiSecretKey: options.voiceOpenApiSecretKey,
  });
  const voiceProvider = createDoubaoVoiceProvider({
    socketFactory: options.voiceSocketFactory,
    configTester: options.voiceConfigTester,
    fetchImpl: options.voiceFetchImpl,
  });
  const relayChaos = chaos?.enabled ? createRelayChaos(chaos, logger) : undefined;
  const desktop = new RemoteDesktopBridge(registry, clientToken);
  const devicePreviewBridge = new DevicePreviewBridge({
    registry,
    logger,
    chaos: relayChaos,
    clientTokenRequired,
    validateClientToken: (token) => token === clientToken,
  });
  if (chaos?.enabled) {
    logger.warn(
      {
        delayMs: chaos.delayMs,
        duplicate: chaos.duplicate,
        reorder: chaos.reorder,
        types: chaos.types ? [...chaos.types] : "all",
      },
      "Relay chaos mode enabled",
    );
  }
  const app = express();
  app.disable("x-powered-by");

  // 字体优先读持久化目录；Docker 镜像再回退到随包内置字体，避免空 volume 让 Web 字体 404。
  const fontsDir = dataDir ? `${dataDir}/fonts` : `${homedir()}/.dev-anywhere/relay-data/fonts`;
  const fontAssetDir = options.fontAssetDir ?? PACKAGED_FONTS_DIR;
  app.use(
    "/fonts",
    (req, res, next) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      next();
    },
    express.static(fontsDir, {
      maxAge: "30d",
      immutable: true,
    }),
  );
  if (existsSync(fontAssetDir)) {
    app.use(
      "/fonts",
      express.static(fontAssetDir, {
        maxAge: "30d",
        immutable: true,
      }),
    );
  }

  app.use(
    healthRouter(registry, {
      proxyTokenRequired,
      clientTokenRequired,
      validateClientToken: (token) => token === clientToken,
      validateProxyToken: (token) => token === proxyToken,
      getClientToken: () => clientToken ?? null,
    }),
  );
  app.get("/api/remote-files/:token", (req, res) => remoteFileBridge.handleHttpRequest(req, res));
  const handleUpload = remoteFileBridge.handleUploadHttpRequest.bind(remoteFileBridge);
  app.get("/api/remote-uploads/:token", handleUpload);
  app.put("/api/remote-uploads/:token", handleUpload);
  app.post("/api/remote-uploads/:token/finish", handleUpload);
  app.delete("/api/remote-uploads/:token", handleUpload);
  app.get("/api/remote-desktop-streams/:token", (req, res) => desktop.handleHttpRequest(req, res));
  app.get("/api/device-preview-streams/:token", (req, res) => {
    devicePreviewBridge.handleHttpRequest(req, res);
  });
  const webAssetDir =
    options.webAssetDir === false ? undefined : (options.webAssetDir ?? PACKAGED_WEB_DIR);
  if (webAssetDir) {
    mountWebApp(app, { webAssetDir, logger });
  }

  // 使用 createServer 而非 app.listen，确保 WebSocket upgrade 可在同一端口上处理
  const httpServer = createServer(app);

  const proxyWss = new WebSocketServer({
    noServer: true,
    maxPayload: DATA_CHANNEL_MAX_PAYLOAD_BYTES,
    perMessageDeflate: DATA_CHANNEL_COMPRESSION,
  });
  const clientWss = new WebSocketServer({
    noServer: true,
    maxPayload: DATA_CHANNEL_MAX_PAYLOAD_BYTES,
    perMessageDeflate: DATA_CHANNEL_COMPRESSION,
  });
  // JPEG frames use a dedicated, non-compressed socket so large bursts cannot head-of-line block
  // PTY/control traffic on the Proxy's main WebSocket.
  const desktopWss = new WebSocketServer({
    noServer: true,
    maxPayload: DEVICE_PREVIEW_FRAME_MAX_BYTES + 512,
    perMessageDeflate: false,
  });
  const devicePreviewStreamWss = new WebSocketServer({
    noServer: true,
    maxPayload: DEVICE_PREVIEW_FRAME_MAX_BYTES + 512,
    perMessageDeflate: false,
  });
  const fileStreamWss = new WebSocketServer({
    noServer: true,
    maxPayload: DATA_CHANNEL_MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
  });
  const voiceRealtimeWss = new WebSocketServer({
    noServer: true,
    maxPayload: DATA_CHANNEL_MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
  });

  httpServer.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const { pathname } = url;
    const origin = request.headers.origin;

    if (!checkOrigin(origin)) {
      logger.warn(
        { ip: request.socket.remoteAddress, origin: origin ?? "(missing)", pathname },
        "rejected upgrade: origin not in allowedOrigins",
      );
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    if (pathname === "/proxy-desktop") {
      const accept = desktop.takeTicket(
        firstHeaderValue(request.headers["x-desktop-ticket"]) ?? "",
      );
      if (!accept) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      desktopWss.handleUpgrade(request, socket, head, (ws) => {
        desktopWss.emit("connection", ws, request);
        accept(ws);
      });
      return;
    }
    if (pathname === "/proxy-files") {
      const admission = remoteFileBridge.takeFileChannelTicket(
        url.searchParams.get("ticket") ?? "",
      );
      if (!admission) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      fileStreamWss.handleUpgrade(request, socket, head, (ws) => {
        Object.assign(ws, { proxyId: admission.proxyId });
        remoteFileBridge.openFileChannel(
          admission.proxyId,
          admission.socket,
          ws,
          admission.generation,
        );
        fileStreamWss.emit("connection", ws, request);
      });
      return;
    }

    if (pathname === "/proxy" || pathname === "/proxy-stream") {
      if (proxyTokenRequired) {
        const token = url.searchParams.get("token");
        if (token !== proxyToken) {
          logger.warn(
            { ip: request.socket.remoteAddress, pathname },
            "rejected Proxy-side upgrade: invalid token",
          );
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
      }
      const targetWss = pathname === "/proxy" ? proxyWss : devicePreviewStreamWss;
      targetWss.handleUpgrade(request, socket, head, (ws) => {
        targetWss.emit("connection", ws, request);
      });
      return;
    }

    if (pathname === "/client" || pathname === "/voice/realtime" || pathname === "/voice/asr") {
      if (clientTokenRequired) {
        const token = url.searchParams.get("token");
        if (token !== clientToken) {
          logger.warn(
            { ip: request.socket.remoteAddress, pathname },
            "rejected client-side upgrade: invalid token",
          );
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
      }
      // Existing Nginx installations may only forward the /voice/asr upgrade.
      const targetWss = pathname === "/client" ? clientWss : voiceRealtimeWss;
      targetWss.handleUpgrade(request, socket, head, (ws) => {
        targetWss.emit("connection", ws, request);
      });
      return;
    }

    socket.destroy();
  });

  proxyWss.on("connection", (ws) => {
    handleProxyConnection(
      ws,
      registry,
      logger,
      ptySnapshotRoutes,
      sessionHistoryRoutes,
      webPreviewRoutes,
      devicePreviewBridge,
      relayChaos,
      remoteFileBridge,
      options.proxyAdmissionTimeoutMs,
      agentDelegation,
      desktop,
      subagents,
    );
  });

  devicePreviewStreamWss.on("connection", (ws) => {
    devicePreviewBridge.handleStreamTransportConnection(ws);
  });

  clientWss.on("connection", (ws, request) => {
    handleClientConnection(
      ws,
      registry,
      logger,
      ptySnapshotRoutes,
      sessionHistoryRoutes,
      webPreviewRoutes,
      devicePreviewBridge,
      relayChaos,
      voiceConfigStore,
      voiceProvider,
      remoteFileBridge,
      {
        userAgent: firstHeaderValue(request.headers["user-agent"]),
        remoteAddress: requestRemoteAddress(request),
      },
      options.clientAdmissionTimeoutMs,
      desktop,
      proxyTokenRequired &&
        clientTokenRequired &&
        !!request.headers.origin?.startsWith("https://") &&
        (allowedOriginsSet?.has(request.headers.origin) ??
          request.headers.origin === "https://" + request.headers.host),
    );
  });

  voiceRealtimeWss.on("connection", (ws) => {
    handleVoiceRealtimeConnection(ws, voiceConfigStore, logger, voiceProvider, dataDir);
  });

  const proxyHeartbeat = setupHeartbeat(proxyWss, heartbeatInterval, {
    logger,
    peerType: "proxy",
    describePeer: (ws) => ({ proxyId: (ws as { proxyId?: string }).proxyId }),
  });
  const clientHeartbeat = setupHeartbeat(clientWss, heartbeatInterval, {
    logger,
    peerType: "client",
    describePeer: (ws) => ({
      clientId: (ws as { clientId?: string }).clientId,
      boundProxyId: (ws as { boundProxyId?: string }).boundProxyId,
    }),
  });
  const devicePreviewStreamHeartbeat = setupHeartbeat(devicePreviewStreamWss, heartbeatInterval, {
    logger,
    peerType: "device-preview-stream",
    describePeer: (ws) => ({
      proxyId: (ws as { devicePreviewProxyId?: string }).devicePreviewProxyId,
    }),
  });
  const desktopHeartbeat = setupHeartbeat(desktopWss, heartbeatInterval, {
    logger,
    peerType: "desktop-stream",
  });
  const fileStreamHeartbeat = setupHeartbeat(fileStreamWss, heartbeatInterval, {
    logger,
    peerType: "file-stream",
    describePeer: (ws) => ({ proxyId: (ws as { proxyId?: string }).proxyId }),
  });
  const voiceHeartbeat = setupHeartbeat(voiceRealtimeWss, heartbeatInterval, {
    logger,
    peerType: "voice-realtime",
  });

  async function close(): Promise<void> {
    clearInterval(proxyHeartbeat);
    clearInterval(clientHeartbeat);
    clearInterval(devicePreviewStreamHeartbeat);
    clearInterval(fileStreamHeartbeat);
    clearInterval(voiceHeartbeat);
    webPreviewRoutes.dispose();
    devicePreviewBridge.dispose();
    clearInterval(desktopHeartbeat);
    desktop.dispose();
    for (const ws of desktopWss.clients) ws.terminate();

    for (const ws of proxyWss.clients) {
      ws.terminate();
    }
    for (const ws of clientWss.clients) {
      ws.terminate();
    }
    for (const ws of devicePreviewStreamWss.clients) {
      ws.terminate();
    }
    for (const ws of fileStreamWss.clients) {
      ws.terminate();
    }
    for (const ws of voiceRealtimeWss.clients) {
      ws.terminate();
    }

    await Promise.all([
      new Promise<void>((resolve, reject) => {
        desktopWss.close((err) => (err ? reject(err) : resolve()));
      }),
      new Promise<void>((resolve, reject) => {
        proxyWss.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
      new Promise<void>((resolve, reject) => {
        clientWss.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
      new Promise<void>((resolve, reject) => {
        devicePreviewStreamWss.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
      new Promise<void>((resolve, reject) => {
        fileStreamWss.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
      new Promise<void>((resolve, reject) => {
        voiceRealtimeWss.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
    ]);

    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  return { httpServer, registry, close };
}
