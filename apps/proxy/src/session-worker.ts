import { SessionControlError, sessionControlErrorMessage } from "./common/session-control-error.js";
import { kimiQuestion } from "./providers/kimi-question.js";
import { createServer, type Socket } from "node:net";
import {
  prepareLocalIpcEndpoint,
  removeLocalIpcEndpoint,
  setLocalIpcEndpointPermissions,
} from "./common/local-ipc-endpoint.js";
import {
  JsonSession,
  ToolWhitelist,
  createRelayApprovalStrategy,
  type ClaudePermissionMode,
} from "./worker/json-session.js";
import { CodexAppServerSession } from "./worker/codex-app-server-session.js";
import { CursorAcpSession, type CursorAcpExtensionDecision } from "./worker/cursor-acp-session.js";
import {
  AcpSession,
  AcpRpcError,
  isStandardAcpProvider,
  type AcpPermissionDecision,
  type AcpPermissionOption,
} from "./providers/acp-session.js";
import { createApprovalRequestIdFactory } from "./common/approval-request-id.js";
import { isSafeDevAnywhereApproval } from "./common/safe-da-command.js";
import { SeqCounter } from "./common/seq-counter.js";
import {
  WORKER_IPC_PROTOCOL_VERSION,
  serializeWorkerMsg,
  type WorkerMessage,
} from "./ipc/ipc-protocol.js";
import {
  acceptCurrentWorkerSocketMessage,
  releaseWorkerSocket,
  takeoverWorkerSocket,
} from "./ipc/worker-connection.js";
import { readServeConnection } from "./worker/serve-connection.js";
import type { ProviderHookContext, ProviderId } from "./providers/index.js";
import {
  ControlErrorCode,
  validToolCallId,
  isProviderId,
  type CursorAnswer,
  type CursorPrompt,
} from "@dev-anywhere/shared";
import {
  classifyCodexActiveWriterError,
  sanitizeProviderErrorTail,
} from "./common/codex-session-conflict.js";

// 参数格式: session-worker.ts <sessionId> <socketPath> [--provider <provider>] [--cwd <dir>] [--resume <id>] [-- provider args...]
const sessionId = process.argv[2];
const sockPath = process.argv[3];
const separatorIdx = process.argv.indexOf("--");
const providerArgs = separatorIdx >= 0 ? process.argv.slice(separatorIdx + 1) : [];

// 解析 -- 之前的可选参数
const preArgs = process.argv.slice(4, separatorIdx >= 0 ? separatorIdx : undefined);
function getArg(name: string): string | undefined {
  const idx = preArgs.indexOf(name);
  return idx >= 0 && idx + 1 < preArgs.length ? preArgs[idx + 1] : undefined;
}
function hasFlag(name: string): boolean {
  return preArgs.includes(name);
}
const workerCwd = getArg("--cwd");
const workerResume = getArg("--resume");
const workerPermissionMode = getArg("--permission-mode") as ClaudePermissionMode | undefined;
const workerStreamDelta = hasFlag("--stream-delta");
const workerHookUrl = getArg("--hook-url");
const workerHookMarker = getArg("--hook-marker");
const workerHookToken = process.env.DEV_ANYWHERE_HOOK_TOKEN;
const workerHookProvider = getArg("--hook-provider") as ProviderHookContext["provider"] | undefined;
const providerArg = getArg("--provider");

if (!sessionId || !sockPath) {
  console.error("Usage: session-worker <sessionId> <socketPath> [-- claudeArgs...]");
  process.exit(1);
}

if (!isProviderId(providerArg)) {
  console.error(
    providerArg === undefined
      ? "JSON worker provider is required"
      : `Unsupported JSON worker provider: ${providerArg}`,
  );
  process.exit(1);
}
const provider = providerArg;

const workerHook: ProviderHookContext | undefined =
  workerHookUrl && workerHookMarker && workerHookToken && workerHookProvider
    ? {
        provider: workerHookProvider,
        sessionId,
        hookUrl: workerHookUrl,
        marker: workerHookMarker,
        token: workerHookToken,
      }
    : undefined;

