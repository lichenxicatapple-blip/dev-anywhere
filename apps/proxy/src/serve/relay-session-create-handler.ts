import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { nanoid } from "nanoid";
import {
  ControlErrorCode,
  PTY_INITIAL_MAX_COLS,
  PTY_INITIAL_MAX_ROWS,
  PTY_INITIAL_MIN_COLS,
  PTY_INITIAL_MIN_ROWS,
  SESSION_CREATE_SERVER_DEADLINE_MS,
  serializeControl,
  type ControlMessage,
  type SubagentOperation,
  type SubagentPermission,
} from "@dev-anywhere/shared";
import { getTerminalShellFamily, resolveTerminalShell } from "../common/terminal-shell.js";
import { serviceLogger } from "../common/logger.js";
import { sessionPaths, tildify } from "../common/paths.js";
import { findCodexActiveWriter, type CodexActiveWriter } from "../common/codex-active-writer.js";
import {
  codexActiveWriterMessage,
  sanitizeProviderErrorTail,
} from "../common/codex-session-conflict.js";
import { findClosestAncestorPid } from "../common/process-ancestry.js";
import {
  AntigravityPermissionModeUnsupportedError,
  normalizeAntigravityHistoryCwd,
  resolveAntigravityAcpMode,
} from "../providers/antigravity.js";
import type { ProviderHookContext, ProviderId } from "../providers/index.js";
import {
  CodexApprovalPolicyUnsupportedError,
  resolveCodexPermissionPolicy,
} from "../providers/codex.js";
import {
  CursorPermissionModeUnsupportedError,
  resolveCursorAcpMode,
  resolveCursorPermissionFlags,
} from "../providers/cursor.js";
import { GrokPermissionModeUnsupportedError, resolveGrokAcpMode } from "../providers/grok.js";
import {
  buildKimiTerminalArgs,
  KimiPermissionModeUnsupportedError,
  resolveKimiAcpMode,
} from "../providers/kimi.js";
import type { ControlMessageHandlers } from "./handlers/control-messages.js";
import { buildHostedPtyArgs } from "../common/pty-runtime.js";
import type { PermissionBroker } from "./permission-broker.js";
import type { RelaySend } from "./relay-router-types.js";
import type { AgentOrigin, SessionInfo, SessionManager } from "./session-manager.js";
import { readSessionMessagesPage } from "./session-history.js";
import type { TerminalWorkerHandle, TerminalWorkerSpawner } from "./terminal-worker-spawner.js";
import { WorkerStartupError, type WorkerRegistry } from "./worker-registry.js";
import type { AgentStatusRegistry } from "./agent-status-registry.js";
import { classifyPathError } from "./path-errors.js";
import { JsonWorkerStartupTimeoutError, waitForJsonWorkerStartup } from "./json-worker-startup.js";

const WORKER_START_FAILED_MESSAGE = "Agent 进程启动失败，请检查 Agent CLI 配置后重试";
const WORKER_START_TIMEOUT_MESSAGE = "Agent 启动超时，请检查 Agent CLI 配置与开发机负载后重试";
const execFileAsync = promisify(execFile);

async function antigravityAuthErrorMessage(): Promise<string> {
  if (process.platform === "darwin") {
    const launchd = await execFileAsync("/bin/launchctl", ["managername"], {
      timeout: 1_000,
    }).catch(() => undefined);
    if (launchd?.stdout.trim() === "System") {
      return "当前 macOS 系统服务未读取到 Antigravity 的登录凭据。请在登录后的用户环境中运行 Proxy，或为系统服务配置 Antigravity 支持的无桌面认证。";
    }
  }
  return "Antigravity CLI 未读取到登录凭据。请在运行 Proxy 的用户环境中执行 agy acp --login，登录后重试。";
}

interface PendingJsonCreate {
  controller: AbortController;
}

type SessionCreateMessage = ControlMessage<"session_create">;
type AgentPtySessionCreateMessage = Extract<SessionCreateMessage, { kind: "agent"; mode: "pty" }>;
type TerminalSessionCreateMessage = Extract<SessionCreateMessage, { kind: "terminal" }>;

