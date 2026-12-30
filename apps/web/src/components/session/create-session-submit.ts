import {
  ControlErrorCode,
  SESSION_CREATE_CLIENT_TIMEOUT_MS,
  type AgentCliStatus,
  type ControlErrorCodeType,
  type ProviderId,
  type RelayControlMessage,
  type SessionInfo,
  type TerminalShell,
} from "@dev-anywhere/shared";
import { PROVIDER_LABEL } from "@/lib/session-provider";
import { chatRoute } from "@/lib/chat-route";

export type SessionMode = "pty" | "json";
export type { ProviderId } from "@dev-anywhere/shared";
export { PROVIDER_LABEL };
export type PermissionMode = "default" | "auto" | "acceptEdits" | "plan" | "bypassPermissions";

const MISSING_CWD_PREFIX = "工作目录不存在或不可访问:";

export const PERMISSION_MODE_OPTIONS: Array<{ value: PermissionMode; label: string }> = [
  { value: "default", label: "严格审批" },
  { value: "auto", label: "自动判定" },
  { value: "acceptEdits", label: "自动接受编辑" },
  { value: "plan", label: "只读规划" },
  { value: "bypassPermissions", label: "跳过全部审批" },
];

export const CODEX_PERMISSION_MODE_OPTIONS: Array<{ value: PermissionMode; label: string }> = [
  { value: "auto", label: "按需审批" },
  { value: "bypassPermissions", label: "跳过全部审批" },
];

export const KIMI_PERMISSION_MODE_OPTIONS: Array<{ value: PermissionMode; label: string }> = [
  { value: "default", label: "手工审批" },
  { value: "auto", label: "自动审批" },
  { value: "plan", label: "只读规划" },
  { value: "bypassPermissions", label: "全自动" },
];

export const CURSOR_PERMISSION_MODE_OPTIONS: Array<{ value: PermissionMode; label: string }> = [
  { value: "default", label: "命令审批" },
  { value: "auto", label: "智能自动" },
  { value: "plan", label: "只读规划" },
  { value: "bypassPermissions", label: "跳过全部审批" },
];

/**
 * Cursor 聊天模式（ACP）的权限选项：不含“智能自动”。
 * 终端模式的“智能自动”是 `agent --auto-review`（Cursor 服务端分类器只放行安全调用），
 * 而 `agent acp` 不接受该参数，ACP 也没有对应模式；若在聊天里提供，实际会变成全部放行，
 * 与选项含义不符。Proxy 端的 resolveCursorAcpMode 也会拒绝 `auto`，两边需保持一致。
 */
export const CURSOR_CHAT_PERMISSION_MODE_OPTIONS = CURSOR_PERMISSION_MODE_OPTIONS.filter(
  (option) => option.value !== "auto",
);

export const GROK_PERMISSION_MODE_OPTIONS: Array<{ value: PermissionMode; label: string }> = [
  { value: "default", label: "按需审批" },
  { value: "plan", label: "计划模式" },
  { value: "bypassPermissions", label: "自动批准工具" },
];

export function antigravityPermissionOptions(mode: SessionMode) {
  return PERMISSION_MODE_OPTIONS.map((option) =>
    option.value === "default"
      ? { ...option, label: mode === "pty" ? "CLI 默认" : "按需审批" }
      : option,
  );
}

export function providerSupportsChatMode(_provider: ProviderId): boolean {
  return true;
}

type SessionCreateResponse = Extract<RelayControlMessage, { type: "session_create_response" }>;

interface CreateSessionRelay {
  createSession(
    request: {
      kind: "agent";
      cwd: string;
      name?: string;
      mode: SessionMode;
      provider: ProviderId;
      permissionMode: PermissionMode;
    },
    timeoutMs?: number,
  ): Promise<SessionCreateResponse>;
}

interface CreateTerminalRelay {
  createSession(
    request: {
      kind: "terminal";
      mode: "pty";
      shell?: TerminalShell;
      name?: string;
    },
    timeoutMs?: number,
  ): Promise<SessionCreateResponse>;
}

interface CreateSessionFormSnapshot {
  cwd: string;
  name: string;
  mode: SessionMode;
  provider: ProviderId;
  permissionMode: PermissionMode;
}

type CreateSessionSubmitResult =
  | { type: "validation_error"; message: string }
  | { type: "relay_missing"; message: string }
  | { type: "provider_unavailable"; message: string }
  | { type: "missing_cwd"; message: string; path: string }
  | { type: "create_error"; message: string }
  | { type: "exception"; message: string }
  | { type: "success"; session: SessionInfo; route: string };

type CreateTerminalSubmitResult =
  | { type: "relay_missing"; message: string }
  | { type: "create_error"; message: string }
  | { type: "exception"; message: string }
  | { type: "success"; session: SessionInfo; route: string };

export function extractMissingCwd(error: string, errorCode?: ControlErrorCodeType): string | null {
  if (errorCode !== ControlErrorCode.PATH_NOT_FOUND || !error.startsWith(MISSING_CWD_PREFIX)) {
    return null;
  }
  const path = error.slice(MISSING_CWD_PREFIX.length).trim();
  return path || null;
}

export function providerStatus(
  provider: ProviderId,
  agentCli: AgentCliStatus | null,
): { label: string; disabled: boolean; title?: string } {
  if (!agentCli) {
    return { label: "检测中", disabled: true };
  }
  const status = agentCli[provider];
  if (status.available) {
    return { label: "可用", disabled: false, title: status.command };
  }
  if (status.notReported) {
    return { label: "未上报", disabled: true, title: status.error };
  }
  return { label: "未找到", disabled: true, title: status.error };
}