let serveSocket: Socket | null = null;
const queuedServeMessages: WorkerMessage[] = [];
let latestAcpCommandEvent: Extract<WorkerMessage, { type: "worker_event" }> | null = null;
let readyMessage: Extract<WorkerMessage, { type: "worker_ready" }> | null = null;
let providerReady = false;
let exiting = false;
let acpTurn: "chat" | "compact" | undefined;
const seqCounter = new SeqCounter(sessionId);
const whitelist = new ToolWhitelist();
const nextApprovalRequestId = createApprovalRequestIdFactory(sessionId);

const pendingApprovals = new Map<
  string,
  {
    resolve: (decision: WorkerApprovalDecision) => void;
    toolName: string;
    input: Record<string, unknown>;
    toolCallId?: string;
    options?: WorkerApprovalOption[];
    cursorPrompt?: CursorPrompt;
  }
>();

type WorkerApprovalOption = NonNullable<
  Extract<WorkerMessage, { type: "worker_approval_request" }>["options"]
>[number];

interface WorkerApprovalDecision {
  behavior: "allow" | "deny";
  message?: string;
  remember?: boolean;
  optionId?: string;
  cancelled?: boolean;
  cursorAnswer?: CursorAnswer;
}

function isAcpProvider(value: ProviderId): boolean {
  return value === "cursor" || isStandardAcpProvider(value);
}

function isAcpCommandEvent(
  msg: WorkerMessage,
): msg is Extract<WorkerMessage, { type: "worker_event" }> {
  if (
    msg.type !== "worker_event" ||
    (msg.event.type !== "kimi_acp" &&
      msg.event.type !== "cursor_acp" &&
      msg.event.type !== "grok_acp" &&
      msg.event.type !== "antigravity_acp")
  ) {
    return false;
  }
  const params = msg.event.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return false;
  const update = (params as Record<string, unknown>).update;
  return Boolean(
    update &&
    typeof update === "object" &&
    !Array.isArray(update) &&
    (update as Record<string, unknown>).sessionUpdate === "available_commands_update",
  );
}

function sendToServe(msg: WorkerMessage): void {
  if (isAcpCommandEvent(msg)) latestAcpCommandEvent = msg;
  if (!providerReady && msg.type !== "worker_startup_error" && msg.type !== "worker_exit") {
    if (!isAcpCommandEvent(msg) && msg.type !== "worker_approval_request") {
      queuedServeMessages.push(msg);
    }
    return;
  }
  if (serveSocket?.writable) {
    serveSocket.write(serializeWorkerMsg(msg));
    return;
  }
  if (isAcpCommandEvent(msg)) return;
  if (msg.type !== "worker_approval_request") {
    queuedServeMessages.push(msg);
  }
}

function flushQueuedServeMessages(): void {
  if (!serveSocket?.writable) return;
  while (queuedServeMessages.length > 0) {
    const msg = queuedServeMessages.shift();
    if (msg) serveSocket.write(serializeWorkerMsg(msg));
  }
}

function reportReady(message: Extract<WorkerMessage, { type: "worker_ready" }>): void {
  readyMessage = message;
  providerReady = true;
  replayServeState(serveSocket);
}

function currentActiveTurn(): "chat" | "compact" | undefined {
  if (session instanceof CodexAppServerSession || session instanceof JsonSession) {
    return session.getActiveTurnKind();
  }
  return acpTurn;
}

