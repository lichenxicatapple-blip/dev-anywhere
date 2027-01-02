import type { Subagents } from "./subagents.js";
import type { RemoteDesktopManager } from "./remote-desktop/manager.js";
import type { Socket } from "node:net";
import {
  MessageEnvelopeSchema,
  ControlErrorCode,
  RelayControlSchema,
  SessionState,
  serializeControl,
  type AgentStatusPayload,
  type ControlMessage,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import { serializeIpc } from "../ipc/ipc-protocol.js";
import type { SessionManager } from "./session-manager.js";
import type { WorkerRegistry } from "./worker-registry.js";
import type { ControlMessageHandlers } from "./handlers/control-messages.js";
import type { RelayConnection } from "./relay-connection.js";
import type { JsonObserver } from "./json-observer.js";
import type { ProviderHookContext, ProviderId } from "../providers/index.js";
import type { PermissionBroker } from "./permission-broker.js";
import type { HookEventRouter } from "./hook-event-router.js";
import type { AgentStatusRegistry } from "./agent-status-registry.js";
import { terminateSessionByOwnership } from "./session-termination.js";
import { RelayInputHandlers } from "./relay-input-handlers.js";
import type { PtyDelegationQueue } from "./pty-delegation-queue.js";
import { RelayHistoryHandlers } from "./relay-history-handlers.js";
import { trashSessionHistory } from "./history/trash.js";
import { nativeSessionKey } from "./history/types.js";
import { RelayPermissionHandlers } from "./relay-permission-handlers.js";
import { RelayResourceHandlers } from "./relay-resource-handlers.js";
import { RelaySessionCreateHandler } from "./relay-session-create-handler.js";
import type { RelaySend } from "./relay-router-types.js";
import type { TerminalWorkerSpawner } from "./terminal-worker-spawner.js";
import { readRemoteFileMetadata } from "./remote-file-stream.js";
import type { DirectFileTransfers } from "./direct-file-transfer.js";
import type { RelayFileChannel } from "./relay-file-channel.js";
import type { TerminalSubscriptionBacklog } from "./terminal-subscription-backlog.js";
import type { AgentDelegation } from "./agent-delegation.js";
import type { CodexActiveWriter } from "../common/codex-active-writer.js";
import {
  isPreviewControlRequest,
  type PreviewControlRequest,
} from "../ipc/preview-worker-protocol.js";

interface RelayRouterDeps {
  sessionManager: SessionManager;
  workerRegistry: WorkerRegistry;
  controlHandlers: ControlMessageHandlers;
  relayConnection: RelayConnection;
  relaySend: RelaySend;
  terminalSockets: Map<string, Socket>;
  ptyDelegations?: PtyDelegationQueue;
  terminalWorkerSpawner: TerminalWorkerSpawner;
  broadcastSessionList: () => void;
  broadcastSessionSync: () => void;
  // user_input 注入触发 turn 开始（JSON 观察器）
  jsonObserver: JsonObserver;
  createHookContext: (
    sessionId: string,
    provider: ProviderHookContext["provider"],
  ) => ProviderHookContext;
  cleanupHookContext: (sessionId: string) => void;
  permissionBroker: PermissionBroker;
  hookEventRouter: HookEventRouter;
  agentStatusRegistry: AgentStatusRegistry;
  getProviderEnv: () => NodeJS.ProcessEnv;
  getAgentCliSuggestions: () => Partial<Record<ProviderId, string[]>>;
  setAgentCliPath: (provider: ProviderId, path: string) => void;
  directFileTransfers?: DirectFileTransfers;
  desktop?: RemoteDesktopManager;
  relayFileChannel?: RelayFileChannel;
  terminalSubscriptionBacklog: TerminalSubscriptionBacklog;
  agentDelegation?: AgentDelegation;
  findCodexActiveWriter?: (threadId: string, env?: NodeJS.ProcessEnv) => CodexActiveWriter | null;
  findClosestAncestorPid?: (processPid: number, candidatePids: readonly number[]) => number | null;
  previewRuntime: { handle(message: PreviewControlRequest): void | Promise<void> };
}

// 按 type 分发入站 Relay 消息到独立 handler；不符合当前协议的消息直接拒绝。
export class RelayRouter {
  private readonly historyHandlers: RelayHistoryHandlers;
  private readonly historyOperations = new Set<string>();
  readonly inputHandlers: RelayInputHandlers;

  async runWithHistoryLock(
    provider: ControlMessage<"session_history_trash_request">["sessions"][number]["provider"],
    nativeSessionId: string,
    task: () => Promise<void>,
  ): Promise<boolean> {
    const key = nativeSessionKey({ provider, id: nativeSessionId });
    if (this.historyOperations.has(key)) return false;
    this.historyOperations.add(key);
    try {
      await task();
      return true;
    } finally {
      this.historyOperations.delete(key);
    }
  }
  private readonly permissionHandlers: RelayPermissionHandlers;
  private readonly resourceHandlers: RelayResourceHandlers;
  readonly sessionCreateHandler: RelaySessionCreateHandler;
  subagents?: Subagents;

  constructor(private deps: RelayRouterDeps) {
    this.historyHandlers = new RelayHistoryHandlers({
      relaySend: deps.relaySend,
      sessionManager: deps.sessionManager,
      permissionBroker: deps.permissionBroker,
      workerRegistry: deps.workerRegistry,
      getProviderEnv: deps.getProviderEnv,
    });
    this.inputHandlers = new RelayInputHandlers({
      sessionManager: deps.sessionManager,
      workerRegistry: deps.workerRegistry,
      hookEventRouter: deps.hookEventRouter,
      relayConnection: deps.relayConnection,
      terminalSockets: deps.terminalSockets,
      ptyDelegations: deps.ptyDelegations,
      permissionBroker: deps.permissionBroker,
      jsonObserver: deps.jsonObserver,
    });
    this.resourceHandlers = new RelayResourceHandlers({
      relaySend: deps.relaySend,
      controlHandlers: deps.controlHandlers,
      sessionManager: deps.sessionManager,
      getProviderEnv: deps.getProviderEnv,
      getAgentCliSuggestions: deps.getAgentCliSuggestions,
      setAgentCliPath: deps.setAgentCliPath,
    });
    this.permissionHandlers = new RelayPermissionHandlers({
      relaySend: deps.relaySend,
      permissionBroker: deps.permissionBroker,
      hookEventRouter: deps.hookEventRouter,
      workerRegistry: deps.workerRegistry,
    });
    this.sessionCreateHandler = new RelaySessionCreateHandler({
      relaySend: deps.relaySend,
      workerRegistry: deps.workerRegistry,
      sessionManager: deps.sessionManager,
      terminalWorkerSpawner: deps.terminalWorkerSpawner,
      controlHandlers: deps.controlHandlers,
      permissionBroker: deps.permissionBroker,
      agentStatusRegistry: deps.agentStatusRegistry,
      getProviderEnv: deps.getProviderEnv,
      createHookContext: deps.createHookContext,
      cleanupHookContext: deps.cleanupHookContext,
      broadcastSessionSync: deps.broadcastSessionSync,
      broadcastSessionList: deps.broadcastSessionList,
      findCodexActiveWriter: deps.findCodexActiveWriter,
      findClosestAncestorPid: deps.findClosestAncestorPid,
    });
  }

  // shutdown 链路上提供单一 destroy 入口：把 sessionCreateHandler 内部 pending retry timer 清掉
  // 并 cleanup 已 spawn 但未 connect 的 worker 子进程，避免在 SIGTERM 之后变成孤儿。
  destroy(): void {
    this.inputHandlers.ptyDelegations.destroy();
    this.sessionCreateHandler.destroy();
  }

  // 入站消息统一入口：proxy 收两类消息——relay control 与 envelope（user_input 这一种）。
  // 先按 envelope 试解析（discriminated union），失败再按 control 解析；各 handler 拿到
  // 强类型窄化后的消息，不再需要 `as string | undefined` / `as { ... }` 裸 cast。
  handle(rawMsg: Record<string, unknown>): void {
    const asEnvelope = MessageEnvelopeSchema.safeParse(rawMsg);
    if (asEnvelope.success) {
      if (asEnvelope.data.type === "user_input") {
        try {
          this.inputHandlers.onUserInput(asEnvelope.data);
        } catch (err) {
          serviceLogger.warn({ type: "user_input", error: String(err) }, "Relay handler threw");
        }
      } else {
        serviceLogger.warn(
          { type: asEnvelope.data.type },
          "Inbound envelope type is not accepted from Relay",
        );
      }
      return;
    }

    const asControl = RelayControlSchema.safeParse(rawMsg);
    if (!asControl.success) {
      serviceLogger.warn(
        {
          type: typeof rawMsg.type === "string" ? rawMsg.type : "<missing>",
          controlIssues:
            typeof rawMsg.type === "string" && rawMsg.type.startsWith("remote_desktop_")
              ? undefined
              : asControl.error.issues.slice(0, 3),
        },
        "Relay message rejected by both envelope and control schemas",
      );
      return;
    }
    const msg = asControl.data;
    try {
      this.dispatch(msg);
    } catch (err) {
      serviceLogger.warn(
        { type: msg.type, error: msg.type.startsWith("remote_desktop_") ? undefined : String(err) },
        "Relay handler threw",
      );
    }
  }

  private dispatch(msg: RelayControlMessage): void {
    if (
      msg.type === "remote_desktop_command" ||
      msg.type === "remote_desktop_stream_start" ||
      msg.type === "remote_desktop_revoke"
    ) {
      this.deps.desktop?.handle(msg);
      return;
    }
    if (isPreviewControlRequest(msg)) {
      void Promise.resolve(this.deps.previewRuntime.handle(msg)).catch((error: unknown) => {
        serviceLogger.warn({ type: msg.type, error: String(error) }, "Relay handler threw");
      });
      return;
    }
    if (msg.type.startsWith("agent_subagent_") || msg.type === "subagent_close") {
      this.subagents?.handle(msg);
      return;
    }
    if (msg.type.startsWith("agent_delegate_")) {
      this.deps.agentDelegation?.handle(msg, this.inputHandlers);
      return;
    }
    switch (msg.type) {
      case "remote_input_raw":
        this.inputHandlers.onRemoteInputRaw(msg);
        return;
      case "latency_web_proxy_ping":
        this.onWebProxyLatencyPing(msg);
        return;
      case "latency_relay_proxy_ping":
        this.onRelayProxyLatencyPing(msg);
        return;
      case "remote_file_metadata_request":
        this.deps.relaySend(
          serializeControl(readRemoteFileMetadata(this.deps.sessionManager, msg)),
        );
        return;
      case "remote_file_peer_start":
        void this.deps.directFileTransfers?.start(msg);
        return;
      case "remote_file_peer_answer":
        this.deps.directFileTransfers?.answer(msg);
        return;
      case "remote_file_peer_candidate":
        this.deps.directFileTransfers?.candidate(msg);
        return;
      case "remote_file_peer_lease":
      case "remote_file_peer_revoke":
        this.deps.directFileTransfers?.binding(msg);
        return;
      case "remote_file_channel_response":
        this.deps.relayFileChannel?.open(msg.ticket);
        return;
      case "tool_approve":
        this.permissionHandlers.onToolApprove(msg);
        return;
      case "tool_deny":
        this.permissionHandlers.onToolDeny(msg);
        return;
      case "proxy_info_request":
        void this.resourceHandlers.onProxyInfoRequest(msg);
        return;
      case "agent_cli_config_update":
        this.resourceHandlers.onAgentCliConfigUpdate(msg);
        return;
      case "dir_list_request":
        this.resourceHandlers.onDirListRequest(msg);
        return;
      case "filesystem_roots_request":
        void this.resourceHandlers.onFileSystemRootsRequest(msg);
        return;
      case "dir_create_request":
        this.resourceHandlers.onDirCreateRequest(msg);
        return;
      case "session_create":
        this.onSessionCreate(msg);
        return;
      case "session_messages_request":
        this.historyHandlers.onSessionMessagesRequest(msg);
        return;
      case "session_model_update":
      case "session_compact_request":
        this.deps.workerRegistry.requestControl(msg);
        return;
      case "session_resources_request":
        this.resourceHandlers.onSessionResourcesRequest(msg);
        return;
      case "source_control_status_request":
        void this.resourceHandlers.onSourceControlStatusRequest(msg);
        return;
      case "source_control_commit_files_request":
        void this.resourceHandlers.onSourceControlCommitFilesRequest(msg);
        return;
      case "source_control_diff_request":
        void this.resourceHandlers.onSourceControlDiffRequest(msg);
        return;
      case "agent_status_request":
        this.onAgentStatusRequest(msg);
        return;
      case "permission_request_delivered":
        this.permissionHandlers.onPermissionRequestDelivered(msg);
        return;
      case "session_terminate":
        this.onSessionTerminate(msg);
        return;
      case "session_layout_update":
        this.onSessionLayoutUpdate(msg);
        return;
      case "session_rename":
        this.onSessionRename(msg);
        return;
      case "session_worker_abort":
        this.onSessionWorkerAbort(msg);
        return;
      case "session_history_request":
        this.deps.controlHandlers.handleSessionHistoryRequest({ requestId: msg.requestId });
        return;
      case "session_history_trash_request":
        void this.onSessionHistoryTrash(msg);
        return;
      case "session_list_request":
        this.onSessionList();
        return;
      case "permission_mode_change":
        this.onPermissionModeChange(msg);
        return;
      case "session_subscribe":
        this.onSessionSubscribe(msg);
        return;
      case "terminal_resize_request":
        this.onTerminalResizeRequest(msg);
        return;
      default:
        // proxy_to_client 方向的 control 消息由 client/relay 处理，这里直接忽略。
        return;
    }
  }

  private onSessionCreate(msg: ControlMessage<"session_create">): void {
    if (msg.kind !== "agent" || !msg.resumeSessionId) {
      void this.sessionCreateHandler.onSessionCreate(msg);
      return;
    }
    const key = nativeSessionKey({ provider: msg.provider, id: msg.resumeSessionId });
    if (this.historyOperations.has(key)) {
      this.deps.relaySend(
        serializeControl({
          type: "session_create_response",
          requestId: msg.requestId,
          success: false,
          errorCode: ControlErrorCode.UNKNOWN,
          error: "该历史会话正在处理，请稍后重试",
        }),
      );
      return;
    }
    this.historyOperations.add(key);
    try {
      const restoring = this.sessionCreateHandler.onSessionCreate(msg);
      if (!restoring) {
        this.historyOperations.delete(key);
        return;
      }
      void restoring
        .catch((error: unknown) => serviceLogger.warn({ error }, "Could not restore session"))
        .finally(() => this.historyOperations.delete(key));
    } catch (error) {
      this.historyOperations.delete(key);
      throw error;
    }
  }

  private async onSessionHistoryTrash(msg: ControlMessage<"session_history_trash_request">) {
    const selected = new Map(msg.sessions.map((session) => [nativeSessionKey(session), session]));
    const available = new Map([...selected].filter(([key]) => !this.historyOperations.has(key)));
    const busy = [...selected]
      .filter(([key]) => !available.has(key))
      .map(([, session]) => ({
        ...session,
        error: "该历史会话正在处理，请稍后重试",
      }));
    for (const key of available.keys()) this.historyOperations.add(key);
    try {
      const results = await trashSessionHistory(
        [...available.values()],
        this.deps.getProviderEnv(),
        ({ provider, id }) =>
          this.deps.sessionManager
            .listSessions()
            .some(
              (session) =>
                session.provider === provider &&
                (session.historySessionId === id || session.claudeSessionId === id),
            ),
      );
      this.deps.relaySend(
        serializeControl({
          type: "session_history_trash_response",
          requestId: msg.requestId,
          scope: msg.scope,
          results: [...results, ...busy],
        }),
      );
    } catch (error) {
      serviceLogger.warn({ error }, "Session history trash request failed");
      this.deps.relaySend(
        serializeControl({
          type: "session_history_trash_response",
          requestId: msg.requestId,
          scope: msg.scope,
          results: [...selected.values()].map((session) => ({
            ...session,
            error: "未能确认删除结果，请刷新会话列表",
          })),
        }),
      );
    } finally {
      for (const key of available.keys()) this.historyOperations.delete(key);
    }
  }

  private onAgentStatusRequest(msg: ControlMessage<"agent_status_request">): void {
    const sid = msg.sessionId;
    const requestId = msg.requestId;
    if (sid) {
      const status = this.deps.agentStatusRegistry.get(sid);
      const statuses =
        status && this.deps.sessionManager.getSession(sid)
          ? [{ sessionId: sid, payload: status }]
          : [];
      this.deps.relaySend(serializeControl({ type: "agent_status_response", requestId, statuses }));
      serviceLogger.info({ sessionId: sid, count: statuses.length }, "Agent status snapshot sent");
      return;
    }

    const statuses: Array<{ sessionId: string; payload: AgentStatusPayload }> = [];
    for (const { sessionId, status } of this.deps.agentStatusRegistry.list()) {
      if (!this.deps.sessionManager.getSession(sessionId)) continue;
      statuses.push({ sessionId, payload: status });
    }
    this.deps.relaySend(serializeControl({ type: "agent_status_response", requestId, statuses }));
    serviceLogger.info({ count: statuses.length }, "Agent status snapshot sent");
  }

  private onWebProxyLatencyPing(msg: ControlMessage<"latency_web_proxy_ping">): void {
    this.deps.relaySend(
      serializeControl({
        type: "latency_web_proxy_pong",
        requestId: msg.requestId,
        proxyNow: Date.now(),
      }),
    );
  }

  private onRelayProxyLatencyPing(msg: ControlMessage<"latency_relay_proxy_ping">): void {
    this.deps.relaySend(
      serializeControl({
        type: "latency_relay_proxy_pong",
        requestId: msg.requestId,
        proxyNow: Date.now(),
      }),
    );
  }

  private onSessionTerminate(msg: ControlMessage<"session_terminate">): void {
    const sid = msg.sessionId;
    if (!sid) return;

    const result = terminateSessionByOwnership(this.deps, sid);
    serviceLogger.info(
      { sessionId: sid, success: result.success, action: result.action },
      "Session termination handled via relay",
    );
  }

  private onSessionLayoutUpdate({
    requestId,
    scope,
    change,
  }: ControlMessage<"session_layout_update">): void {
    const { sessionLayout } = this.deps.sessionManager;
    let success = false;
    let failed = false;
    try {
      success = sessionLayout.update(change);
    } catch (error) {
      failed = true;
      serviceLogger.warn({ error: String(error) }, "Session layout write failed");
    }
    this.deps.relaySend(
      serializeControl({
        type: "session_layout_update_response",
        requestId,
        scope,
        success,
        ...sessionLayout.snapshot(),
        ...(!success && {
          error: failed ? "无法保存会话布局" : "会话或分组已变化，请重试",
          errorCode: failed ? ControlErrorCode.UNKNOWN : ControlErrorCode.OPERATION_CONFLICT,
        }),
      }),
    );
    if (success) this.deps.broadcastSessionList();
  }

  private onSessionRename(msg: ControlMessage<"session_rename">): void {
    const sid = msg.sessionId;
    const requestId = msg.requestId;
    const result = this.deps.sessionManager.renameSession(sid, msg.name);
    if (result.success) {
      this.deps.broadcastSessionList();
      this.deps.relaySend(
        serializeControl({
          type: "session_rename_response",
          requestId,
          sessionId: sid,
          success: true,
          name: result.name,
        }),
      );
      return;
    }
    const sessionExists = Boolean(this.deps.sessionManager.getSession(sid));
    this.deps.relaySend(
      serializeControl({
        type: "session_rename_response",
        requestId,
        sessionId: sid,
        success: false,
        error:
          result.error ?? (sessionExists ? "Session title cannot be empty" : "Session not found"),
        errorCode: sessionExists ? ControlErrorCode.UNKNOWN : ControlErrorCode.SESSION_NOT_FOUND,
      }),
    );
  }

  private onSessionWorkerAbort(msg: ControlMessage<"session_worker_abort">): void {
    const sid = msg.sessionId;
    if (!sid) return;

    const session = this.deps.sessionManager.getSession(sid);
    if (!session) {
      serviceLogger.warn({ sessionId: sid }, "session_worker_abort: session not found");
      return;
    }
    if (session.state === SessionState.TERMINATED) {
      serviceLogger.info({ sessionId: sid }, "session_worker_abort: already terminated, dropping");
      return;
    }

    if (session.mode === "pty") {
      // PTY 会话直接把 Ctrl+C 写入 PTY stdin，避免杀掉 terminal wrapper 进程
      if (this.inputHandlers.sendPtyInput(sid, "\x03")) {
        serviceLogger.info({ sessionId: sid }, "session_worker_abort: Ctrl+C sent to PTY");
      } else {
        serviceLogger.warn(
          { sessionId: sid },
          "session_worker_abort: PTY terminal socket unavailable",
        );
      }
      return;
    }

    if (this.deps.workerRegistry.send(sid, { type: "worker_interrupt" })) {
      serviceLogger.info({ sessionId: sid }, "session_worker_abort: interrupt sent to JSON worker");
    } else {
      serviceLogger.warn({ sessionId: sid }, "session_worker_abort: JSON worker unavailable");
      this.deps.jsonObserver.onChannelBroken(sid);
    }
  }

  private onSessionList(): void {
    this.deps.broadcastSessionList();
    serviceLogger.info("Session list sent via relay");
  }

  private onPermissionModeChange(msg: ControlMessage<"permission_mode_change">): void {
    const sid = msg.sessionId;
    const mode = msg.mode;
    if (!sid) {
      serviceLogger.info(
        { mode },
        "Permission mode change received via relay (global, no sessionId)",
      );
      return;
    }

    const session = this.deps.sessionManager.getSession(sid);
    if (session?.mode !== "pty") {
      serviceLogger.info(
        { sessionId: sid, mode },
        "Permission mode change received for JSON session (no-op, not supported)",
      );
      return;
    }

    // PTY 会话：发 Shift+Tab (CSI Z) 让 claude CLI 循环 permission mode
    // mode 字段当前保留但不使用 —— Claude CLI 仅支持循环键，无法一键直选档位
    if (this.inputHandlers.sendPtyInput(sid, "\x1b[Z")) {
      serviceLogger.info({ sessionId: sid, mode }, "Permission mode cycle: Shift+Tab sent to PTY");
    } else {
      serviceLogger.warn(
        { sessionId: sid },
        "Permission mode cycle: PTY terminal socket unavailable",
      );
    }
  }

  private onSessionSubscribe(msg: ControlMessage<"session_subscribe">): void {
    const sid = msg.sessionId;
    const requestId = msg.requestId;
    if (!sid) return;

    const ts = this.deps.terminalSockets.get(sid);
    if (ts?.writable) {
      ts.write(serializeIpc({ type: "pty_subscribe", sessionId: sid, requestId }));
      serviceLogger.info({ sessionId: sid, requestId }, "Subscribe forwarded to terminal");
    } else {
      this.deps.terminalSubscriptionBacklog.add(sid, requestId);
      serviceLogger.warn({ sessionId: sid }, "Subscribe failed: terminal socket not available");
    }
  }

  private onTerminalResizeRequest(msg: ControlMessage<"terminal_resize_request">): void {
    const sid = msg.sessionId;
    const cols = msg.cols;
    const rows = msg.rows;
    if (!sid || !cols || !rows) return;
    const ts = this.deps.terminalSockets.get(sid);
    if (ts?.writable) {
      ts.write(serializeIpc({ type: "pty_resize_request", sessionId: sid, cols, rows }));
      serviceLogger.info({ sessionId: sid, cols, rows }, "Resize request forwarded to terminal");
      return;
    }
    serviceLogger.debug({ sessionId: sid, cols, rows }, "Resize request ignored: PTY unavailable");
  }
}