interface RelaySessionCreateHandlerDeps {
  relaySend: RelaySend;
  workerRegistry: WorkerRegistry;
  sessionManager: SessionManager;
  terminalWorkerSpawner: TerminalWorkerSpawner;
  controlHandlers: ControlMessageHandlers;
  permissionBroker: PermissionBroker;
  agentStatusRegistry: AgentStatusRegistry;
  getProviderEnv: () => NodeJS.ProcessEnv;
  createHookContext: (
    sessionId: string,
    provider: ProviderHookContext["provider"],
  ) => ProviderHookContext;
  cleanupHookContext: (sessionId: string) => void;
  broadcastSessionSync: () => void;
  broadcastSessionList: () => void;
  findCodexActiveWriter?: (threadId: string, env?: NodeJS.ProcessEnv) => CodexActiveWriter | null;
  findClosestAncestorPid?: (processPid: number, candidatePids: readonly number[]) => number | null;
}

interface SessionCwdValidationError {
  message: string;
  code: ControlErrorCode;
}

function validateSessionCwd(cwd: unknown): SessionCwdValidationError | null {
  if (typeof cwd !== "string" || !cwd.trim()) {
    return { message: "请输入工作目录", code: ControlErrorCode.INVALID_PATH };
  }
  const trimmed = cwd.trim();
  if (!isAbsolute(trimmed)) {
    return { message: "工作目录必须是绝对路径", code: ControlErrorCode.INVALID_PATH };
  }
  try {
    const stat = statSync(trimmed);
    return stat.isDirectory()
      ? null
      : { message: "工作目录不是目录", code: ControlErrorCode.PATH_NOT_DIRECTORY };
  } catch (err) {
    return {
      message: `工作目录不存在或不可访问: ${trimmed}`,
      code: classifyPathError(err),
    };
  }
}

function normalizeSessionName(name: string | undefined): string | undefined {
  const trimmed = name?.trim();
  return trimmed ? trimmed : undefined;
}

function supportsJsonHooks(provider: ProviderId): provider is "claude" | "codex" {
  return provider === "claude" || provider === "codex";
}

function resolveTerminalCwd(): string {
  const home = homedir();
  if (home) {
    try {
      if (statSync(home).isDirectory()) return home;
    } catch {
      // fall through to process.cwd()
    }
  }
  return process.cwd();
}

export function resolveInitialPtyGeometry(input: { cols: number; rows: number }): {
  cols: number;
  rows: number;
} {
  const normalize = (value: number, min: number, max: number): number => {
    if (!Number.isFinite(value)) throw new TypeError("PTY geometry must be finite");
    return Math.min(max, Math.max(min, Math.trunc(value)));
  };
  return {
    cols: normalize(input.cols, PTY_INITIAL_MIN_COLS, PTY_INITIAL_MAX_COLS),
    rows: normalize(input.rows, PTY_INITIAL_MIN_ROWS, PTY_INITIAL_MAX_ROWS),
  };
}

export class RelaySessionCreateHandler {
  // spawn/connect/ready 共享一个绝对截止时间。pending 在 publish 前不进入
  // SessionManager，所以失败或 shutdown 都可以作为一个未发布事务统一回收。
  private readonly pendingJsonCreates = new Map<string, PendingJsonCreate>();

  constructor(private readonly deps: RelaySessionCreateHandlerDeps) {}

  destroy(): void {
    for (const [pendingId, pending] of this.pendingJsonCreates) {
      this.pendingJsonCreates.delete(pendingId);
      pending.controller.abort(new Error("Relay session create handler destroyed"));
      this.cleanupPendingJsonSession(pendingId);
    }
  }