function replayServeState(socket: Socket | null): void {
  if (!socket?.writable || serveSocket !== socket) return;
  if (!providerReady || !readyMessage) return;

  socket.write(serializeWorkerMsg(readyMessage));
  pushControls();
  const activeTurn = currentActiveTurn();
  const queuedTurnStart = queuedServeMessages.some(
    (message) =>
      message.type === "worker_turn_started" ||
      (message.type === "worker_event" &&
        message.event.type === "codex_app_server" &&
        message.event.method === "turn/started"),
  );
  // If start happened on the previous connection, restore WORKING before replaying chunks. When
  // start itself is queued, preserve backlog order (previous result -> next start -> next chunks).
  if (activeTurn && !queuedTurnStart) {
    socket.write(
      serializeWorkerMsg({
        type: "worker_turn_started",
        ...(activeTurn === "compact" ? { compact: true } : {}),
      }),
    );
  }
  flushQueuedServeMessages();
  if (latestAcpCommandEvent && socket.writable) {
    socket.write(serializeWorkerMsg(latestAcpCommandEvent));
  }

  for (const [requestId, pending] of pendingApprovals) {
    socket.write(
      serializeWorkerMsg({
        type: "worker_approval_request",
        requestId,
        toolName: pending.toolName,
        ...(pending.toolCallId ? { toolCallId: pending.toolCallId } : {}),
        input: pending.input,
        ...(pending.options ? { options: pending.options } : {}),
        ...(pending.cursorPrompt ? { cursorPrompt: pending.cursorPrompt } : {}),
      }),
    );
  }
}

// 转发审批请求到 serve 进程，由 serve 进程通过 relay 转发到 web 客户端
const forwardToRelay = async (
  toolName: string,
  input: Record<string, unknown>,
  {
    options,
    cursorPrompt,
    toolCallId: callId,
    signal,
  }: {
    toolCallId?: string;
    options?: WorkerApprovalOption[];
    cursorPrompt?: CursorPrompt;
    signal?: AbortSignal;
  } = {},
): Promise<WorkerApprovalDecision> => {
  if (signal?.aborted) return { behavior: "deny", cancelled: true };
  const toolCallId = validToolCallId(callId ?? cursorPrompt?.toolCallId);
  return new Promise((resolve) => {
    const requestId = nextApprovalRequestId();
    const cancel = () => {
      if (!pendingApprovals.delete(requestId)) return;
      sendToServe({ type: "worker_approval_cancelled", requestId });
      resolve({ behavior: "deny", cancelled: true });
    };
    signal?.addEventListener("abort", cancel, { once: true });
    pendingApprovals.set(requestId, {
      resolve: (decision) => {
        signal?.removeEventListener("abort", cancel);
        resolve(decision);
      },
      toolName,
      input,
      options,
      cursorPrompt,
      toolCallId,
    });
    sendToServe({
      type: "worker_approval_request",
      requestId,
      toolName,
      input,
      ...(toolCallId ? { toolCallId } : {}),
      ...(options ? { options } : {}),
      ...(cursorPrompt ? { cursorPrompt } : {}),
    });
  });
};

// Claude/Codex own the permission-mode semantics. This strategy only resolves
// approval requests that the provider actually chose to surface.
const approvalStrategy = createRelayApprovalStrategy(whitelist, forwardToRelay);

function handleProviderEvent(event: Record<string, unknown>): void {
  // 从 system 事件中捕获 Claude 会话 ID 并通知 serve
  if (event.type === "system" && typeof event.session_id === "string") {
    sendToServe({
      type: "worker_native_session_id",
      provider: "claude",
      sessionId: event.session_id,
    });
  }

  const seq = seqCounter.next();
  sendToServe({
    type: "worker_event",
    seq,
    event: event as Record<string, unknown>,
  });
}

function handleAcpEvent(method: string, params: Record<string, unknown>): void {
  handleProviderEvent({
    type: `${provider}_acp`,
    method,
    params,
  });
}

function acpTurnStarted(): WorkerMessage {
  return { type: "worker_turn_started", ...(acpTurn === "compact" ? { compact: true } : {}) };
}

function finishAcpTurn(
  method: "session/prompt/result" | "session/prompt/error",
  params: Record<string, unknown>,
): void {
  const compact = acpTurn === "compact";
  acpTurn = undefined;
  handleAcpEvent(method, compact ? { ...params, compact } : params);
}

