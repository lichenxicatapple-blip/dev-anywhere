import { homedir } from "node:os";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  ControlErrorCode,
  providerValues,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import type { ControlMessageHandlers } from "./handlers/control-messages.js";
import type { RelaySend } from "./relay-router-types.js";
import type { SessionManager } from "./session-manager.js";
import { SourceControlError } from "./source-control/git-runner.js";
import { getCommitFiles, getDiff, getStatus } from "./source-control/source-control-service.js";
import { serviceLogger } from "../common/logger.js";
import { listTerminalShells } from "../common/terminal-shell.js";
import { listFileSystemRoots } from "../common/filesystem-roots.js";
import { saveAgentCliPath } from "../common/config.js";
import { detectAgentCliStatus } from "../providers/index.js";
import type { ProviderId } from "../providers/types.js";

interface RelayResourceHandlersDeps {
  relaySend: RelaySend;
  controlHandlers: ControlMessageHandlers;
  sessionManager: SessionManager;
  getProviderEnv: () => NodeJS.ProcessEnv;
  getAgentCliSuggestions: () => Partial<Record<ProviderId, string[]>>;
  setAgentCliPath: (provider: ProviderId, path: string) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validateExecutablePath(path: string): string {
  const normalized = path.trim();
  if (!isAbsolute(normalized)) throw new Error("CLI 路径必须是绝对路径");
  const stat = statSync(normalized);
  if (!stat.isFile()) throw new Error("CLI 路径不是可执行文件");
  accessSync(normalized, constants.X_OK);
  return normalized;
}

export class RelayResourceHandlers {
  constructor(private readonly deps: RelayResourceHandlersDeps) {}

  async onProxyInfoRequest(msg: ControlMessage<"proxy_info_request">): Promise<void> {
    const env = this.deps.getProviderEnv();
    const terminalShells = listTerminalShells(env);
    this.deps.relaySend(
      serializeControl({
        type: "proxy_info",
        requestId: msg.requestId,
        homePath: homedir() || "/",
        ...(terminalShells !== undefined ? { terminalShells } : {}),
        agentCli: detectAgentCliStatus(env, {
          suggestions: this.deps.getAgentCliSuggestions(),
        }),
      }),
    );
  }

  onAgentCliConfigUpdate(msg: ControlMessage<"agent_cli_config_update">): void {
    const { requestId, provider } = msg;
    const rawPath = msg.path;

    if (!providerValues.includes(provider)) {
      this.deps.relaySend(
        serializeControl({
          type: "agent_cli_config_update_response",
          requestId,
          provider: "claude",
          errorCode: ControlErrorCode.PROVIDER_UNSUPPORTED,
          error: "Unsupported Agent CLI.",
        }),
      );
      return;
    }

    try {
      const path = validateExecutablePath(rawPath ?? "");
      saveAgentCliPath(provider, path);
      this.deps.setAgentCliPath(provider, path);
      const agentCli = detectAgentCliStatus(this.deps.getProviderEnv(), {
        suggestions: this.deps.getAgentCliSuggestions(),
      });
      this.deps.relaySend(
        serializeControl({
          type: "agent_cli_config_update_response",
          requestId,
          provider,
          agentCli,
        }),
      );
      serviceLogger.info({ provider, path }, "Agent CLI path updated");
    } catch (err) {
      const error = errorMessage(err);
      this.deps.relaySend(
        serializeControl({
          type: "agent_cli_config_update_response",
          requestId,
          provider,
          errorCode: ControlErrorCode.INVALID_PATH,
          error,
        }),
      );
      serviceLogger.warn({ provider, path: rawPath, error }, "Agent CLI path update rejected");
    }
  }