  onSessionCreate(msg: SessionCreateMessage): void | Promise<void> {
    if (msg.kind === "terminal") {
      void this.createShellTerminalSession(msg);
      return;
    }

    const { requestId } = msg;
    const provider = msg.provider;
    const mode = msg.mode;
    const permissionMode = msg.permissionMode;
    const resumeSessionId = msg.resumeSessionId;

    if (
      (provider === "kimi" ||
        provider === "cursor" ||
        provider === "antigravity" ||
        provider === "grok") &&
      resumeSessionId
    ) {
      const existing = this.deps.sessionManager
        .listSessions()
        .find(
          (session) =>
            session.provider === provider && session.historySessionId === resumeSessionId,
        );
      if (existing) {
        this.respondWithExistingSession(requestId, existing);
        return;
      }
    }

    if (provider === "codex") {
      if (resumeSessionId) {
        const managedSessions = this.deps.sessionManager.listSessions();
        const existing = managedSessions.find(
          (session) => session.provider === "codex" && session.historySessionId === resumeSessionId,
        );
        if (existing) {
          this.respondWithExistingSession(requestId, existing);
          return;
        }

        const activeWriter = (this.deps.findCodexActiveWriter ?? findCodexActiveWriter)(
          resumeSessionId,
          this.deps.getProviderEnv(),
        );
        if (activeWriter) {
          // 本地 `dev-anywhere codex resume` 的历史选择发生在 Codex TUI 内，
          // TUI 不会回传所选 thread ID。用真实 writer PID 的父进程链确认归属，仍能无提示复用
          // 当前 DEV Anywhere 会话；只有不属于任何登记会话时才视为外部占用。
          const managedOwnerPid = (this.deps.findClosestAncestorPid ?? findClosestAncestorPid)(
            activeWriter.pid,
            managedSessions.map((session) => session.pid),
          );
          const managedOwner =
            managedOwnerPid === null
              ? undefined
              : managedSessions.find((session) => session.pid === managedOwnerPid);
          if (managedOwner) {
            this.respondWithExistingSession(requestId, managedOwner);
            return;
          }

          this.deps.relaySend(
            serializeControl({
              type: "session_create_response",
              requestId,
              success: false,
              errorCode: ControlErrorCode.SESSION_ALREADY_ACTIVE,
              error: codexActiveWriterMessage(activeWriter.pid),
              activeWriterPid: activeWriter.pid,
            }),
          );
          serviceLogger.warn(
            { provider, nativeSessionId: resumeSessionId, pid: activeWriter.pid },
            "Codex resume rejected: native session already has an active writer",
          );
          return;
        }
      }

      try {
        resolveCodexPermissionPolicy(permissionMode);
      } catch (err) {
        if (!(err instanceof CodexApprovalPolicyUnsupportedError)) throw err;
        this.deps.relaySend(
          serializeControl({
            type: "session_create_response",
            requestId,
            success: false,
            errorCode: ControlErrorCode.APPROVAL_POLICY_UNSUPPORTED,
            error: err.message,
          }),
        );
        serviceLogger.warn(
          { provider, permissionMode },
          "Codex session create rejected: unsupported approval policy",
        );
        return;
      }
    }

    if (provider === "kimi") {
      try {
        if (mode === "pty") buildKimiTerminalArgs([], permissionMode);
        else resolveKimiAcpMode(permissionMode);
      } catch (err) {
        if (!(err instanceof KimiPermissionModeUnsupportedError)) throw err;
        this.deps.relaySend(
          serializeControl({
            type: "session_create_response",
            requestId,
            success: false,
            errorCode: ControlErrorCode.APPROVAL_POLICY_UNSUPPORTED,
            error: err.message,
          }),
        );
        serviceLogger.warn(
          { provider, permissionMode },
          "Kimi session create rejected: unsupported approval policy",
        );
        return;
      }
    }

    if (provider === "cursor") {
      try {
        if (mode === "pty") resolveCursorPermissionFlags(permissionMode);
        else resolveCursorAcpMode(permissionMode);
      } catch (err) {
        if (!(err instanceof CursorPermissionModeUnsupportedError)) {
          throw err;
        }
        this.deps.relaySend(
          serializeControl({
            type: "session_create_response",
            requestId,
            success: false,
            errorCode: ControlErrorCode.APPROVAL_POLICY_UNSUPPORTED,
            error: err.message,
          }),
        );
        serviceLogger.warn(
          { provider, permissionMode },
          "Cursor session create rejected: unsupported approval policy",
        );
        return;
      }
    }

    if (provider === "antigravity" || provider === "grok") {
      try {
        if (provider === "antigravity") resolveAntigravityAcpMode(permissionMode);
        else resolveGrokAcpMode(permissionMode);
      } catch (err) {
        if (
          !(err instanceof AntigravityPermissionModeUnsupportedError) &&
          !(err instanceof GrokPermissionModeUnsupportedError)
        ) {
          throw err;
        }
        this.deps.relaySend(
          serializeControl({
            type: "session_create_response",
            requestId,
            success: false,
            errorCode: ControlErrorCode.APPROVAL_POLICY_UNSUPPORTED,
            error: err.message,
          }),
        );
        return;
      }
    }

    const cwd =
      provider === "antigravity" && resumeSessionId
        ? normalizeAntigravityHistoryCwd(msg.cwd)
        : msg.cwd;
    const cwdError = validateSessionCwd(cwd);
    if (cwdError) {
      this.deps.relaySend(
        serializeControl({
          type: "session_create_response",
          requestId,
          success: false,
          error: cwdError.message,
          errorCode: cwdError.code,
        }),
      );
      serviceLogger.warn({ cwd }, "Session create rejected: invalid cwd");
      return;
    }
    const sessionCwd = cwd.trim();

    if (mode === "pty") {
      return this.createHostedPtySession(msg, sessionCwd, provider, permissionMode);
    }

    const pendingId = nanoid();
    let startup: Promise<number>;
    try {
      startup = this.startJsonWorker(
        pendingId,
        provider,
        sessionCwd,
        permissionMode,
        resumeSessionId,
      );
    } catch (error) {
      this.takePendingJsonCreate(pendingId);
      return this.reportJsonStartupFailure(
        requestId,
        pendingId,
        WORKER_START_FAILED_MESSAGE,
        error,
      );
    }
    return startup
      .then((workerPid) => {
        if (!this.pendingJsonCreates.has(pendingId)) return;
        this.publishJsonSession({
          requestId,
          pendingId,
          workerPid,
          sessionCwd,
          name: normalizeSessionName(msg.name) ?? tildify(sessionCwd),
          nameLocked: normalizeSessionName(msg.name) !== undefined,
          provider,
          resumeSessionId,
          permissionMode,
        });
      })
      .catch((err: unknown) => {
        if (!this.takePendingJsonCreate(pendingId)) return;
        return this.reportJsonStartupFailure(
          requestId,
          pendingId,
          err instanceof JsonWorkerStartupTimeoutError
            ? WORKER_START_TIMEOUT_MESSAGE
            : WORKER_START_FAILED_MESSAGE,
          err,
        );
      });
  }