const acpPromptCallbacks = {
  onPromptStart(compact: boolean) {
    acpTurn = compact ? "compact" : "chat";
    sendToServe(acpTurnStarted());
  },
  onPromptComplete(response: Record<string, unknown>) {
    finishAcpTurn("session/prompt/result", { response });
  },
  onPromptError(error: Error) {
    finishAcpTurn("session/prompt/error", {
      message: sanitizeProviderErrorTail(error.message) || "ACP prompt failed",
    });
  },
};

function workerApprovalOptions(options: AcpPermissionOption[]): WorkerApprovalOption[] {
  return options.flatMap((option) => {
    const kind = option.kind.replace(/-/g, "_");
    if (
      kind !== "allow_once" &&
      kind !== "allow_always" &&
      kind !== "reject_once" &&
      kind !== "reject_always"
    ) {
      return [];
    }
    return [{ optionId: option.optionId, name: option.name, kind }];
  });
}

async function handleAcpPermissionRequest(
  request: {
    toolName: string;
    input: Record<string, unknown>;
    options: AcpPermissionOption[];
    toolCall: Record<string, unknown>;
  },
  signal: AbortSignal,
): Promise<AcpPermissionDecision> {
  if (provider === "kimi" && request.toolName === "AskUserQuestion" && request.options.length) {
    const question = kimiQuestion(request.input, request.options, request.toolCall.toolCallId);
    const decision = await forwardToRelay(request.toolName, request.input, {
      cursorPrompt: question.prompt,
      signal,
    });
    if (decision.cancelled) return { cancelled: true };
    return question.result(
      decision.cursorAnswer ??
        (decision.behavior === "deny" ? { type: "ask_question", outcome: "skipped" } : undefined),
    );
  }
  if (whitelist.has(request.toolName)) return { behavior: "allow_always" };
  if (isSafeDevAnywhereApproval(request.toolName, request.input)) return { behavior: "allow_once" };
  const options = workerApprovalOptions(request.options);
  // Keep the exact name and input for permission policy. Add the ACP presentation
  // hint only to the request forwarded to viewers.
  const input =
    Object.keys(request.input).length === 0 && typeof request.toolCall.kind === "string"
      ? { kind: request.toolCall.kind }
      : request.input;
  const decision = await forwardToRelay(request.toolName, input, {
    toolCallId: validToolCallId(request.toolCall.toolCallId),
    options: options.length > 0 ? options : undefined,
    signal,
  });
  if (decision.cancelled) return { cancelled: true };
  return {
    behavior:
      decision.behavior === "deny" ? "deny" : decision.remember ? "allow_always" : "allow_once",
    ...(decision.message ? { message: decision.message } : {}),
    ...(decision.optionId ? { optionId: decision.optionId } : {}),
  };
}

async function handleCursorExtensionRequest(request: {
  prompt: CursorPrompt;
  signal: AbortSignal;
}): Promise<CursorAcpExtensionDecision> {
  const toolName = request.prompt.type === "ask_question" ? "AskQuestion" : "CreatePlan";
  const decision = await forwardToRelay(
    toolName,
    {},
    { cursorPrompt: request.prompt, signal: request.signal },
  );
  if (decision.cancelled) return { cancelled: true };
  if (decision.cursorAnswer) return { answer: decision.cursorAnswer };
  if (request.prompt.type === "create_plan") {
    return {
      answer: {
        type: "create_plan",
        outcome: decision.behavior === "deny" ? "rejected" : "accepted",
        ...(decision.message ? { reason: decision.message } : {}),
      },
    };
  }
  return {
    answer: {
      type: "ask_question",
      outcome: decision.behavior === "deny" ? "skipped" : "cancelled",
      ...(decision.message ? { reason: decision.message } : {}),
    },
  };
}

function handleProviderExit(code: number): void {
  if (exiting) return;
  exiting = true;
  acpTurn = undefined;
  whitelist.clear();
  const errorTail = code === 0 ? "" : sanitizeProviderErrorTail(session.getStderr());
  sendToServe({
    type: "worker_exit",
    code,
    ...(errorTail ? { errorTail } : {}),
  });
  cleanup();
  process.exit(0);
}