  async onFileSystemRootsRequest(msg: ControlMessage<"filesystem_roots_request">): Promise<void> {
    try {
      const roots = await listFileSystemRoots();
      this.deps.relaySend(
        serializeControl({
          type: "filesystem_roots_response",
          requestId: msg.requestId,
          roots,
        }),
      );
    } catch (err) {
      const error = errorMessage(err);
      serviceLogger.warn({ error }, "Filesystem root listing failed");
      this.deps.relaySend(
        serializeControl({
          type: "filesystem_roots_response",
          requestId: msg.requestId,
          roots: [],
          errorCode: ControlErrorCode.UNKNOWN,
          error: "无法读取磁盘位置",
        }),
      );
    }
  }

  onDirListRequest(msg: ControlMessage<"dir_list_request">): void {
    this.deps.controlHandlers.handleDirListRequest({
      path: msg.path ?? "",
      requestId: msg.requestId,
      includeHidden: msg.includeHidden,
    });
  }

  onDirCreateRequest(msg: ControlMessage<"dir_create_request">): void {
    this.deps.controlHandlers.handleDirCreateRequest({
      path: msg.path ?? "",
      requestId: msg.requestId,
    });
  }

  private async sourceControlQuery<T>(sessionId: string, read: (cwd: string) => Promise<T>) {
    const cwd = this.deps.sessionManager.getSession(sessionId)?.cwd;
    if (!cwd) {
      return {
        errorCode: ControlErrorCode.SESSION_NOT_FOUND,
        error: "Session not found or cwd unavailable",
      };
    }
    try {
      return await read(cwd);
    } catch (error) {
      return error instanceof SourceControlError
        ? { errorCode: error.code, error: error.message }
        : { errorCode: ControlErrorCode.UNKNOWN, error: "Git query failed" };
    }
  }

  async onSourceControlStatusRequest(msg: ControlMessage<"source_control_status_request">) {
    const { requestId, sessionId } = msg;
    const result = await this.sourceControlQuery(sessionId, (cwd) => getStatus(cwd, msg));
    this.deps.relaySend(
      serializeControl({
        type: "source_control_status_response",
        requestId,
        sessionId,
        available: false,
        staged: [],
        unstaged: [],
        totalChangedCount: 0,
        commits: [],
        ...result,
      }),
    );
  }

  async onSourceControlCommitFilesRequest(
    msg: ControlMessage<"source_control_commit_files_request">,
  ) {
    const { requestId, sessionId, oid, worktreePath } = msg;
    const result = await this.sourceControlQuery(sessionId, (cwd) =>
      getCommitFiles(cwd, oid, worktreePath),
    );
    this.deps.relaySend(
      serializeControl({
        type: "source_control_commit_files_response",
        requestId,
        sessionId,
        oid,
        files: [],
        ...result,
      }),
    );
  }

  async onSourceControlDiffRequest(msg: ControlMessage<"source_control_diff_request">) {
    const { requestId, sessionId, target, path, oldPath, status } = msg;
    const result = await this.sourceControlQuery(sessionId, async (cwd) => ({
      diff: await getDiff(cwd, msg),
    }));
    this.deps.relaySend(
      serializeControl({
        type: "source_control_diff_response",
        requestId,
        sessionId,
        target,
        path,
        oldPath,
        status,
        ...result,
      }),
    );
  }

  onSessionResourcesRequest(msg: ControlMessage<"session_resources_request">): void {
    const sid = msg.sessionId;
    if (!sid) return;

    const session = this.deps.sessionManager.getSession(sid);
    if (!session?.cwd) {
      serviceLogger.warn({ sessionId: sid }, "Session resources request: no cwd available");
      this.deps.relaySend(
        serializeControl({
          type: "session_resources_response",
          requestId: msg.requestId,
          sessionId: sid,
          commands: [],
          groups: [],
          errorCode: ControlErrorCode.SESSION_NOT_FOUND,
          error: "Session not found or cwd unavailable",
        }),
      );
      return;
    }
    this.deps.controlHandlers.handleSessionResourcesRequest({
      sessionId: sid,
      requestId: msg.requestId,
      workDir: session.cwd,
      includeCommands: session.provider === "claude",
    });
    serviceLogger.info({ sessionId: sid, cwd: session.cwd }, "Session resources requested");
  }
}