  private startJsonWorker(
    pendingId: string,
    provider: ProviderId,
    cwd: string,
    permissionMode?: string,
    resumeSessionId?: string,
  ) {
    const deadlineAt = Date.now() + SESSION_CREATE_SERVER_DEADLINE_MS;
    const controller = new AbortController();
    this.pendingJsonCreates.set(pendingId, { controller });
    const hook = supportsJsonHooks(provider)
      ? this.deps.createHookContext(pendingId, provider)
      : undefined;
    const workerPid = this.deps.workerRegistry.spawn(pendingId, {
      cwd,
      resumeSessionId,
      permissionMode,
      provider,
      streamDelta: true,
      hook,
    });
    return waitForJsonWorkerStartup({
      workerRegistry: this.deps.workerRegistry,
      sessionId: pendingId,
      socketPath: sessionPaths(pendingId).workerSock,
      deadlineAt,
      signal: controller.signal,
    }).then(() => workerPid);
  }

  // A child must own a fresh JSON writer. No native history lookup, resume or
  // PTY fallback. The caller publishes it only after its relation is durable.
  async createFreshJsonAgent(
    parentProxyId: string,
    op: Extract<SubagentOperation, { kind: "create" }>,
  ) {
    const {
      provider,
      permission,
      relation: { sessionId: id, parentSessionId, relationId },
    } = op;
    if (
      op.cwd !== op.cwd.trim() ||
      validateSessionCwd(op.cwd) ||
      (process.platform === "win32" &&
        !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(op.cwd))
    )
      throw new Error("invalid_cwd");
    if (this.pendingJsonCreates.has(id) || this.deps.sessionManager.getRuntimeSession(id))
      throw new Error("session_conflict");
    try {
      const permissionMode =
        provider === "codex" && permission === "default" ? "subagent-default" : permission;
      const workerPid = await this.startJsonWorker(id, provider, op.cwd, permissionMode);
      const pending = this.pendingJsonCreates.get(id);
      if (!pending || pending.controller.signal.aborted || !this.deps.workerRegistry.canSend(id))
        throw new Error("worker_unavailable");
      const session = this.registerJsonSession({
        pendingId: id,
        provider,
        sessionCwd: op.cwd,
        workerPid,
        name: op.name ?? provider,
        nameLocked: !!op.name,
        origin: {
          instanceId: relationId,
          parentSessionId,
          parentProxyId,
          parentMode: op.parent.mode,
          parentName: op.parent.name,
          spawnCeiling: permission,
        },
      });
      this.takePendingJsonCreate(id);
      return session;
    } catch (error) {
      if (this.takePendingJsonCreate(id)) {
        this.cleanupPendingJsonSession(id);
        if (this.deps.sessionManager.getSession(id)?.instanceId === relationId)
          this.deps.sessionManager.terminateSession(id);
      }
      throw error;
    }
  }

