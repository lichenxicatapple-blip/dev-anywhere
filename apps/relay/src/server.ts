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
import { AgentDelegation } from "./agent-delegation.js";
import { loadDelegationKey } from "./delegation-key.js";
import { handleProxyConnection } from "./handlers/proxy.js";
import { handleClientConnection } from "./handlers/client.js";
import { setupHeartbeat } from "./heartbeat.js";
import { createRelayChaos, type RelayChaosOptions } from "./chaos.js";
import { handleSpeaker, speakerSamples } from "./voice/speaker.js";
import { createVoiceConfigStore } from "./voice/config-store.js";
import { handleVoiceAsrConnection, type VoiceAsrClientFactory } from "./voice/asr-ws.js";
import { handleVoiceTtsConnection, type VoiceTtsClientFactory } from "./voice/tts-ws.js";
import { createBailianVoiceProvider } from "./voice/bailian-provider.js";
import type { VoiceCapabilitiesProvider } from "./voice/capabilities.js";
import type { VoiceConfigTester } from "./voice/config-test.js";
import { createVoiceProviderRegistry, type VoiceProviderRegistry } from "./voice/provider.js";
import { RemoteFileBridge } from "./remote-file-bridge.js";
import { mountWebApp } from "./web-app.js";
import { PtySnapshotRouteRegistry } from "./pty-snapshot-route-registry.js";
import { SessionHistoryRouteRegistry } from "./session-history-route-registry.js";
import { WebPreviewRouteRegistry } from "./web-preview-route-registry.js";
import { DevicePreviewBridge } from "./device-preview-bridge.js";

export interface RelayServerOptions {
  port?: number;
  heartbeatInterval?: number;
  // Maximum time a raw /proxy WebSocket may occupy resources before completing registration.
  // Primarily configurable for embedding and deterministic integration tests.
  proxyAdmissionTimeoutMs?: number;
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
  voiceApiKey?: string;
  voiceTtsBaseUrl?: string;
  voiceDefaults?: {
    region?: "cn" | "intl";
    asrModel?: string;
    ttsModel?: string;
    ttsVoice?: string;
  };
  voiceAsrClientFactory?: VoiceAsrClientFactory;
  voiceTtsClientFactory?: VoiceTtsClientFactory;
  voiceCapabilitiesProvider?: VoiceCapabilitiesProvider;
  voiceConfigTester?: VoiceConfigTester;
  voiceProviderRegistry?: VoiceProviderRegistry;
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
  const agentDelegation = new AgentDelegation(registry, loadDelegationKey(dataDir));
  const ptySnapshotRoutes = new PtySnapshotRouteRegistry();
  const sessionHistoryRoutes = new SessionHistoryRouteRegistry();
  const webPreviewRoutes = new WebPreviewRouteRegistry();
  const remoteFileBridge = new RemoteFileBridge({ registry, logger });
  const voiceConfigStore = createVoiceConfigStore({
    dataDir,
    defaults: options.voiceDefaults,
    environmentApiKey: options.voiceApiKey,
  });
  const voiceProviders =
    options.voiceProviderRegistry ??
    createVoiceProviderRegistry([
      createBailianVoiceProvider({
        dataDir,
        ttsBaseUrl: options.voiceTtsBaseUrl,
        asrClientFactory: options.voiceAsrClientFactory,
        ttsClientFactory: options.voiceTtsClientFactory,
        capabilitiesProvider: options.voiceCapabilitiesProvider,
        configTester: options.voiceConfigTester,
      }),
    ]);
  const relayChaos = chaos?.enabled ? createRelayChaos(chaos, logger) : undefined;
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
  const publishSpeaker = speakerSamples(app);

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
  app.put("/api/remote-uploads/:token", (req, res) =>
    remoteFileBridge.handleUploadHttpRequest(req, res),
  );
  app.post("/api/remote-uploads/:token", express.json({ limit: "72kb" }), (req, res) => {
    remoteFileBridge.handleFileNegotiation(req, res, "upload");
  });
  app.delete("/api/remote-uploads/:token", express.json({ limit: "1kb" }), (req, res) => {
    remoteFileBridge.handleFileNegotiation(req, res, "upload");
  });
  app.post("/api/remote-files/:token", express.json({ limit: "72kb" }), (req, res) => {
    remoteFileBridge.handleFileNegotiation(req, res, "download");
  });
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
  // Voice sockets intentionally do not negotiate permessage-deflate: audio is already compressed
  // or latency-sensitive, so deflating it only adds CPU and head-of-line delay.
  const voiceAsrWss = new WebSocketServer({ noServer: true });
  const voiceTtsWss = new WebSocketServer({ noServer: true });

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
        remoteFileBridge.openFileChannel(admission.proxyId, admission.socket, ws);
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

    if (
      pathname === "/client" ||
      pathname === "/voice/asr" ||
      pathname === "/voice/speaker" ||
      pathname === "/voice/tts"
    ) {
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
      if (pathname === "/client") {
        clientWss.handleUpgrade(request, socket, head, (ws) => {
          clientWss.emit("connection", ws, request);
        });
      } else if (pathname === "/voice/asr" || pathname === "/voice/speaker") {
        voiceAsrWss.handleUpgrade(request, socket, head, (ws) => {
          voiceAsrWss.emit("connection", ws, request);
        });
      } else {
        voiceTtsWss.handleUpgrade(request, socket, head, (ws) => {
          voiceTtsWss.emit("connection", ws, request);
        });
      }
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
      voiceProviders,
      remoteFileBridge,
      {
        userAgent: firstHeaderValue(request.headers["user-agent"]),
        remoteAddress: requestRemoteAddress(request),
      },
      options.clientAdmissionTimeoutMs,
    );
  });

  voiceAsrWss.on("connection", (ws, request) => {
    if (request.url?.split("?")[0] === "/voice/speaker") {
      const origin = request.headers.origin;
      const valid =
        origin &&
        /^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]{1,5})?$/.test(origin) &&
        origin === "https://" + request.headers.host;
      handleSpeaker(ws, valid ? origin : "", voiceConfigStore, voiceProviders, publishSpeaker);
      return;
    }
    handleVoiceAsrConnection(ws, voiceConfigStore, logger, voiceProviders);
  });

  voiceTtsWss.on("connection", (ws) => {
    handleVoiceTtsConnection(ws, voiceConfigStore, logger, voiceProviders);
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
  const fileStreamHeartbeat = setupHeartbeat(fileStreamWss, heartbeatInterval, {
    logger,
    peerType: "file-stream",
  });
  const voiceAsrHeartbeat = setupHeartbeat(voiceAsrWss, heartbeatInterval, {
    logger,
    peerType: "voice-asr",
  });
  const voiceTtsHeartbeat = setupHeartbeat(voiceTtsWss, heartbeatInterval, {
    logger,
    peerType: "voice-tts",
  });

  async function close(): Promise<void> {
    clearInterval(proxyHeartbeat);
    clearInterval(clientHeartbeat);
    clearInterval(devicePreviewStreamHeartbeat);
    clearInterval(fileStreamHeartbeat);
    clearInterval(voiceAsrHeartbeat);
    clearInterval(voiceTtsHeartbeat);
    webPreviewRoutes.dispose();
    devicePreviewBridge.dispose();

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
    for (const ws of voiceAsrWss.clients) {
      ws.terminate();
    }
    for (const ws of voiceTtsWss.clients) {
      ws.terminate();
    }

    await Promise.all([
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
        voiceAsrWss.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
      new Promise<void>((resolve, reject) => {
        voiceTtsWss.close((err) => {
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