const session =
  provider === "codex"
    ? new CodexAppServerSession({
        onExtensionRequest: handleCursorExtensionRequest,
        onControlsChange: pushControls,
        cwd: workerCwd,
        resumeSessionId: workerResume,
        permissionMode: workerPermissionMode,
        approvalStrategy,
        onEvent: handleProviderEvent,
        onThreadId: (threadId) => {
          sendToServe({
            type: "worker_native_session_id",
            provider: "codex",
            sessionId: threadId,
          });
        },
        onExit: handleProviderExit,
      })
    : isStandardAcpProvider(provider)
      ? new AcpSession({
          onExtensionRequest: handleCursorExtensionRequest,
          onControlsChange: pushControls,
          provider,
          cwd: workerCwd,
          resumeSessionId: workerResume,
          permissionMode: workerPermissionMode,
          onUpdate: (params) => handleAcpEvent("session/update", params),
          onPermissionRequest: handleAcpPermissionRequest,
          ...acpPromptCallbacks,
          onSessionId: (nativeSessionId) => {
            sendToServe({
              type: "worker_native_session_id",
              provider,
              sessionId: nativeSessionId,
            });
          },
          onProtocolError: (error) => console.error(`[worker] ${error.message}`),
          onProcessError: (error) => console.error(`[worker] ${error.message}`),
          onExit: handleProviderExit,
        })
      : provider === "cursor"
        ? new CursorAcpSession({
            onControlsChange: pushControls,
            cwd: workerCwd,
            resumeSessionId: workerResume,
            permissionMode: workerPermissionMode,
            onUpdate: (params) => handleAcpEvent("session/update", params),
            onNotification: (method, params) => {
              if (method !== "session/update") handleAcpEvent(method, params);
            },
            onPermissionRequest: handleAcpPermissionRequest,
            onExtensionRequest: handleCursorExtensionRequest,
            ...acpPromptCallbacks,
            onSessionId: (cursorSessionId) => {
              sendToServe({
                type: "worker_native_session_id",
                provider: "cursor",
                sessionId: cursorSessionId,
              });
            },
            onProtocolError: (error) => console.error(`[worker] ${error.message}`),
            onProcessError: (error) => console.error(`[worker] ${error.message}`),
            onExit: handleProviderExit,
          })
        : new JsonSession({
            onControlsChange: pushControls,
            claudeArgs: providerArgs,
            cwd: workerCwd,
            resumeSessionId: workerResume,
            permissionMode: workerPermissionMode,
            includePartialMessages: workerStreamDelta,
            hook: workerHook,
            approvalStrategy,
            onEvent: handleProviderEvent,
            onExit: handleProviderExit,
          });

function pushControls(): void {
  if (!providerReady || !serveSocket?.writable) return;
  serveSocket.write(
    serializeWorkerMsg({
      type: "worker_controls_push",
      controls: session.getControls(),
      ...(session instanceof CodexAppServerSession ? { commands: session.getCommands() } : {}),
    }),
  );
}

type ControlRequest = Extract<WorkerMessage, { type: "worker_set_model" | "worker_compact" }>;
let updatingModel: Promise<void> | undefined;

async function handleControl(msg: ControlRequest, socket: Socket): Promise<void> {
  const action = msg.type === "worker_set_model" ? "set_model" : "compact";
  const respond = (error?: string) => {
    if (serveSocket !== socket || !socket.writable) return;
    socket.write(
      serializeWorkerMsg({
        type: "worker_control_response",
        requestId: msg.requestId,
        action,
        success: !error,
        ...(error ? { error } : { controls: session.getControls() }),
      }),
    );
  };
  try {
    if (updatingModel || pendingApprovals.size || acpTurn)
      throw new SessionControlError(
        msg.type === "worker_compact" ? "请在会话空闲时压缩上下文" : "会话正忙，请稍后重试",
      );
    if (msg.type === "worker_set_model") {
      updatingModel = session.setModel(msg.modelId, msg.reasoningEffort);
      try {
        await updatingModel;
      } finally {
        updatingModel = undefined;
      }
    } else {
      await session.compact();
    }
    respond();
  } catch (error) {
    respond(sessionControlErrorMessage(error));
  }
}