  cancelFreshJsonAgent(id: string) {
    const pending = this.pendingJsonCreates.get(id);
    if (!pending || pending.controller.signal.aborted) return;
    pending.controller.abort();
    this.deps.workerRegistry.terminateProcess(id);
  }

  private respondWithExistingSession(requestId: string, session: SessionInfo): void {
    if (session.kind !== "agent") {
      throw new TypeError("Only agent sessions can satisfy an agent resume request");
    }
    const identity = {
      type: "session_create_response" as const,
      requestId,
      success: true as const,
      sessionId: session.id,
      cwd: session.cwd,
      lastActive: session.updatedAt,
      kind: "agent" as const,
      ...(session.name !== undefined ? { name: session.name } : {}),
      ...(session.nameLocked !== undefined ? { nameLocked: session.nameLocked } : {}),
      provider: session.provider,
    };
    if (session.mode === "pty") {
      const ptyOwner = session.ptyOwner;
      if (ptyOwner === undefined) throw new TypeError("PTY session is missing its owner");
      this.deps.relaySend(serializeControl({ ...identity, mode: "pty", ptyOwner }));
    } else {
      this.deps.relaySend(serializeControl({ ...identity, mode: "json" }));
    }
    serviceLogger.info(
      {
        sessionId: session.id,
        provider: session.provider,
        nativeSessionId: session.historySessionId,
      },
      "Provider resume reused an existing DEV Anywhere session",
    );
  }

  private takePendingJsonCreate(sessionId: string): boolean {
    if (!this.pendingJsonCreates.has(sessionId)) return false;
    this.pendingJsonCreates.delete(sessionId);
    return true;
  }

  private registerJsonSession(options: {
    pendingId: string;
    workerPid: number;
    sessionCwd: string;
    name: string;
    nameLocked: boolean;
    provider: ProviderId;
    resumeSessionId?: string;
    origin: AgentOrigin;
  }) {
    const session = this.deps.sessionManager.createSession(
      "agent",
      "json",
      options.provider,
      options.sessionCwd,
      options.workerPid,
      options.name,
      options.pendingId,
      undefined,
      options.nameLocked,
      options.origin,
    );
    const nativeSession = this.deps.workerRegistry.takePendingNativeSession(session.id);
    if (nativeSession) {
      if (nativeSession.provider === "claude") {
        this.deps.sessionManager.setClaudeSessionId(session.id, nativeSession.sessionId);
      } else {
        this.deps.sessionManager.setHistorySessionId(session.id, nativeSession.sessionId);
      }
    }
    if (options.resumeSessionId) {
      this.deps.sessionManager.setHistorySessionId(session.id, options.resumeSessionId);
    }
    return session;
  }

