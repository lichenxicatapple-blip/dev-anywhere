import { z } from "zod";
import { providerValues, ptyOwnerValues } from "../constants/enums.js";
import { ptySemanticStateValues } from "../constants/pty.js";
import { ActiveSessionLayoutSchema } from "../active-session-layout.js";
import { IdSchema } from "./id.js";

export const TerminalShellFamilySchema = z.enum(["bash", "zsh", "fish", "powershell", "cmd"]);
export type TerminalShellFamily = z.infer<typeof TerminalShellFamilySchema>;

export const sessionStateValues = [
  "idle",
  "working",
  "compacting",
  "waiting_approval",
  "error",
  "terminated",
] as const;
const agentStatusPhaseValues = [
  "idle",
  "thinking",
  "tool_use",
  "outputting",
  "waiting_permission",
  "error",
] as const;

/**
 * 在所有会话协议中复用同一组身份约束。调用方只提供自身的公共字段，
 * 这里负责约束三种合法的会话形态，同时剥离不认识的描述字段。
 */
export function createSessionIdentitySchema<T extends z.ZodRawShape>(commonFields: T) {
  return z.union([
    z.object({
      ...commonFields,
      kind: z.literal("agent"),
      mode: z.literal("json"),
      parentSessionId: IdSchema.optional(),
      parentProxyId: IdSchema.optional(),
      parentName: z.string().max(256).optional(),
      parentMode: z.enum(["json", "pty"]).optional(),
      approvalSince: z.number().int().nonnegative().optional(),
      provider: z.enum(providerValues),
      ptyOwner: z.never().optional(),
    }),
    z.object({
      ...commonFields,
      kind: z.literal("agent"),
      mode: z.literal("pty"),
      provider: z.enum(providerValues),
      ptyOwner: z.enum(ptyOwnerValues),
    }),
    z.object({
      ...commonFields,
      kind: z.literal("terminal"),
      mode: z.literal("pty"),
      provider: z.literal("claude"),
      ptyOwner: z.literal("proxy-hosted"),
      shellFamily: TerminalShellFamilySchema.optional(),
    }),
  ]);
}

// 会话信息，用于会话列表展示
// lastActive: 最近一次状态变更或运行时活动时间戳 (ms)，用于列表“最近活动 N 分钟前”显示。
export const SessionInfoSchema = createSessionIdentitySchema({
  sessionId: IdSchema,
  name: z.string().optional(),
  // cwd 只用于展示完整路径/tooltip，不作为前端路由或权限判断来源。
  cwd: z.string(),
  // true 表示 name 是用户显式命名，PTY UI 不再让 OSC terminal_title 覆盖它。
  nameLocked: z.boolean().optional(),
  state: z.enum(sessionStateValues),
  lastActive: z.number(),
});
export type SessionInfo = z.infer<typeof SessionInfoSchema>;

// A bounded diagnostic record, separate from the list of running sessions.
export const SessionExitInfoSchema = z.object({
  sessionId: IdSchema,
  endedAt: z.number().int().nonnegative(),
  reason: z.enum(["process-exit", "connection-lost", "user-terminated"]),
  kind: z.enum(["agent", "terminal"]),
  provider: z.enum(providerValues),
  exitCode: z.number().int().optional(),
  details: z.string().max(2048).optional(),
});
export type SessionExitInfo = z.infer<typeof SessionExitInfoSchema>;

// Remote children are navigation summaries only. They are never local writers.
const RemoteSubagentSchema = z
  .object({
    relationId: IdSchema,
    sessionId: IdSchema,
    provider: z.enum(providerValues),
    parentSessionId: IdSchema,
    name: z.string().max(256).optional(),
    state: z.enum(sessionStateValues),
    approvalSince: z.number().int().nonnegative().optional(),
    proxyId: IdSchema,
    proxyName: z.string().max(256),
    proxyOnline: z.boolean(),
    closing: z.boolean(),
  })
  .strict();
export type RemoteSubagent = z.infer<typeof RemoteSubagentSchema>;

// 会话列表
export const SessionListPayloadSchema = z.object({
  sessions: z.array(SessionInfoSchema),
  remoteSubagents: z.array(RemoteSubagentSchema).optional(),
  subagentRevision: z.number().int().nonnegative().optional(),
  layout: ActiveSessionLayoutSchema.optional(),
  recentExits: z.array(SessionExitInfoSchema).max(50).optional(),
});

export type SessionListPayload = z.infer<typeof SessionListPayloadSchema>;

// 会话状态变更
// lastActive: 触发本次状态迁移或活动刷新的时间戳 (ms)，用于列表相对时间显示。
export const SessionStatusPayloadSchema = z.object({
  sessionId: IdSchema,
  state: z.enum(sessionStateValues),
  lastActive: z.number(),
});

export type SessionStatusPayload = z.infer<typeof SessionStatusPayloadSchema>;

// PTY 语义状态事件，描述当前 PTY 处于何种状态
export const PtyStatePayloadSchema = z.object({
  state: z.enum(ptySemanticStateValues),
  seq: z.number().int().nonnegative(),
  title: z.string().optional(),
  tool: z.string().optional(),
});
export type PtyStatePayload = z.infer<typeof PtyStatePayloadSchema>;

export const AgentStatusPayloadSchema = z.object({
  provider: z.enum(providerValues),
  phase: z.enum(agentStatusPhaseValues),
  seq: z.number().int().nonnegative(),
  updatedAt: z.number(),
  toolName: z.string().optional(),
  toolInput: z.record(z.string(), z.unknown()).optional(),
  permissionRequest: z
    .object({
      requestId: IdSchema,
      toolName: z.string(),
      input: z.record(z.string(), z.unknown()),
    })
    .optional(),
  permissionResolution: z
    .object({
      requestId: IdSchema,
      outcome: z.enum(["allow", "deny"]),
    })
    .optional(),
  summary: z.string().optional(),
});
export type AgentStatusPayload = z.infer<typeof AgentStatusPayloadSchema>;
