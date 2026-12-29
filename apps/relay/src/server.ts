import express from "express";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  E2EE_MAX_FRAME_BYTES,
  DEVICE_PREVIEW_FRAME_MAX_BYTES,
  RelayCloseCode,
} from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import { RelayRegistry } from "./registry.js";
import { healthRouter } from "./health.js";
import { SubagentBridge } from "./subagent-bridge.js";
import { AgentDelegation } from "./agent-delegation.js";
import { loadDelegationKey } from "./delegation-key.js";
import {
  DeviceAdmission,
  sameOrigin,
  secure,
  type AuthenticatedSocket,
} from "./identity/admission.js";
import { identityRouter } from "./identity/router.js";
import {
  broadcastProxyList,
  notifyClientsProxyOffline,
  handleProxyConnection,
} from "./handlers/proxy.js";
import { broadcastProxyRemoved, handleClientConnection } from "./handlers/client.js";
import { setupHeartbeat } from "./heartbeat.js";
import { createRelayChaos, type RelayChaosOptions } from "./chaos.js";
import { createVoiceConfigStore, type VoiceDefaults } from "./voice/config-store.js";
import { cleanupVoiceDiagnostics } from "./voice/voice-capture.js";
import { handleVoiceRealtimeConnection } from "./voice/realtime-ws.js";
import { createDoubaoVoiceProvider } from "./voice/provider.js";
import type { VoiceSocketFactory } from "./voice/volcengine-socket.js";
import type { VoiceConfigTester } from "./voice/config-test.js";
import { RemoteFileBridge } from "./remote-file-bridge.js";
import { mountWebApp } from "./web-app.js";
import { PtySnapshotRouteRegistry } from "./pty-snapshot-route-registry.js";
import { SessionHistoryRouteRegistry } from "./session-history-route-registry.js";
import { WebPreviewRouteRegistry } from "./web-preview-route-registry.js";
import { E2eeRelay } from "./e2ee.js";
import { RemoteDesktopBridge } from "./remote-desktop-bridge.js";
import { DevicePreviewBridge } from "./device-preview-bridge.js";
import { WebPreviewBridge } from "./web-preview-bridge.js";
import { PREVIEW_SOCKET_OPTIONS } from "./preview-transport.js";

export interface RelayServerOptions {
  port?: number;
  previewOrigins?: readonly string[];
  // Omit for an embedded server that calls previewServer.listen() itself.
  previewPort?: number;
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
  // Deprecated: non-empty values require device auth but cannot authenticate a Proxy.
  proxyToken?: string;
  // Bootstrap password for first-time browser enrollment only.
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
  previewServer?: Server;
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
  const { heartbeatInterval = 30000, logger, dataDir, clientToken, chaos } = options;
  const auth = new DeviceAdmission(options);
  const allowedOriginsSet =
    options.allowedOrigins && options.allowedOrigins.length > 0
      ? new Set(options.allowedOrigins)
      : null;
  const checkOrigin = (origin: string | undefined): boolean => {
    if (!allowedOriginsSet) return true;
    return typeof origin === "string" && allowedOriginsSet.has(origin);
  };
  if (!auth.required) {
    logger.warn("Device authentication is optional: use this mode only for local development");
  } else if (!clientToken) {
    logger.warn("Set RELAY_CLIENT_TOKEN to allow new browsers to enroll");
  }

