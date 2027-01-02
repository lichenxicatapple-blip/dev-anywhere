import "./node-runtime-guard.js";
import { createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { serializeControl } from "@dev-anywhere/shared";
import { flushLogger } from "@dev-anywhere/shared/logger";
import { serviceLogger } from "./common/logger.js";
import { startMacKeepAwake } from "./common/macos-keep-awake.js";
import { Subagents } from "./serve/subagents.js";
import { subagentPath } from "./serve/subagent-journal.js";
import { terminateSessionByOwnership } from "./serve/session-termination.js";
import { SessionManager } from "./serve/session-manager.js";
import { RelayConnection } from "./serve/relay-connection.js";
import {
  ATTACH_SOCK_PATH,
  SOCK_PATH,
  PID_PATH,
  SERVICE_CONTROL_PATH,
  STOPPED_PATH,
  SESSIONS_PATH,
  SESSION_LAYOUT_PATH,
  PENDING_PTY_DELEGATIONS_PATH,
  DATA_DIR,
  SESSION_RUNTIME_IPC_VERSION_PATH,
  HISTORY_METADATA_PATH,
  PROXY_ID_PATH,
  PROFILE_NAME,
  ensureProfileWorkspace,
  sessionPaths,
} from "./common/paths.js";
import { agentCliField, buildProviderEnv, loadConfig } from "./common/config.js";
import {
  serializeIpc,
  TERMINAL_IPC_PROTOCOL_VERSION,
  WORKER_IPC_PROTOCOL_VERSION,
} from "./ipc/ipc-protocol.js";
import {
  readSessionRuntimeIpcVersions,
  sessionRuntimeIpcVersionMatches,
  writeSessionRuntimeIpcVersions,
} from "./common/session-runtime-ipc-version.js";
import { createControlMessageHandlers } from "./serve/handlers/control-messages.js";
import { WorkerRegistry } from "./serve/worker-registry.js";
import { RelayRouter } from "./serve/relay-router.js";
import { JsonObserver } from "./serve/json-observer.js";
import { PermissionBroker } from "./serve/permission-broker.js";
import { PtyDelegationQueue } from "./serve/pty-delegation-queue.js";
import { HookEventRouter } from "./serve/hook-event-router.js";
import { AgentStatusRegistry } from "./serve/agent-status-registry.js";
import { TerminalWorkerSpawner } from "./serve/terminal-worker-spawner.js";
import { broadcastSessionList, broadcastSessionSync } from "./serve/session-broadcast.js";
import { createEventBridge } from "./serve/event-bridge.js";
import { claimServiceRuntime, getProxyName } from "./serve/service-files.js";
import { AttachHub, startAttachServer } from "./serve/attach-server.js";
import { handleTerminalConnection } from "./serve/terminal-ipc.js";
import { createTerminalIpcAdmissionController } from "./serve/terminal-ipc-admission.js";
import { createProviderHookRuntime } from "./serve/provider-hook-runtime.js";
import { cleanupClosedSubagentHistory } from "./serve/history/cleanup.js";
import { RemoteDesktopManager } from "./serve/remote-desktop/manager.js";
import { createDesktopAdapter } from "./serve/remote-desktop/platform.js";
import { createServeShutdown } from "./serve/shutdown.js";
import { closeAcpHistoryClients } from "./serve/history/acp.js";
import { FileUploadReceiver } from "./serve/file-upload-receiver.js";
import { recoverInterruptedUploads } from "./serve/upload-storage.js";
import { AgentDelegation } from "./serve/agent-delegation.js";
import { DelegationReplies } from "./serve/delegation-replies.js";
import { loadDelegationKey } from "./common/delegation-identity.js";
import { DirectFileTransfers } from "./serve/direct-file-transfer.js";
import { RelayFileChannel } from "./serve/relay-file-channel.js";
import { TerminalSubscriptionBacklog } from "./serve/terminal-subscription-backlog.js";
import type { ProviderId } from "./providers/types.js";
import { createRelayAutoUpdater } from "./auto-update.js";
import { createRelayUpgradeBootstrapMonitor } from "./relay-upgrade-bootstrap.js";
import { selectHighestStableVersion } from "./common/stable-version.js";
import { PROXY_VERSION } from "./version.js";
import { PreviewWorkerClient } from "./serve/preview/preview-worker-client.js";
import { startServiceControl } from "./common/service-control.js";
import {
  removeLocalIpcEndpoint,
  setLocalIpcEndpointPermissions,
} from "./common/local-ipc-endpoint.js";

function resolveInterruptedApprovals(
  permissionBroker: PermissionBroker,
  hookEventRouter: HookEventRouter,
  relay: RelayConnection,
  sessionId: string,
): void {
  const approvals = permissionBroker.listSession(sessionId);
  if (approvals.length === 0) return;

  const message = "Permission request was interrupted in the PTY.";
  for (const approval of approvals) {
    if (!permissionBroker.resolve(approval.requestId, { behavior: "deny", message })) continue;
    hookEventRouter.onPermissionResolved(
      approval.sessionId,
      approval.provider,
      approval.requestId,
      "deny",
      { toolName: approval.toolName, toolInput: approval.input },
    );
    relay.sendRaw(
      serializeControl({
        type: "permission_decision_result",
        sessionId: approval.sessionId,
        requestId: approval.requestId,
        outcome: "deny",
        delivered: true,
        message,
      }),
    );
  }
  serviceLogger.info(
    { sessionId, count: approvals.length },
    "Pending approvals cleared after PTY interruption",
  );
}

export interface ServiceOptions {
  relayUrl?: string;
  relayName?: string;
}

function parseServiceOptions(argv: readonly string[]): ServiceOptions {
  const options: ServiceOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--relay") {
      const relayName = argv[i + 1];
      if (!relayName || relayName.startsWith("-")) {
        throw new Error("Missing value for --relay");
      }
      options.relayName = relayName;
      i++;
      continue;
    }
    if (arg.startsWith("--relay=")) {
      const relayName = arg.slice("--relay=".length);
      if (!relayName) throw new Error("Missing value for --relay");
      options.relayName = relayName;
      continue;
    }
  }
  return options;
}