async function interruptWorkerTurn(): Promise<void> {
  try {
    if (!(await session.interruptCurrentTurn())) {
      console.error(`[worker] interrupt requested but ${provider} had no active turn`);
      return;
    }
    if (isAcpProvider(provider)) {
      acpTurn = undefined;
      rejectAllPendingApprovals("Turn interrupted", true);
    }
    sendToServe({ type: "worker_interrupted" });
  } catch (error) {
    // A rejected interrupt RPC can race with completion. Keep the worker alive
    // for the provider's actual turn result instead of inventing an interruption.
    const message = error instanceof Error ? error.message : String(error);
    console.error("[worker] interrupt failed:", sanitizeProviderErrorTail(message));
  }
}

function handleServeConnection(socket: Socket): void {
  readServeConnection(socket, sessionId, {
    onAccepted: () => {
      const previousServeSocket = serveSocket;
      serveSocket = socket;
      takeoverWorkerSocket(previousServeSocket, socket);
      socket.write(
        serializeWorkerMsg({
          type: "worker_protocol_hello",
          capabilities: { sessionControls: true },
          protocolVersion: WORKER_IPC_PROTOCOL_VERSION,
          sessionId,
          provider,
          pid: process.pid,
        }),
      );
      replayServeState(socket);
    },
    onMessage: (msg: WorkerMessage) => {
      if (!acceptCurrentWorkerSocketMessage(serveSocket, socket)) return;
      if (!providerReady && msg.type !== "worker_stop") {
        console.error(`[worker] serve message ${msg.type} arrived before provider readiness`);
        socket.destroy();
        return;
      }
      switch (msg.type) {
        case "worker_set_model":
        case "worker_compact":
          void handleControl(msg, socket);
          break;
        case "worker_input":
          // A different client can send while Claude is rotating its child.
          if (updatingModel) {
            const send = () => {
              session.sendMessage(msg.content);
            };
            void updatingModel.then(send, send);
          } else session.sendMessage(msg.content);
          break;
        case "worker_interrupt":
          void interruptWorkerTurn();
          break;
        case "worker_stop":
          session.stop();
          break;
        case "worker_approval_response": {
          const pending = pendingApprovals.get(msg.requestId);
          if (pending) {
            pending.resolve({
              behavior: msg.behavior,
              ...(msg.message ? { message: msg.message } : {}),
              ...(msg.remember ? { remember: true } : {}),
              ...(msg.optionId ? { optionId: msg.optionId } : {}),
              ...(msg.cursorAnswer ? { cursorAnswer: msg.cursorAnswer } : {}),
            });
            pendingApprovals.delete(msg.requestId);
          }
          break;
        }
        case "worker_whitelist_add":
          whitelist.add(msg.toolName);
          break;
        default:
          console.error(`[worker] invalid serve-to-worker message type: ${msg.type}`);
          socket.destroy();
      }
    },
    onError: (err) => {
      // worker 进程没有 pino logger，console.error 经 ipc-protocol 捕获到 stderr。
      // 同样不让单条 schema 错误升级成 socket close。
      console.error(`[worker] serve IPC message dropped: ${err.message}`);
    },
  });

  socket.on("close", () => {
    serveSocket = releaseWorkerSocket(serveSocket, socket, () => {
      rejectAllPendingApprovals("Serve connection closed");
    });
  });
  socket.on("error", () => {
    serveSocket = releaseWorkerSocket(serveSocket, socket, () => {
      rejectAllPendingApprovals("Serve connection error");
    });
  });
}