  const registry = new RelayRegistry();
  const subagents = new SubagentBridge(registry, (ws: AuthenticatedSocket) => !!ws.authDeviceId);
  const agentDelegation = new AgentDelegation(registry, loadDelegationKey(dataDir), {
    required: auth.required,
    networkId: auth.store.networkId,
    device: (id) => auth.store.device(id),
  });
  const ptySnapshotRoutes = new PtySnapshotRouteRegistry();
  const sessionHistoryRoutes = new SessionHistoryRouteRegistry();
  const webPreviewRoutes = new WebPreviewRouteRegistry();
  const webPreviewBridge = new WebPreviewBridge(registry, auth, options.previewOrigins ?? []);
  const remoteFileBridge = new RemoteFileBridge({
    delegationFiles: agentDelegation.files,
    registry,
    logger,
    streamIdleTimeoutMs: options.fileStreamIdleTimeoutMs,
  });
  cleanupVoiceDiagnostics(dataDir);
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
  const desktop = new RemoteDesktopBridge(registry);
  const e2ee = new E2eeRelay(registry, auth, desktop);
  const devicePreviewBridge = new DevicePreviewBridge({
    registry,
    logger,
    chaos: relayChaos,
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

  const detachClient = new WeakMap<WebSocket, () => void>();

  function closeClients(deviceId: string, reason: string) {
    for (const server of [clientWss, voiceRealtimeWss]) {
      for (const ws of server.clients) {
        if ((ws as AuthenticatedSocket).authDeviceId !== deviceId) continue;
        detachClient.get(ws)?.();
        if (ws.readyState !== WebSocket.OPEN) continue;
        ws.send(JSON.stringify({ type: "relay_client_kicked", reason }));
        ws.close(RelayCloseCode.CLIENT_KICKED, reason);
      }
    }
  }

  function removeProxy(proxyId: string, preserveBindings: boolean) {
    const ws = registry.getProxy(proxyId);
    if (ws) {
      if (preserveBindings) notifyClientsProxyOffline(proxyId, registry, logger, relayChaos);
      desktop.disconnected(proxyId, ws);
      agentDelegation.disconnect(ws);
      subagents.disconnect(ws);
    }
    if (ws && preserveBindings) registry.transitionProxy(proxyId, "online", "offline");
    else registry.cleanupProxy(proxyId);
    ptySnapshotRoutes.clearProxy(proxyId);
    sessionHistoryRoutes.clearProxy(proxyId);
    webPreviewRoutes.clearProxy(proxyId);
    webPreviewBridge.disconnectProxy(proxyId);
    devicePreviewBridge.revokeProxy(proxyId);
    remoteFileBridge.revokeProxy(proxyId);
    remoteFileBridge.disconnectProxy(proxyId);
    if (!preserveBindings) broadcastProxyRemoved(proxyId, registry, relayChaos);
    broadcastProxyList(registry, relayChaos);
  }

  app.use(healthRouter(registry, auth));
  app.use(
    "/api",
    identityRouter(auth, {
      logger,
      clientToken,
      presence(device) {
        if (device.proxyId) {
          const proxy = registry.getProxy(device.proxyId) as AuthenticatedSocket | undefined;
          if (proxy?.authDeviceId !== device.deviceId || !registry.isProxyOnline(device.proxyId))
            return { online: false };
          return { online: true, version: registry.getProxyVersion(device.proxyId) };
        }
        const active = (ws: AuthenticatedSocket) =>
          ws.authDeviceId === device.deviceId && ws.readyState === WebSocket.OPEN;
        return { online: [...clientWss.clients, ...voiceRealtimeWss.clients].some(active) };
      },
      onApproved(proxyId) {
        // An open development Proxy can be paired while its PTYs keep running.
        const ws = registry.getProxy(proxyId) as AuthenticatedSocket | undefined;
        if (ws && !ws.authDeviceId) {
          ws.close(RelayCloseCode.PROXY_AUTH_REVOKED, "auth_revoked");
          removeProxy(proxyId, true);
        }
      },
      onRevoked(device, reason) {
        if (!device.proxyId) {
          webPreviewBridge.revokeClient(device.deviceId);
          remoteFileBridge.revokeClientDevice(device.deviceId);
          closeClients(device.deviceId, reason);
          return;
        }
        // Include upgrades which raced revocation but have not registered yet.
        for (const server of [proxyWss, devicePreviewStreamWss, webPreviewWss]) {
          for (const ws of server.clients) {
            if ((ws as AuthenticatedSocket).authDeviceId === device.deviceId) {
              ws.close(RelayCloseCode.PROXY_AUTH_REVOKED, "auth_revoked");
            }
          }
        }
        removeProxy(device.proxyId, false);
      },
    }),
  );
  webPreviewBridge.mount(app);
  app.get("/api/remote-files/:token", (req, res) => remoteFileBridge.handleHttpRequest(req, res));
  const handleUpload = remoteFileBridge.handleUploadHttpRequest.bind(remoteFileBridge);
  app.get("/api/remote-uploads/:token", handleUpload);
  app.put("/api/remote-uploads/:token", handleUpload);
  app.post("/api/remote-uploads/:token/finish", handleUpload);
  app.delete("/api/remote-uploads/:token", handleUpload);
  app.get("/api/remote-desktop-streams/:token", (req, res) => {
    const client = auth.client(req);
    if (!client) {
      res.set("Cache-Control", "no-store").sendStatus(401);
      return;
    }
    desktop.handleHttpRequest(req, res, client.deviceId);
  });
  app.get("/api/device-preview-streams/:token", (req, res) => {
    const client = auth.client(req);
    if (auth.required && !client) {
      res.set("Cache-Control", "no-store").status(401).json({ error: "device_session_required" });
      return;
    }
    devicePreviewBridge.handleHttpRequest(req, res, client?.deviceId);
  });
  const webAssetDir =
    options.webAssetDir === false ? undefined : (options.webAssetDir ?? PACKAGED_WEB_DIR);
  if (webAssetDir) {
    mountWebApp(app, { webAssetDir, logger });
  }

  // 使用 createServer 而非 app.listen，确保 WebSocket upgrade 可在同一端口上处理
  const httpServer = createServer(app);
  const previewServer = webPreviewBridge.server;
  const previewPort = options.previewPort;
  if (previewServer && previewPort !== undefined) {
    httpServer.once("listening", () => {
      if (previewServer.listening) return;
      const address = httpServer.address();
      previewServer.listen(
        previewPort,
        typeof address === "object" && address ? address.address : undefined,
      );
    });
  }

  const proxyWss = new WebSocketServer({
    noServer: true,
    maxPayload: E2EE_MAX_FRAME_BYTES,
    perMessageDeflate: DATA_CHANNEL_COMPRESSION,
  });
  const clientWss = new WebSocketServer({
    noServer: true,
    maxPayload: E2EE_MAX_FRAME_BYTES,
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
  const webPreviewWss = new WebSocketServer({ noServer: true, ...PREVIEW_SOCKET_OPTIONS });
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
    socket.on("error", () => socket.destroy());
    const url = new URL(request.url ?? "/", "http://localhost");
    const { pathname } = url;
    const origin = request.headers.origin;

    // Browser origins are allowlisted in addition to mandatory same-origin
    // cookie checks. Native Proxy sockets use their one-use credentials.
    const proxyPath = pathname === "/proxy" || pathname.startsWith("/proxy-");
    if ((!proxyPath || origin !== undefined) && !checkOrigin(origin)) {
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

    if (pathname === "/proxy" || pathname === "/proxy-stream" || pathname === "/proxy-preview") {
      const ticket = firstHeaderValue(request.headers["x-proxy-ticket"]);
      const grant = ticket ? auth.takeTicket(ticket, pathname !== "/proxy") : undefined;
      if (
        (!grant && (auth.required || ticket !== undefined)) ||
        (grant &&
          pathname === "/proxy-preview" &&
          !webPreviewBridge.isCurrent(grant.proxyId, grant.streamConnectionId!))
      ) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        return;
      }
      const targetWss =
        pathname === "/proxy"
          ? proxyWss
          : pathname === "/proxy-preview"
            ? webPreviewWss
            : devicePreviewStreamWss;
      targetWss.handleUpgrade(request, socket, head, (ws) => {
        if (grant)
          Object.assign(ws, {
            authDeviceId: grant.deviceId,
            authEpoch: grant.authEpoch,
            authProxyId: grant.proxyId,
            authStreamConnectionId: grant.streamConnectionId,
          });
        targetWss.emit("connection", ws, request);
      });
      return;
    }

    if (pathname === "/client" || pathname === "/voice/realtime" || pathname === "/voice/asr") {
      const client = auth.client(request);
      if (auth.required && !client) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        return;
      }
      if (client && !sameOrigin(request)) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      const targetWss = pathname === "/client" ? clientWss : voiceRealtimeWss;
      targetWss.handleUpgrade(request, socket, head, (ws) => {
        if (client) {
          auth.store.touch(client.deviceId);
          Object.assign(ws, { authDeviceId: client.deviceId, authEpoch: client.authEpoch });
        }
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
      (proxyId) => auth.admitProxy(ws, proxyId),
      e2ee,
      webPreviewBridge,
    );
  });

  webPreviewWss.on("connection", (ws) => webPreviewBridge.connect(ws));

  devicePreviewStreamWss.on("connection", (ws) => {
    devicePreviewBridge.handleStreamTransportConnection(ws, (id, connectionId) =>
      auth.admitProxy(ws, id, connectionId),
    );
  });

  clientWss.on("connection", (ws, request) => {
    detachClient.set(
      ws,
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
        auth.required && secure(request),
        e2ee,
      ),
    );
  });

  voiceRealtimeWss.on("connection", (ws) => {
    detachClient.set(
      ws,
      handleVoiceRealtimeConnection(ws, voiceConfigStore, logger, voiceProvider, dataDir),
    );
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
  const webPreviewHeartbeat = setupHeartbeat(webPreviewWss, heartbeatInterval, {
    logger,
    peerType: "web-preview",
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
    clearInterval(webPreviewHeartbeat);
    clearInterval(fileStreamHeartbeat);
    clearInterval(voiceHeartbeat);
    webPreviewRoutes.dispose();
    const previewClosed = webPreviewBridge.dispose();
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
    for (const ws of webPreviewWss.clients) ws.terminate();
    for (const ws of fileStreamWss.clients) {
      ws.terminate();
    }
    for (const ws of voiceRealtimeWss.clients) {
      ws.terminate();
    }

    await Promise.all([
      previewClosed,
      new Promise<void>((resolve, reject) => {
        webPreviewWss.close((err) => (err ? reject(err) : resolve()));
      }),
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
    auth.close();
  }

  return { httpServer, previewServer, registry, close };
}