export async function startService(options?: ServiceOptions): Promise<void> {
  ensureProfileWorkspace();
  await claimServiceRuntime();
  const delegationKey = loadDelegationKey();
  const delegationReplies = new DelegationReplies(
    delegationKey,
    join(dirname(SESSIONS_PATH), "delegation-replies"),
  );
  delegationReplies.importLegacy(DATA_DIR);
  await recoverInterruptedUploads();
  const instanceId = randomUUID();

  const permissionBroker = new PermissionBroker((sessionId) => {
    const waiting = permissionBroker.listSession(sessionId).length > 0;
    sessionManager.subagents?.changed(sessionId);
    if (!waiting) ptyDelegations.onApprovalChange(sessionId);
    const socket = terminalSockets.get(sessionId);
    if (socket?.writable) {
      socket.write(
        serializeIpc({
          type: "pty_approval_context",
          sessionId,
          waiting,
        }),
      );
    }
  });
  const agentStatusRegistry = new AgentStatusRegistry();
  let cleanupHookContext: (sessionId: string, preserveCredentials?: boolean) => void = () => {};
  // SessionManager 在构造期会清理磁盘中的失效记录；此时 relay/control runtime 尚未建立。
  // runtime 就绪后再接入统一清理出口，让手动终止、worker 退出、reaper 和 PTY 关闭
  // 都通过同一条 onSessionRemoved 生命周期完成资源回收与 session_list 广播。
  let cleanupRemovedSessionRuntime: (sessionId: string, exitCode?: number) => void = () => {};
  const currentSessionRuntimeIpcVersions = {
    terminal: TERMINAL_IPC_PROTOCOL_VERSION,
    worker: WORKER_IPC_PROTOCOL_VERSION,
  };
  const previousSessionRuntimeIpcVersions = readSessionRuntimeIpcVersions(
    SESSION_RUNTIME_IPC_VERSION_PATH,
  );
  const allowSessionRuntimeHandover = {
    terminal: sessionRuntimeIpcVersionMatches(
      previousSessionRuntimeIpcVersions,
      currentSessionRuntimeIpcVersions,
      "terminal",
    ),
    worker: sessionRuntimeIpcVersionMatches(
      previousSessionRuntimeIpcVersions,
      currentSessionRuntimeIpcVersions,
      "worker",
    ),
  };
  const sessionManager = new SessionManager({
    persistPath: SESSIONS_PATH,
    sessionLayoutPath: SESSION_LAYOUT_PATH,
    historyMetadataPath: HISTORY_METADATA_PATH,
    allowSessionRuntimeHandover,
    onPtyApprovalReleased: (id) => ptyDelegations.onApprovalChange(id),
    onSessionRemoved: (id, context) => {
      permissionBroker.forgetDecisions(id);
      cleanupHookContext(id, context?.preserveProviderHooks);
      const paths = sessionPaths(id);
      try {
        rmSync(paths.dir, { recursive: true, force: true });
      } catch {
        // 会话目录清理失败不影响主流程
      }
      cleanupRemovedSessionRuntime(id, context?.exit?.exitCode);
    },
  });
  // Publish the current generation only after SessionManager has finished validating persisted
  // runtime records. If startup is interrupted before this write, the next daemon refuses
  // handover rather than adopting an unverified process.
  writeSessionRuntimeIpcVersions(
    SESSION_RUNTIME_IPC_VERSION_PATH,
    currentSessionRuntimeIpcVersions,
  );
  sessionManager.startReaper();

  const terminalSockets = new Map<string, Socket>();
  const ptyDelegations = new PtyDelegationQueue({
    persistPath: PENDING_PTY_DELEGATIONS_PATH,
    sessionManager,
    terminalSockets,
    permissionBroker,
  });
  const terminalClaims = new Map<string, Socket>();
  const proxyName = getProxyName();

  // 连接中转服务器：优先用调用方传入的 relayUrl，否则从配置文件读取
  // relay 是 proxy 存在的必要前提，未配置直接 fail-fast，不再支持"本地独立"模式
  let proxyConfig = loadConfig({ relayName: options?.relayName });
  const getProviderEnv = (): NodeJS.ProcessEnv => buildProviderEnv(proxyConfig, process.env);
  const getAgentCliSuggestions = (): Partial<Record<ProviderId, string[]>> =>
    proxyConfig.agentCliSuggestions;
  const setAgentCliPath = (provider: ProviderId, path: string): void => {
    const field = agentCliField(provider);
    const existing = proxyConfig.agentCliSuggestions[provider] ?? [];
    proxyConfig = {
      ...proxyConfig,
      [field]: path,
      agentCliSuggestions: {
        ...proxyConfig.agentCliSuggestions,
        [provider]: [path, ...existing.filter((candidate) => candidate !== path)],
      },
      sources: {
        ...proxyConfig.sources,
        [field]: "file",
      },
    };
  };
  const relayUrl = options?.relayUrl ?? proxyConfig.relayUrl;
  const statusConfig = {
    profile: PROFILE_NAME,
    version: PROXY_VERSION,
    autoUpdate: proxyConfig.autoUpdate,
    relayName: proxyConfig.relayName,
    relayNameSource: proxyConfig.sources.relayName,
    relayUrl,
    relayUrlSource: proxyConfig.sources.relayUrl,
    hookPort: proxyConfig.hookPort ?? 17654,
    hookPortSource: proxyConfig.sources.hookPort,
  };
  if (!relayUrl) {
    const msg = `Relay URL is required. Set relays.${proxyConfig.relayName}.url in ~/.dev-anywhere/config.json or pass --relay <name>.`;
    serviceLogger.error(msg);
    console.error(msg);
    await flushLogger(serviceLogger);
    process.exit(1);
  }
  const uploads = new FileUploadReceiver();
  const relayConnection = new RelayConnection(relayUrl, {
    clipboard: { sessions: sessionManager, uploads },
    name: proxyName,
    version: PROXY_VERSION,
    proxyIdPath: PROXY_ID_PATH,
  });
  const autoUpdater = createRelayAutoUpdater({
    enabled: proxyConfig.autoUpdate,
    profileName: PROFILE_NAME,
    relayName: proxyConfig.relayName,
    runningVersion: PROXY_VERSION,
    logger: serviceLogger,
  });
  let serviceReadyForAutoUpdate = false;
  let pendingRelayVersion: string | null = null;
  const considerRelayVersion = (version: string): void => {
    pendingRelayVersion = selectHighestStableVersion(pendingRelayVersion, version);
    if (serviceReadyForAutoUpdate) autoUpdater.considerRelayVersion(version);
  };
  const upgradeBootstrap = createRelayUpgradeBootstrapMonitor({
    relayUrl,
    getTicket: (signal) => relayConnection.bootstrapTicket(signal),
    logger: serviceLogger,
    onAdmission: (event) => {
      if (event.relayVersion) considerRelayVersion(event.relayVersion);
      relayConnection.applyProtocolAdmission(event.direction);
    },
  });
  relayConnection.on("relay_version", considerRelayVersion);
  relayConnection.on("connected", () => upgradeBootstrap.markControlProtocolConnected());
  relayConnection.on("auth_blocked", () => upgradeBootstrap.markControlProtocolConnected());
  relayConnection.on("disconnected", () => {
    if (!relayConnection.authBlocked) upgradeBootstrap.request();
  });
  relayConnection.on("protocol_blocked", (event: { source: string }) => {
    if (event.source !== "http_bootstrap") upgradeBootstrap.request();
  });
  upgradeBootstrap.request();
  const relaySend = (data: string): void => relayConnection.sendRaw(data);
  const previewRuntime = new PreviewWorkerClient({
    relay: {
      relayUrl,
      proxyId: relayConnection.getProxyId(),
      supportsDirectPreview: true,
    },
    send: relaySend,
  });
  previewRuntime.start();
  const controlHandlers = createControlMessageHandlers(relaySend, sessionManager, getProviderEnv);

  const eventBridge = createEventBridge({
    sessionManager,
    relayConnection,
    agentStatusRegistry,
    controlHandlers,
    permissionBroker,
  });
  const jsonObserver = new JsonObserver({
    changeSessionState: eventBridge.changeSessionState,
    emitAgentStatus: eventBridge.emitAgentStatus,
  });
  const hookRuntime = await createProviderHookRuntime({
    hookPort: proxyConfig.hookPort,
    permissionBroker,
    sessionManager,
    relayConnection,
    agentStatusRegistry,
    changeSessionState: eventBridge.changeSessionState,
  });
  cleanupHookContext = hookRuntime.cleanupHookContext;

  const agentDelegation = new AgentDelegation(
    delegationKey,
    sessionManager,
    relayConnection,
    delegationReplies,
    uploads,
  );
  // WorkerRegistry 建在 relay 之后、listener 之前；构造期订阅 envelope_dropped 事件
  const workerRegistry = new WorkerRegistry({
    hookEventRouter: hookRuntime.hookEventRouter,
    sessionManager,
    permissionBroker,
    relayConnection,
    jsonObserver,
    subagentReplies: agentDelegation.subagentReplies,
    touchSessionActivity: eventBridge.touchSessionActivity,
    getProviderEnv,
    setSessionControls: (sessionId, controls) =>
      controlHandlers.setSessionControls(sessionId, controls),
    setProviderCommands: (sessionId, commands) =>
      controlHandlers.setProviderCommands(sessionId, commands),
  });
  const terminalWorkerSpawner = new TerminalWorkerSpawner();
  const terminalSubscriptionBacklog = new TerminalSubscriptionBacklog();
  const desktop = relayUrl.startsWith("wss://")
    ? new RemoteDesktopManager(relayConnection, relayUrl, createDesktopAdapter())
    : undefined;
  const directFileTransfers = new DirectFileTransfers(
    sessionManager,
    relayConnection,
    uploads,
    (request) => previewRuntime.openDirectChannel(request),
    desktop?.attach,
  );
  const relayFileChannel = new RelayFileChannel(
    relayUrl,
    relayConnection,
    sessionManager,
    uploads,
    agentDelegation,
  );

  relayConnection.on("stream_connection", (connectionId: string) => {
    desktop?.register(connectionId);
    previewRuntime.register(connectionId, relayConnection.usingDevice);
  });

  const relayRouter = new RelayRouter({
    sessionManager,
    workerRegistry,
    controlHandlers,
    relayConnection,
    relaySend,
    terminalSockets,
    ptyDelegations,
    terminalWorkerSpawner,
    broadcastSessionList: () => broadcastSessionList(relayConnection, sessionManager),
    broadcastSessionSync: () => broadcastSessionSync(relayConnection, sessionManager),
    jsonObserver,
    createHookContext: hookRuntime.createHookContext,
    cleanupHookContext,
    permissionBroker,
    hookEventRouter: hookRuntime.hookEventRouter,
    agentStatusRegistry,
    getProviderEnv,
    getAgentCliSuggestions,
    setAgentCliPath,
    directFileTransfers,
    desktop,
    relayFileChannel,
    terminalSubscriptionBacklog,
    agentDelegation,
    previewRuntime,
  });
  const attachHub = new AttachHub(sessionManager, terminalSockets, relayRouter.inputHandlers);
  cleanupRemovedSessionRuntime = (sessionId, exitCode) => {
    attachHub.closeSession(sessionId, "session_exited", exitCode);
    terminalClaims.delete(sessionId);
    try {
      ptyDelegations.removeSession(sessionId);
    } catch {
      serviceLogger.warn({ sessionId }, "Could not clear pending PTY delegations");
    }
    eventBridge.cleanupSessionResources(sessionId);
  };

  try {
    const proxyId = relayConnection.getProxyId();
    relayRouter.subagents = new Subagents({
      proxyId,
      name: proxyName || proxyId,
      key: delegationKey,
      subagentReplies: agentDelegation.subagentReplies,
      sessions: sessionManager,
      relay: relayConnection,
      path: subagentPath(SESSIONS_PATH, proxyId, relayUrl),
      creator: relayRouter.sessionCreateHandler,
      getProviderEnv,
      ptyConnected: (id) => terminalSockets.get(id)?.writable === true,
      canSend: (id) => workerRegistry.canSend(id),
      terminate: (id) =>
        terminateSessionByOwnership({ sessionManager, workerRegistry, terminalSockets }, id)
          .success,
      pendingSince: (id) => {
        const approvals = permissionBroker.listSession(id);
        return approvals.length ? Math.min(...approvals.map((a) => a.createdAt)) : undefined;
      },
      publishRoutes: () => broadcastSessionSync(relayConnection, sessionManager),
      broadcast: () => broadcastSessionList(relayConnection, sessionManager),
      onChildClosed: (info) => {
        void relayRouter
          .runWithHistoryLock(info.provider, info.nativeSessionId, async () => {
            await cleanupClosedSubagentHistory({
              ...info,
              env: getProviderEnv(),
              metadataPath: HISTORY_METADATA_PATH,
              isActive: ({ provider, id }) =>
                sessionManager
                  .listSessions()
                  .some(
                    (session) =>
                      session.provider === provider &&
                      (session.historySessionId === id || session.claudeSessionId === id),
                  ),
            });
          })
          .catch((error) => {
            serviceLogger.warn(
              { provider: info.provider, error: String(error) },
              "Unexpected error during closed subagent history cleanup",
            );
          });
      },
    });
  } catch {
    relayConnection.subagentsEnabled = false;
    serviceLogger.error("Cannot load subagent journal. Child creation disabled.");
  }

  relayConnection.on("message", (msg: Record<string, unknown>) => relayRouter.handle(msg));
  relayConnection.on("connected", () => {
    relayFileChannel.request();
    // fire-and-forget 但显式吞掉 rejection，否则 reinitializeOnReconnect 内部任意 IO 异常
    // 或 schema 校验错误会变 unhandledRejection，Node 默认终止整个 serve 进程。
    // 失败影响面: agent-cli-status / proxy_register_response 后的状态推送丢失, client 在
    // reconnect 后看到陈旧状态。属于服务降级而非健康降级, 用 error 级别让 ops 能接到告警。
    void controlHandlers
      .reinitializeOnReconnect(() => broadcastSessionSync(relayConnection, sessionManager))
      .catch((err: unknown) => {
        serviceLogger.error(
          {
            error: err instanceof Error ? err.message : String(err),
            stack: err instanceof Error ? err.stack : undefined,
          },
          "reinitializeOnReconnect failed: client may see stale state until next manual sync",
        );
      });
    broadcastBridgeStatus(true);
  });
  relayConnection.on("disconnected", () => {
    desktop?.disconnect();
    agentDelegation.disconnect();
    relayRouter.subagents?.disconnect();
    previewRuntime.disconnectRelay();
    directFileTransfers.closeAll();
    relayFileChannel.close();
    broadcastBridgeStatus(false);
  });

  // 把 relay 连接状态广播给所有已注册的 terminal，终端进程会 stderr 打 banner 提示用户
  function broadcastBridgeStatus(connected: boolean): void {
    const msg = serializeIpc({ type: "bridge_status", connected });
    for (const [, sock] of terminalSockets) {
      if (sock.writable) sock.write(msg);
    }
  }

  await workerRegistry.reconnectAll();
  relayRouter.subagents?.restore();

  // Publish this connection's first route snapshot only after worker handover.
  relayConnection.connect();
  serviceLogger.info(
    {
      relayName: proxyConfig.relayName,
      profile: PROFILE_NAME,
      relayUrl,
      proxyName,
      deviceAuth: relayConnection.usingDevice,
      relayUrlSource: proxyConfig.sources.relayUrl,
    },
    "Connecting to relay server",
  );

  const terminalAdmission = createTerminalIpcAdmissionController({
    terminalProtocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
    logger: serviceLogger,
  });
  const terminalConnectionDeps = {
    attachHub,
    sessionManager,
    terminalSockets,
    ptyDelegations,
    terminalClaims,
    terminalSubscriptionBacklog,
    relayConnection,
    permissionBroker,
    hookEventRouter: hookRuntime.hookEventRouter,
    hookRegistry: hookRuntime.hookRegistry,
    createHookContext: hookRuntime.createTerminalHookContext,
    getProviderEnv,
    emitAgentStatus: eventBridge.emitAgentStatus,
    updateTerminalCwd: eventBridge.updateTerminalCwd,
    resolveInterruptedApprovals: (sessionId: string) =>
      resolveInterruptedApprovals(
        permissionBroker,
        hookRuntime.hookEventRouter,
        relayConnection,
        sessionId,
      ),
  };
  const server = createServer({ pauseOnConnect: true }, (socket) => {
    terminalAdmission.handle(socket, (admission) => {
      handleTerminalConnection(socket, terminalConnectionDeps, admission);
    });
    socket.resume();
  });

  // Do not resolve startup until the IPC socket is actually listening. In particular, a listen
  // failure must reach the entry-point catch (and bounded service log) instead of becoming an
  // unhandled EventEmitter error while the parent CLI is polling an impossible readiness state.
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("error", onError);
      reject(error);
    };
    server.once("error", onError);
    server.listen(SOCK_PATH, () => {
      server.off("error", onError);
      try {
        writeFileSync(PID_PATH, String(process.pid));
        setLocalIpcEndpointPermissions(SOCK_PATH);
        serviceLogger.info({ pid: process.pid, sock: SOCK_PATH }, "Service started");
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });

  const attachServer = await startAttachServer(ATTACH_SOCK_PATH, attachHub);
  let control: Awaited<ReturnType<typeof startServiceControl>> | undefined = undefined;
  let keepAwake: ReturnType<typeof startMacKeepAwake> = undefined;
  let stopping = false;
  const shutdown = createServeShutdown({
    logger: serviceLogger,
    keepAwakeDispose: () => keepAwake?.dispose(),
    desktopDispose: () => desktop?.dispose(),
    autoUpdaterDispose: () => {
      upgradeBootstrap.dispose();
      autoUpdater.dispose();
    },
    sessionManagerStopReaper: () => sessionManager.stopReaper(),
    relayRouterDestroy: () => relayRouter.destroy(),
    previewRuntimeDetach: () => previewRuntime.close(),
    hookServerClose: () => hookRuntime.hookServer.close(),
    closeAcpHistoryClients,
    relayFileChannelDispose: () => relayFileChannel.dispose(),
    relayConnectionClose: () => relayConnection.close(),
    workerRegistryDestroyAll: () => workerRegistry.destroyAll(),
    terminalAdmissionDestroyAll: () => terminalAdmission.destroyAll(),
    attachServerClose: () => attachServer.close(),
    ipcServerClose: () => server.close(),
    sockPath: SOCK_PATH,
    pidPath: PID_PATH,
    runtimeStateCleanup: () => {
      control?.close();
      removeLocalIpcEndpoint(ATTACH_SOCK_PATH);
      removeLocalIpcEndpoint(SERVICE_CONTROL_PATH);
      removeLocalIpcEndpoint(SOCK_PATH);
      rmSync(PID_PATH, { force: true });
    },
  });

  const stop = () => {
    stopping = true;
    void shutdown();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  if (existsSync(STOPPED_PATH)) {
    await shutdown();
    return;
  }
  control = await startServiceControl({
    socketPath: SERVICE_CONTROL_PATH,
    onStop: stop,
    onReloadRelayAuth: (input) => relayConnection.reloadAuth(input),
    subagent: relayRouter.subagents ? (input) => relayRouter.subagents!.execute(input) : undefined,
    delegate: (input, context) => agentDelegation.send(input, context),
    getStatus: () => ({
      pid: process.pid,
      instanceId,
      profile: PROFILE_NAME,
      version: PROXY_VERSION,
      state: stopping ? "stopping" : "ready",
      info: {
        config: statusConfig,
        relay: relayConnection.getStatus(),
        sessions: sessionManager.listSessions().map((s) => ({
          id: s.id,
          mode: s.mode,
          ...(s.mode === "pty" ? { terminalConnected: terminalSockets.has(s.id) } : {}),
          state: s.state,
          createdAt: new Date(s.createdAt).toISOString(),
          ...(s.name !== undefined ? { name: s.name } : {}),
          hasWorker: workerRegistry.has(s.id),
        })),
      },
    }),
  });
  if (stopping) return;
  keepAwake = startMacKeepAwake({
    profileName: PROFILE_NAME,
    relayUrl,
    keepAwakeOnAc: proxyConfig.keepAwakeOnAc,
    logger: serviceLogger,
  });
  serviceReadyForAutoUpdate = true;
  if (pendingRelayVersion) autoUpdater.considerRelayVersion(pendingRelayVersion);
}

const isMainModule =
  process.argv[1] && (process.argv[1].endsWith("serve.js") || process.argv[1].endsWith("serve.ts"));

if (isMainModule) {
  startService(parseServiceOptions(process.argv.slice(2))).catch(async (err) => {
    const message = err instanceof Error ? err.message : String(err);
    serviceLogger.error({ err: message }, "Service failed to start");
    console.error(message);
    await closeAcpHistoryClients();
    await flushLogger(serviceLogger);
    process.exit(1);
  });
}