  private publishJsonSession(options: {
    requestId: string;
    pendingId: string;
    workerPid: number;
    sessionCwd: string;
    name: string;
    nameLocked: boolean;
    provider: ProviderId;
    resumeSessionId?: string;
    permissionMode?: SubagentPermission;
  }): void {
    const session = this.registerJsonSession({
      ...options,
      origin: { spawnCeiling: options.permissionMode ?? "default" },
    });
    this.takePendingJsonCreate(options.pendingId);
    this.deps.relaySend(
      serializeControl({
        type: "session_create_response",
        requestId: options.requestId,
        success: true,
        sessionId: session.id,
        cwd: session.cwd,
        lastActive: session.updatedAt,
        name: session.name,
        nameLocked: session.nameLocked,
        kind: "agent",
        mode: "json",
        provider: options.provider,
      }),
    );
    if (
      options.resumeSessionId &&
      options.provider !== "antigravity" &&
      options.provider !== "grok"
    ) {
      this.pushHistoryMessages(session.id, options.resumeSessionId);
    }
    serviceLogger.info(
      { sessionId: session.id, cwd: options.sessionCwd },
      "JSON session created via relay",
    );
    if (options.provider === "claude") {
      this.deps.controlHandlers.pushCommandList(session.id, options.sessionCwd);
    }
    this.deps.broadcastSessionSync();
    this.deps.broadcastSessionList();
  }

  private async reportJsonStartupFailure(
    requestId: string,
    sessionId: string,
    message: string,
    reason: unknown,
  ): Promise<void> {
    this.cleanupPendingJsonSession(sessionId);
    const reasonText = reason instanceof Error ? reason.message : String(reason);
    const startupErrorTail = sanitizeProviderErrorTail(reasonText);
    const activeWriterFailure =
      reason instanceof WorkerStartupError &&
      reason.errorCode === ControlErrorCode.SESSION_ALREADY_ACTIVE
        ? reason
        : null;
    const needsAntigravityLogin =
      reason instanceof WorkerStartupError &&
      reason.errorCode === ControlErrorCode.PROVIDER_AUTH_REQUIRED;
    const errorCode = activeWriterFailure
      ? ControlErrorCode.SESSION_ALREADY_ACTIVE
      : needsAntigravityLogin
        ? ControlErrorCode.PROVIDER_AUTH_REQUIRED
        : ControlErrorCode.WORKER_START_FAILED;
    const activeWriter = activeWriterFailure?.nativeSessionId
      ? (this.deps.findCodexActiveWriter ?? findCodexActiveWriter)(
          activeWriterFailure.nativeSessionId,
          this.deps.getProviderEnv(),
        )
      : null;
    this.deps.relaySend(
      serializeControl({
        type: "session_create_response",
        requestId,
        success: false,
        errorCode,
        error: activeWriterFailure
          ? codexActiveWriterMessage(activeWriter?.pid)
          : needsAntigravityLogin
            ? await antigravityAuthErrorMessage()
            : message,
        ...(activeWriter ? { activeWriterPid: activeWriter.pid } : {}),
      }),
    );
    serviceLogger.error(
      {
        sessionId,
        ...(startupErrorTail ? { startupErrorTail } : {}),
        errorCode,
        timedOut: message === WORKER_START_TIMEOUT_MESSAGE,
      },
      "JSON worker startup failed via relay",
    );
  }