// serve socket 断开时：所有未决 approval 立即按 deny 落盘。deny 是安全默认值（不执行操作），
// 防止 worker 在 approvalStrategy 里永久 await 一个永不 resolve 的 Promise，从而把 claude
// 进程拖入死锁状态直到 60s reaper。
function rejectAllPendingApprovals(reason: string, cancelled = false): void {
  if (pendingApprovals.size === 0) return;
  for (const [, pending] of pendingApprovals) {
    pending.resolve({
      behavior: "deny",
      message: reason,
      ...(cancelled ? { cancelled: true } : {}),
    });
  }
  pendingApprovals.clear();
}

prepareLocalIpcEndpoint(sockPath);
removeLocalIpcEndpoint(sockPath);

const server = createServer((socket) => {
  handleServeConnection(socket);
});

function cleanup(): void {
  server.close();
  try {
    removeLocalIpcEndpoint(sockPath);
  } catch {
    // socket 文件可能已被删除
  }
}

process.on("SIGTERM", () => {
  session.stop();
});

server.listen(sockPath, () => {
  setLocalIpcEndpointPermissions(sockPath);
  const pid = session.start();
  if (!Number.isFinite(pid) || pid <= 0) {
    console.error("[worker] provider process failed to start: missing child pid");
    handleProviderExit(1);
    return;
  }
  if (provider === "codex" && session instanceof CodexAppServerSession) {
    void session
      .waitUntilReady()
      .then((threadId) => {
        reportReady({
          type: "worker_ready",
          pid,
          nativeSession: { provider: "codex", sessionId: threadId },
        });
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const failureOutput = `${message}\n${session.getStderr()}`;
        const diagnostic =
          sanitizeProviderErrorTail(failureOutput) || "Codex app-server 初始化失败";
        const activeWriter = classifyCodexActiveWriterError(failureOutput);
        sendToServe({
          type: "worker_startup_error",
          provider: "codex",
          message: diagnostic,
          ...(activeWriter
            ? {
                errorCode: ControlErrorCode.SESSION_ALREADY_ACTIVE,
                nativeSessionId: activeWriter.threadId,
              }
            : {}),
        });
        console.error(`[worker] Codex app-server failed to initialize: ${diagnostic}`);
        void session.stop(0).finally(() => handleProviderExit(1));
      });
  } else if (isStandardAcpProvider(provider) && session instanceof AcpSession) {
    void session
      .waitUntilReady()
      .then((nativeSessionId) => {
        reportReady({
          type: "worker_ready",
          pid,
          nativeSession: { provider, sessionId: nativeSessionId },
        });
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const diagnostic =
          sanitizeProviderErrorTail(`${message}\n${session.getStderr()}`) || "ACP 初始化失败";
        sendToServe({
          type: "worker_startup_error",
          provider,
          message: diagnostic,
          ...(provider === "antigravity" && err instanceof AcpRpcError && err.code === -32000
            ? { errorCode: ControlErrorCode.PROVIDER_AUTH_REQUIRED }
            : {}),
        });
        console.error(`[worker] ${provider} ACP failed to initialize: ${diagnostic}`);
        void session.stop(0).finally(() => handleProviderExit(1));
      });
  } else if (provider === "cursor" && session instanceof CursorAcpSession) {
    void session
      .waitUntilReady()
      .then((cursorSessionId) => {
        reportReady({
          type: "worker_ready",
          pid,
          nativeSession: { provider: "cursor", sessionId: cursorSessionId },
        });
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const diagnostic =
          sanitizeProviderErrorTail(`${message}\n${session.getStderr()}`) ||
          "Cursor ACP 初始化失败";
        sendToServe({
          type: "worker_startup_error",
          provider: "cursor",
          message: diagnostic,
        });
        console.error(`[worker] Cursor ACP failed to initialize: ${diagnostic}`);
        void session.stop(0).finally(() => handleProviderExit(1));
      });
  } else {
    reportReady({ type: "worker_ready", pid });
  }
});