export function normalizePermissionModeForProvider(
  provider: ProviderId,
  permissionMode: PermissionMode,
  mode: SessionMode = "pty",
): PermissionMode {
  if (provider === "codex") {
    return CODEX_PERMISSION_MODE_OPTIONS.some((option) => option.value === permissionMode)
      ? permissionMode
      : "auto";
  }
  if (provider === "kimi") {
    return KIMI_PERMISSION_MODE_OPTIONS.some((option) => option.value === permissionMode)
      ? permissionMode
      : "default";
  }
  if (provider === "cursor") {
    const options =
      mode === "json" ? CURSOR_CHAT_PERMISSION_MODE_OPTIONS : CURSOR_PERMISSION_MODE_OPTIONS;
    return options.some((option) => option.value === permissionMode) ? permissionMode : "default";
  }
  if (provider === "grok") {
    return GROK_PERMISSION_MODE_OPTIONS.some((option) => option.value === permissionMode)
      ? permissionMode
      : "default";
  }
  return permissionMode;
}

export async function submitSessionCreate({
  relay,
  proxyId,
  agentCli,
  form,
  timeoutMs = SESSION_CREATE_CLIENT_TIMEOUT_MS,
}: {
  relay: CreateSessionRelay | null | undefined;
  proxyId?: string | null;
  agentCli: AgentCliStatus | null;
  form: CreateSessionFormSnapshot;
  timeoutMs?: number;
}): Promise<CreateSessionSubmitResult> {
  const targetCwd = form.cwd.trim();
  if (!targetCwd) {
    return { type: "validation_error", message: "请输入工作目录" };
  }
  if (!relay) {
    return { type: "relay_missing", message: "请先连接开发机" };
  }

  const status = providerStatus(form.provider, agentCli);
  if (status.disabled) {
    const reason = agentCli?.[form.provider]?.error;
    return {
      type: "provider_unavailable",
      message: reason
        ? `${PROVIDER_LABEL[form.provider]} 不可用：${reason}`
        : `${PROVIDER_LABEL[form.provider]} 暂不可用`,
    };
  }

  const submittedMode = providerSupportsChatMode(form.provider) ? form.mode : "pty";
  const submittedProvider = form.provider;
  const submittedName = form.name.trim();

  try {
    const response = await relay.createSession(
      {
        kind: "agent",
        cwd: targetCwd,
        name: submittedName || undefined,
        mode: submittedMode,
        provider: submittedProvider,
        permissionMode: form.permissionMode,
      },
      timeoutMs,
    );

    if (!response.success) {
      const missingPath = extractMissingCwd(response.error, response.errorCode);
      if (missingPath) {
        return { type: "missing_cwd", path: missingPath, message: "找不到这个工作目录" };
      }
      return { type: "create_error", message: `创建失败：${response.error}` };
    }
    if (response.kind !== "agent") {
      return { type: "create_error", message: "创建失败：开发机返回了错误的会话类型" };
    }

    const resolvedName = response.name?.trim() || undefined;
    const common = {
      sessionId: response.sessionId,
      kind: "agent" as const,
      name: resolvedName,
      ...(response.nameLocked !== undefined ? { nameLocked: response.nameLocked } : {}),
      state: "idle" as const,
      cwd: response.cwd,
      lastActive: response.lastActive,
      provider: response.provider,
    };
    const session: SessionInfo =
      response.mode === "pty"
        ? { ...common, mode: "pty", ptyOwner: response.ptyOwner }
        : { ...common, mode: "json" };
    return {
      type: "success",
      session,
      route: chatRoute(response.sessionId, response.mode, proxyId),
    };
  } catch (err) {
    return { type: "exception", message: err instanceof Error ? err.message : String(err) };
  }
}

export async function submitTerminalCreate({
  relay,
  proxyId,
  shell,
  timeoutMs = SESSION_CREATE_CLIENT_TIMEOUT_MS,
}: {
  relay: CreateTerminalRelay | null | undefined;
  proxyId?: string | null;
  shell?: TerminalShell;
  timeoutMs?: number;
}): Promise<CreateTerminalSubmitResult> {
  if (!relay) {
    return { type: "relay_missing", message: "请先连接开发机" };
  }

  try {
    const response = await relay.createSession(
      {
        kind: "terminal",
        mode: "pty",
        ...(shell ? { shell } : {}),
      },
      timeoutMs,
    );

    if (!response.success) {
      return { type: "create_error", message: `创建终端失败：${response.error}` };
    }
    if (response.kind !== "terminal") {
      return { type: "create_error", message: "创建终端失败：开发机返回了错误的会话类型" };
    }

    const session: SessionInfo = {
      sessionId: response.sessionId,
      kind: "terminal",
      name: response.name?.trim() || undefined,
      ...(response.shellFamily !== undefined ? { shellFamily: response.shellFamily } : {}),
      ...(response.nameLocked !== undefined ? { nameLocked: response.nameLocked } : {}),
      state: "idle",
      cwd: response.cwd,
      lastActive: response.lastActive,
      mode: "pty",
      provider: response.provider,
      ptyOwner: response.ptyOwner,
    };
    return { type: "success", session, route: chatRoute(response.sessionId, "pty", proxyId) };
  } catch (err) {
    return { type: "exception", message: err instanceof Error ? err.message : String(err) };
  }
}