  private cleanupPendingJsonSession(sessionId: string): void {
    const killed = this.deps.workerRegistry.terminateProcess(sessionId);
    this.deps.controlHandlers.cleanup(sessionId);
    const paths = sessionPaths(sessionId);
    rmSync(paths.dir, { recursive: true, force: true });
    this.deps.cleanupHookContext(sessionId);
    this.deps.permissionBroker.cleanupSession(sessionId, "Worker failed to start");
    this.deps.agentStatusRegistry.delete(sessionId);
    serviceLogger.warn(
      { sessionId, killed },
      "Cleaned up pending JSON session after startup failure",
    );
  }

  private async createHostedPtySession(
    msg: AgentPtySessionCreateMessage,
    cwd: string,
    provider: ProviderId,
    permissionMode?: string,
  ): Promise<void> {
    const resumeSessionId = msg.resumeSessionId;
    const newGrokSessionId = provider === "grok" && !resumeSessionId ? randomUUID() : undefined;
    const nativeSessionId = resumeSessionId ?? newGrokSessionId;
    const pendingId = nanoid();
    const requestedName = normalizeSessionName(msg.name);
    const name = requestedName ?? tildify(cwd);
    const nameLocked = requestedName !== undefined;
    const { cols, rows } = msg;
    const geometry = resolveInitialPtyGeometry({ cols, rows });
    let session: SessionInfo;
    let startup: TerminalWorkerHandle | undefined;
    try {
      const hook =
        supportsJsonHooks(provider) || provider === "cursor"
          ? this.deps.createHookContext(pendingId, provider)
          : undefined;
      const started = this.deps.terminalWorkerSpawner.start({
        sessionId: pendingId,
        kind: "agent",
        provider,
        cwd,
        name,
        args: newGrokSessionId
          ? ["--session-id", newGrokSessionId]
          : buildHostedPtyArgs(provider, resumeSessionId),
        permissionMode:
          provider === "antigravity" || provider === "grok"
            ? (permissionMode ?? "default")
            : permissionMode,
        nativeSessionId,
        hook,
        env: this.deps.getProviderEnv(),
        ...geometry,
      });
      if ("error" in started) throw await started.error;
      startup = started;
      session = this.deps.sessionManager.createSession(
        "agent",
        "pty",
        provider,
        cwd,
        startup.pid,
        name,
        pendingId,
        "proxy-hosted",
        nameLocked,
        { spawnCeiling: msg.permissionMode ?? "default" },
      );
    } catch (err) {
      startup?.abort();
      this.cleanupPendingHostedPtySession(pendingId);
      const error = err instanceof Error ? err.message : String(err);
      this.deps.relaySend(
        serializeControl({
          type: "session_create_response",
          requestId: msg.requestId,
          success: false,
          errorCode: ControlErrorCode.PROCESS_START_FAILED,
          error,
        }),
      );
      const providerEnv = this.deps.getProviderEnv();
      serviceLogger.warn(
        {
          provider,
          cwd,
          error,
          claudeBin: providerEnv.CLAUDE_BIN,
          codexBin: providerEnv.CODEX_BIN,
          kimiBin: providerEnv.KIMI_BIN,
          cursorBin: providerEnv.CURSOR_BIN,
          agyBin: providerEnv.AGY_BIN,
          grokBin: providerEnv.GROK_BIN,
          path: providerEnv.PATH,
        },
        "Hosted PTY session create failed",
      );
      return;
    }

    if (nativeSessionId) {
      if (provider === "claude") {
        this.deps.sessionManager.setClaudeSessionId(session.id, nativeSessionId);
      } else {
        this.deps.sessionManager.setHistorySessionId(session.id, nativeSessionId);
      }
    }
    this.deps.relaySend(
      serializeControl({
        type: "session_create_response",
        requestId: msg.requestId,
        success: true,
        sessionId: session.id,
        cwd: session.cwd,
        lastActive: session.updatedAt,
        name: session.name,
        nameLocked: session.nameLocked,
        kind: "agent",
        mode: "pty",
        provider,
        ptyOwner: "proxy-hosted",
      }),
    );
    if (provider === "claude") {
      this.deps.controlHandlers.pushCommandList(session.id, cwd);
    }
    this.deps.controlHandlers.pushFileTree(session.id, cwd);
    this.deps.broadcastSessionSync();
    this.deps.broadcastSessionList();
    serviceLogger.info({ sessionId: session.id, provider, cwd }, "Hosted PTY session created");
  }

  private cleanupPendingHostedPtySession(sessionId: string): void {
    rmSync(sessionPaths(sessionId).dir, { recursive: true, force: true });
    this.deps.cleanupHookContext(sessionId);
    this.deps.permissionBroker.cleanupSession(sessionId, "Hosted PTY failed to start");
    this.deps.agentStatusRegistry.delete(sessionId);
    serviceLogger.warn(
      { sessionId },
      "Cleaned up pending hosted PTY session after startup failure",
    );
  }

  private async createShellTerminalSession(msg: TerminalSessionCreateMessage): Promise<void> {
    const pendingId = nanoid();
    const cwd = resolveTerminalCwd();
    const requestedName = normalizeSessionName(msg.name);
    const nameLocked = requestedName !== undefined;
    const { cols, rows } = msg;
    const geometry = resolveInitialPtyGeometry({ cols, rows });
    let startup: TerminalWorkerHandle | undefined;
    try {
      const shell = resolveTerminalShell(msg.shell, this.deps.getProviderEnv());
      const shellFamily = getTerminalShellFamily(shell.command);
      const name = requestedName ?? shell.label ?? tildify(cwd);
      const started = this.deps.terminalWorkerSpawner.start({
        sessionId: pendingId,
        kind: "terminal",
        shell: shell.command,
        provider: "claude",
        cwd,
        name,
        ...geometry,
      });
      if ("error" in started) throw await started.error;
      startup = started;
      const session = this.deps.sessionManager.createSession(
        "terminal",
        "pty",
        "claude",
        cwd,
        startup.pid,
        name,
        pendingId,
        "proxy-hosted",
        nameLocked,
        shellFamily,
      );
      this.deps.relaySend(
        serializeControl({
          type: "session_create_response",
          requestId: msg.requestId,
          success: true,
          sessionId: session.id,
          cwd: session.cwd,
          lastActive: session.updatedAt,
          name: session.name,
          nameLocked: session.nameLocked,
          kind: "terminal",
          mode: "pty",
          provider: "claude",
          ptyOwner: "proxy-hosted",
          ...(shellFamily !== undefined ? { shellFamily } : {}),
        }),
      );
      this.deps.broadcastSessionSync();
      this.deps.broadcastSessionList();
      serviceLogger.info({ sessionId: session.id, cwd }, "Shell terminal session created");
    } catch (err) {
      startup?.abort();
      const error = err instanceof Error ? err.message : String(err);
      this.deps.relaySend(
        serializeControl({
          type: "session_create_response",
          requestId: msg.requestId,
          success: false,
          errorCode: ControlErrorCode.PROCESS_START_FAILED,
          error,
        }),
      );
      serviceLogger.warn({ cwd, error }, "Shell terminal session create failed");
    }
  }

  private pushHistoryMessages(sessionId: string, resumeSessionId: string): void {
    const provider = this.deps.sessionManager.getSession(sessionId)?.provider;
    readSessionMessagesPage(resumeSessionId, undefined, provider)
      .then((page) => {
        if (page.messages.length === 0) return;
        this.deps.relaySend(
          serializeControl({
            type: "session_history_messages",
            sessionId,
            messages: page.messages,
            hasMore: page.hasMore,
            ...(page.nextBefore !== undefined ? { nextBefore: page.nextBefore } : {}),
          }),
        );
        serviceLogger.info(
          {
            sessionId,
            resumeSessionId,
            messageCount: page.messages.length,
            hasMore: page.hasMore,
          },
          "History message page sent for resumed session",
        );
      })
      .catch((err) => {
        serviceLogger.warn(
          { sessionId, error: String(err) },
          "Failed to read session history page",
        );
      });
  }
}
