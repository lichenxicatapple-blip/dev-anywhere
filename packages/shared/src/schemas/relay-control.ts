import { z } from "zod";
import { FileIceCandidateSchema, FileUploadSchema, FileVersionSchema } from "../file-peer.js";
import {
  ActiveSessionLayoutChangeSchema,
  ActiveSessionLayoutSchema,
} from "../active-session-layout.js";
import {
  REMOTE_DESKTOP_VERSIONS,
  RemoteDesktopVersions,
  RemoteDesktopActionSchema,
  RemoteDesktopResultSchema,
  RemoteDesktopEventSchema,
} from "./remote-desktop.js";
import {
  SubagentPeerSchema,
  SubagentOperationSchema,
  SubagentResultSchema,
  SubagentSnapshotSchema,
  SubagentPermissionSchema,
} from "./subagent.js";
import { E2eeDeviceSchema, E2eeInitSchema, E2eeAckSchema, E2eeCloseSchema } from "./e2ee.js";
import { IdSchema } from "./id.js";
import {
  DelegationFileSchema,
  DelegationModeSchema,
  DelegationStatusSchema,
  DelegationStreamIdSchema,
  DelegationTextSchema,
} from "./delegation.js";
import {
  AgentStatusPayloadSchema,
  createSessionIdentitySchema,
  PtyStatePayloadSchema,
  sessionStateValues,
  TerminalShellFamilySchema,
} from "./session.js";
import {
  ApprovalOptionSchema,
  CursorAnswerSchema,
  CursorPromptSchema,
  CursorSessionUiSchema,
  RecentDecisionSchema,
  ToolDecisionKindSchema,
  ToolApprovePayloadSchema,
  ToolDenyPayloadSchema,
} from "./tool.js";
import {
  VoiceCapabilitiesSchema,
  VoiceConfigUpdateSchema,
  VoiceProviderConfigSchema,
} from "./voice.js";
import { RelayErrorCode } from "../constants/relay-errors.js";
import { ControlErrorCode } from "../constants/control-errors.js";
import { providerValues, ptyOwnerValues, sessionModeValues } from "../constants/enums.js";
import { PTY_INITIAL_MAX_COLS, PTY_INITIAL_MAX_ROWS } from "../constants/pty.js";
import {
  PreviewHtmlEntriesSchema,
  WebPreviewNameSchema,
  PreviewSummarySchema,
  TunnelProviderSchema,
  WebPreviewCapabilitySchema,
  WebPreviewPathSchema,
  WebPreviewSourceInputSchema,
} from "./web-preview.js";
import {
  DevicePreviewCapabilitySchema,
  DevicePreviewH264StreamProfileSchema,
  DevicePreviewInputSchema,
  DevicePreviewQualitySchema,
  DevicePreviewJpegStreamProfileSchema,
  DevicePreviewNameSchema,
  DevicePreviewStreamFormatSchema,
  DevicePreviewStreamProfileSchema,
  DevicePreviewStreamStopReasonSchema,
  DevicePreviewSummarySchema,
  DevicePreviewListSchema,
  DevicePreviewTargetSchema,
} from "./device-preview.js";
import { PreviewScopeSchema } from "./preview-scope.js";
import {
  GitCommitOidSchema,
  SOURCE_CONTROL_MAX_COMMITS,
  SOURCE_CONTROL_MAX_FILES,
  SOURCE_CONTROL_MAX_WORKTREES,
  SourceControlBranchInfoSchema,
  SourceControlCommitDetailSchema,
  SourceControlCommitSummarySchema,
  SourceControlDiffTargetSchema,
  SourceControlFileDiffSchema,
  SourceControlFileEntrySchema,
  SourceControlFileStatusSchema,
  SourceControlRepoPathSchema,
  SourceControlWorktreePathSchema,
  SourceControlWorktreeSchema,
} from "./source-control.js";

// Web, Relay 与 Proxy 的控制协议版本。只在握手或消息协议不兼容时递增，
// 不与任何组件的 npm 版本绑定。
// 注册、响应和状态推送允许新增非必需的描述字段：接收方校验已知字段并剥离未知字段。
// 改变必填字段、状态或执行语义仍属于协议变更，不能依赖未知字段被忽略。
export const RELAY_CONTROL_PROTOCOL_VERSION = 6 as const;

// 控制消息中复用的子类型
export const ProxyInfoSchema = z.object({
  proxyId: IdSchema,
  name: z.string().optional(),
  osName: z.string().min(1).max(64).optional(),
  version: z.string().min(1).max(64),
  online: z.boolean(),
  sessions: z.array(z.string()),
});
export type ProxyInfo = z.infer<typeof ProxyInfoSchema>;

export const RelayClientInfoSchema = z.object({
  clientId: IdSchema,
  proxyId: IdSchema.optional(),
  connectedAt: z.number().int().nonnegative(),
  current: z.boolean().optional(),
  userAgent: z.string().optional(),
  platform: z.string().optional(),
  maxTouchPoints: z.number().int().nonnegative().optional(),
  browserName: z.string().min(1),
  osName: z.string().min(1),
  deviceKind: z.enum(["desktop", "tablet", "phone", "unknown"]),
  remoteAddress: z.string().optional(),
});
export type RelayClientInfo = z.infer<typeof RelayClientInfoSchema>;

export const AgentCliAvailabilitySchema = z.object({
  available: z.boolean(),
  command: z.string().optional(),
  error: z.string().optional(),
  suggestions: z.array(z.string()).optional(),
  /** 开发机没有上报该 Agent 的状态（例如旧版 Proxy 不认识新增的 Agent）。 */
  notReported: z.boolean().optional(),
});
export type AgentCliAvailability = z.infer<typeof AgentCliAvailabilitySchema>;

const AGENT_CLI_NOT_REPORTED_MESSAGE = "开发机未上报该 Agent 的状态，暂不可用";

function notReportedAgentCli(): AgentCliAvailability {
  return { available: false, error: AGENT_CLI_NOT_REPORTED_MESSAGE, notReported: true };
}

/**
 * Agent 条目在协议里都是可选的：Relay 和网页先于开发机 Proxy 升级时，
 * 旧 Proxy 不会上报新增的 Agent。缺失项补成“未上报，暂不可用”，不连累其他 Agent。
 * 已上报的条目仍按 AgentCliAvailabilitySchema 严格校验。以后新增 Agent 也沿用这套规则。
 */
export const AgentCliStatusSchema = z
  .object({
    claude: AgentCliAvailabilitySchema.optional(),
    codex: AgentCliAvailabilitySchema.optional(),
    kimi: AgentCliAvailabilitySchema.optional(),
    cursor: AgentCliAvailabilitySchema.optional(),
    antigravity: AgentCliAvailabilitySchema.optional(),
    grok: AgentCliAvailabilitySchema.optional(),
  })
  .transform((status) => ({
    claude: status.claude ?? notReportedAgentCli(),
    codex: status.codex ?? notReportedAgentCli(),
    kimi: status.kimi ?? notReportedAgentCli(),
    cursor: status.cursor ?? notReportedAgentCli(),
    antigravity: status.antigravity ?? notReportedAgentCli(),
    grok: status.grok ?? notReportedAgentCli(),
  }));
export type AgentCliStatus = z.infer<typeof AgentCliStatusSchema>;

export const TerminalShellSchema = z.enum(["powershell", "cmd"]);
export type TerminalShell = z.infer<typeof TerminalShellSchema>;

export const TerminalShellOptionSchema = z.object({
  id: TerminalShellSchema,
  label: z.string().min(1),
});
export type TerminalShellOption = z.infer<typeof TerminalShellOptionSchema>;

export const DirEntrySchema = z.object({ name: z.string(), isDir: z.boolean() });
export type DirEntry = z.infer<typeof DirEntrySchema>;

export const FileSystemRootSchema = z.object({ name: z.string(), path: z.string() });
export type FileSystemRoot = z.infer<typeof FileSystemRootSchema>;

export const FileTreeGroupSchema = z.object({
  path: z.string(),
  entries: z.array(DirEntrySchema),
});
export type FileTreeGroup = z.infer<typeof FileTreeGroupSchema>;

export const CommandEntrySchema = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string().optional(),
  source: z.string(),
});
export type CommandEntry = z.infer<typeof CommandEntrySchema>;

export const SessionControlsStateSchema = z.object({
  models: z.array(
    z.object({
      id: IdSchema,
      label: z.string().min(1),
      description: z.string().optional(),
      isDefault: z.boolean().optional(),
      defaultReasoningEffort: IdSchema.optional(),
      reasoningEfforts: z
        .array(
          z.object({
            value: IdSchema,
            label: z.string().min(1),
            description: z.string().optional(),
          }),
        )
        .optional(),
    }),
  ),
  currentModelId: IdSchema.optional(),
  currentReasoningEffort: IdSchema.optional(),
  resolvedModelLabel: z.string().optional(),
  canCompact: z.boolean(),
});
export type SessionControlsState = z.infer<typeof SessionControlsStateSchema>;

const HistorySessionIdentityShape = {
  id: z.string(),
  provider: z.enum(providerValues),
};

export type HistorySessionIdentity = Pick<HistorySession, "provider" | "id">;

export const HistorySessionSchema = z.object({
  ...HistorySessionIdentityShape,
  title: z.string(),
  projectDir: z.string(),
  updatedAt: z.number(),
  preferredMode: z.enum(sessionModeValues).optional(),
});
export type HistorySession = z.infer<typeof HistorySessionSchema>;

const SessionHistoryPositionShape = {
  timestamp: z.number().optional(),
  cursor: z.string().optional(),
};

export const SessionHistoryMessageSchema = z.discriminatedUnion("role", [
  z.object({
    role: z.enum(["user", "assistant", "system"]),
    text: z.string(),
    ...SessionHistoryPositionShape,
  }),
  z.object({
    role: z.literal("activity"),
    text: z.string(),
    toolId: IdSchema,
    toolName: z.string(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    status: z.enum(["running", "done", "error"]),
    denied: z.boolean().optional(),
    output: z.string().max(2048).optional(),
    ...SessionHistoryPositionShape,
  }),
]);
export type SessionHistoryMessage = z.infer<typeof SessionHistoryMessageSchema>;

type RelayControlDirection = "proxy_to_client" | "client_to_proxy";
type EmptyShape = Record<never, never>;
const RequestIdShape = { requestId: IdSchema.optional() };
const RequiredRequestIdShape = { requestId: IdSchema };
const ControlErrorCodeSchema = z.enum(
  Object.values(ControlErrorCode) as [ControlErrorCode, ...ControlErrorCode[]],
);
const RequestErrorShape = {
  error: z.string().optional(),
  errorCode: ControlErrorCodeSchema.optional(),
};
const NoRequestErrorShape = {
  error: z.never().optional(),
  errorCode: z.never().optional(),
};
const RequiredRequestErrorShape = {
  error: z.string().min(1),
  errorCode: ControlErrorCodeSchema,
};
const RemoteFileDispositionSchema = z.enum(["inline", "download"]);
export const MAX_RELAY_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
const UploadBytes = z.number().int().nonnegative().safe();
const FilePeerIdentity = {
  peerId: z.string().uuid(),
  scope: PreviewScopeSchema,
  clientId: IdSchema.optional(),
};
const UploadAction = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("append"),
    offset: UploadBytes,
    length: z.number().int().positive().max(MAX_RELAY_UPLOAD_CHUNK_BYTES),
  }),
  z.object({ type: z.literal("status"), takeover: z.boolean().optional() }),
  z.object({ type: z.literal("finish") }),
  z.object({ type: z.literal("discard") }),
]);

// These fields can appear in the injected header. Never admit a second line.
const DelegationId = IdSchema.regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u);
const delegationContent = {
  sourceSessionId: DelegationId,
  targetSessionId: DelegationId,
  text: DelegationTextSchema,
  mode: DelegationModeSchema,
  files: z.array(DelegationFileSchema),
  replyTo: DelegationId.optional(),
};
const delegationStream = { streamId: DelegationStreamIdSchema };
const delegationPeer = { deliveryId: IdSchema, peerId: z.string().uuid() };
const delegationSdp = z.string().min(1).max(65536);

type ControlDefinition<T extends string, S extends z.ZodRawShape> = {
  type: T;
  directions: ReadonlySet<RelayControlDirection>;
  schema: z.ZodObject<{ type: z.ZodLiteral<T> } & S>;
};

function control<T extends string>(type: T): ControlDefinition<T, EmptyShape>;
function control<T extends string>(
  type: T,
  shape: undefined,
  directions: RelayControlDirection | RelayControlDirection[],
): ControlDefinition<T, EmptyShape>;
function control<T extends string, S extends z.ZodRawShape>(
  type: T,
  shape: S,
  directions?: RelayControlDirection | RelayControlDirection[],
): ControlDefinition<T, S>;
function control<T extends string, S extends z.ZodRawShape>(
  type: T,
  shape?: S,
  directions?: RelayControlDirection | RelayControlDirection[],
): ControlDefinition<T, S | EmptyShape> {
  return {
    type,
    directions: new Set(Array.isArray(directions) ? directions : directions ? [directions] : []),
    schema: z.object({
      type: z.literal(type),
      ...(shape ?? {}),
    }) as z.ZodObject<{ type: z.ZodLiteral<T> } & (S | EmptyShape)>,
  };
}

function strictControl<T extends string, S extends z.ZodRawShape>(
  type: T,
  shape: S,
  directions?: RelayControlDirection | RelayControlDirection[],
): ControlDefinition<T, S> {
  return {
    type,
    directions: new Set(Array.isArray(directions) ? directions : directions ? [directions] : []),
    schema: z
      .object({
        type: z.literal(type),
        ...shape,
      })
      .strict() as ControlDefinition<T, S>["schema"],
  };
}

function controlSchema<T extends string, S extends z.ZodType>(
  type: T,
  schema: S,
  directions?: RelayControlDirection | RelayControlDirection[],
): { type: T; directions: ReadonlySet<RelayControlDirection>; schema: S } {
  return {
    type,
    directions: new Set(Array.isArray(directions) ? directions : directions ? [directions] : []),
    schema,
  };
}

// Only active routes belong in authenticated session_sync. The bridge needs
// the exact parent and instance IDs to validate subagent ownership.
const SessionRouteSchema = z.object({
  id: IdSchema,
  instanceId: IdSchema.optional(),
  kind: z.enum(["agent", "terminal"]),
  mode: z.enum(["pty", "json"]),
  parentSessionId: IdSchema.optional(),
  parentProxyId: IdSchema.optional(),
});
const ActiveSessionRouteSchema = SessionRouteSchema.extend({ state: z.never().optional() })
  .strict()
  .refine(
    (s) =>
      (s.kind === "agent" || s.mode === "pty") &&
      (s.mode === "json" || (!s.parentSessionId && !s.parentProxyId)),
  );
const syncFields = {
  connectionId: IdSchema.optional(),
  syncSeq: z.number().int().positive().optional(),
};
export const SessionSyncWireSchema = z.strictObject({
  type: z.literal("session_sync"),
  ...syncFields,
  sessions: z.array(ActiveSessionRouteSchema),
});
// The anonymous in-memory fixtures can still submit a full identity. Preserve
// its old validity checks and discard all display fields before indexing.
const LegacySessionRouteSchema = createSessionIdentitySchema({
  id: IdSchema,
  instanceId: IdSchema.optional(),
  cwd: z.string(),
  state: z.enum(sessionStateValues),
}).transform((s) => ({ ...sessionRoute(s), state: s.state }));
export function sessionRoute(value: unknown) {
  return SessionRouteSchema.parse(value);
}

const E2eeBindingFields = {
  e2eeRequired: z.boolean().optional(),
  clientDeviceId: IdSchema.optional(),
  networkId: IdSchema.optional(),
  peerDevice: E2eeDeviceSchema.optional(),
};

const ProxySelectResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("proxy_select_response"),
    ...E2eeBindingFields,
    ...RequestIdShape,
    success: z.literal(true),
    ...NoRequestErrorShape,
    proxyId: IdSchema,
    bindingId: IdSchema,
  }),
  z.object({
    type: z.literal("proxy_select_response"),
    ...RequestIdShape,
    success: z.literal(false),
    proxyId: z.never().optional(),
    bindingId: z.never().optional(),
    ...RequestErrorShape,
  }),
]);

const ClientRegisterResponseShape = {
  ...E2eeBindingFields,
  type: z.literal("client_register_response"),
  protocolVersion: z.literal(RELAY_CONTROL_PROTOCOL_VERSION),
  remoteDesktopVersions: RemoteDesktopVersions.optional(),
  devicePreviewCapabilities: z
    .object({ frameAck: z.boolean(), directMaxFps: z.number().int().min(1).max(60).optional() })
    .optional(),
};

const ClientRegisterResponseSchema = z.discriminatedUnion("status", [
  z.object({
    ...ClientRegisterResponseShape,
    status: z.literal("restored"),
    clientId: IdSchema.optional(),
    proxyId: IdSchema,
    bindingId: IdSchema,
  }),
  z.object({
    ...ClientRegisterResponseShape,
    status: z.literal("proxy_offline"),
    clientId: IdSchema.optional(),
    proxyId: IdSchema,
    bindingId: IdSchema,
  }),
  z.object({
    ...ClientRegisterResponseShape,
    status: z.literal("new"),
    // 已知的绑定字段不能作为扩展信息被忽略；new 状态明确表示尚未绑定。
    proxyId: z.never().optional(),
    bindingId: z.never().optional(),
  }),
]);

const PreviewCreateResponseSchema = z.discriminatedUnion("accepted", [
  z.object({
    type: z.literal("preview_create_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    accepted: z.literal(true),
    ...NoRequestErrorShape,
    previewId: IdSchema,
  }),
  z.object({
    type: z.literal("preview_create_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    accepted: z.literal(false),
    previewId: z.never().optional(),
    ...RequiredRequestErrorShape,
  }),
]);

const DevicePreviewCreateResponseSchema = z.discriminatedUnion("accepted", [
  z.object({
    type: z.literal("device_preview_create_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    accepted: z.literal(true),
    ...NoRequestErrorShape,
    previewId: IdSchema,
  }),
  z.object({
    type: z.literal("device_preview_create_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    accepted: z.literal(false),
    previewId: z.never().optional(),
    ...RequiredRequestErrorShape,
  }),
]);

const PreviewCapabilityResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("preview_capability_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    success: z.literal(true),
    ...NoRequestErrorShape,
    capability: WebPreviewCapabilitySchema,
  }),
  z.object({
    type: z.literal("preview_capability_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    success: z.literal(false),
    capability: z.never().optional(),
    ...RequiredRequestErrorShape,
  }),
]);

const DevicePreviewCapabilityResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("device_preview_capability_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    success: z.literal(true),
    ...NoRequestErrorShape,
    capability: DevicePreviewCapabilitySchema,
  }),
  z.object({
    type: z.literal("device_preview_capability_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    success: z.literal(false),
    capability: z.never().optional(),
    ...RequiredRequestErrorShape,
  }),
]);

const ProxyInfoRequestSchema = z
  .object({
    type: z.literal("proxy_info_request"),
    ...RequestIdShape,
  })
  .strict();

const ProxyInfoResponseSchema = z.object({
  type: z.literal("proxy_info"),
  ...RequestIdShape,
  homePath: z.string(),
  agentCli: AgentCliStatusSchema,
  terminalShells: z.array(TerminalShellOptionSchema).optional(),
});
const PreviewStaticInspectResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("preview_static_inspect_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    success: z.literal(true),
    ...NoRequestErrorShape,
    entryPath: WebPreviewPathSchema.optional(),
    htmlEntries: PreviewHtmlEntriesSchema,
  }),
  z.object({
    type: z.literal("preview_static_inspect_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    success: z.literal(false),
    entryPath: z.never().optional(),
    htmlEntries: z.never().optional(),
    ...RequiredRequestErrorShape,
  }),
]);

const PreviewRenameResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("preview_rename_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    previewId: IdSchema,
    success: z.literal(true),
    ...NoRequestErrorShape,
  }),
  z.object({
    type: z.literal("preview_rename_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    previewId: IdSchema,
    success: z.literal(false),
    ...RequiredRequestErrorShape,
  }),
]);

const PreviewReconnectResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("preview_reconnect_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    previewId: IdSchema,
    success: z.literal(true),
    ...NoRequestErrorShape,
  }),
  z.object({
    type: z.literal("preview_reconnect_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    previewId: IdSchema,
    success: z.literal(false),
    ...RequiredRequestErrorShape,
  }),
]);

const PreviewCloseResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("preview_close_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    previewId: IdSchema,
    success: z.literal(true),
    ...NoRequestErrorShape,
  }),
  z.object({
    type: z.literal("preview_close_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    operationId: IdSchema,
    previewId: IdSchema,
    success: z.literal(false),
    ...RequiredRequestErrorShape,
  }),
]);

const DevicePreviewTargetsResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("device_preview_targets_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    success: z.literal(true),
    ...NoRequestErrorShape,
    targets: z.array(DevicePreviewTargetSchema).max(1_024),
  }),
  z.object({
    type: z.literal("device_preview_targets_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    success: z.literal(false),
    targets: z.never().optional(),
    ...RequiredRequestErrorShape,
  }),
]);

function devicePreviewMutationResponse<T extends string>(type: T) {
  return z.discriminatedUnion("success", [
    z.object({
      type: z.literal(type),
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      previewId: IdSchema,
      success: z.literal(true),
      ...NoRequestErrorShape,
    }),
    z.object({
      type: z.literal(type),
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      previewId: IdSchema,
      success: z.literal(false),
      ...RequiredRequestErrorShape,
    }),
  ]);
}

const grantEpoch = z.number().int().positive().safe();
const previewLease = { scope: PreviewScopeSchema, leaseId: IdSchema };
const directPreviewRoute = { ...previewLease, peerId: IdSchema };
const previewGrant = { streamId: IdSchema, leaseId: IdSchema, previewId: IdSchema, grantEpoch };

const DevicePreviewStreamUrlResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("device_preview_stream_url_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    previewId: IdSchema,
    success: z.literal(true),
    ...NoRequestErrorShape,
    url: z.string().min(1).max(4_096),
    leaseId: IdSchema,
    expiresAt: z.number().int().nonnegative(),
    directPeerId: IdSchema.optional(),
    controlMode: z.enum(["controller", "view_only"]),
    grantEpoch,
  }),
  z.object({
    type: z.literal("device_preview_stream_url_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    previewId: IdSchema,
    success: z.literal(false),
    url: z.never().optional(),
    leaseId: z.never().optional(),
    expiresAt: z.never().optional(),
    directPeerId: z.never().optional(),
    controlMode: z.never().optional(),
    grantEpoch: z.never().optional(),
    ...RequiredRequestErrorShape,
  }),
]);

const DevicePreviewStreamStartResponseBaseShape = {
  type: z.literal("device_preview_stream_start_response"),
  streamId: IdSchema,
  leaseId: IdSchema,
  previewId: IdSchema,
};

const DevicePreviewStreamStartSuccessSchema = z
  .object({
    ...DevicePreviewStreamStartResponseBaseShape,
    success: z.literal(true),
    ...NoRequestErrorShape,
    format: DevicePreviewStreamFormatSchema,
    preparingTool: z.literal(true).optional(),
    width: z.number().int().positive().max(16_384).optional(),
    height: z.number().int().positive().max(16_384).optional(),
  })
  .superRefine((response, context) => {
    if ((response.width === undefined) === (response.height === undefined)) return;
    context.addIssue({
      code: "custom",
      path: response.width === undefined ? ["width"] : ["height"],
      message: "Device preview stream dimensions must include both width and height",
    });
  });

const DevicePreviewStreamStartResponseSchema = z.discriminatedUnion("success", [
  DevicePreviewStreamStartSuccessSchema,
  z.object({
    ...DevicePreviewStreamStartResponseBaseShape,
    success: z.literal(false),
    format: z.never().optional(),
    preparingTool: z.never().optional(),
    width: z.never().optional(),
    height: z.never().optional(),
    ...RequiredRequestErrorShape,
  }),
]);

const DevicePreviewStreamCompleteSchema = z.object({
  type: z.literal("device_preview_stream_complete"),
  streamId: IdSchema,
  leaseId: IdSchema,
  previewId: IdSchema,
  success: z.literal(false),
  error: z.string().min(1),
});
const DevicePreviewStreamStartBaseShape = {
  clientId: IdSchema.optional(),
  scope: PreviewScopeSchema.optional(),
  type: z.literal("device_preview_stream_start"),
  controlMode: z.enum(["controller", "view_only"]),
  grantEpoch,
  directPeerId: IdSchema.optional(),
  streamId: IdSchema,
  leaseId: IdSchema,
  previewId: IdSchema,
};

const DevicePreviewStreamStartSchema = z.discriminatedUnion("format", [
  z
    .object({
      ...DevicePreviewStreamStartBaseShape,
      ...DevicePreviewJpegStreamProfileSchema.shape,
    })
    .strict(),
  z
    .object({
      ...DevicePreviewStreamStartBaseShape,
      ...DevicePreviewH264StreamProfileSchema.shape,
    })
    .strict(),
]);

export const DevicePreviewInputAckSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("device_preview_input_ack"),
    grantEpoch,
    scope: PreviewScopeSchema,
    leaseId: IdSchema,
    inputSeq: z.number().int().min(0).max(0xffffffff),
    success: z.literal(true),
    ...NoRequestErrorShape,
  }),
  z.object({
    type: z.literal("device_preview_input_ack"),
    grantEpoch,
    scope: PreviewScopeSchema,
    leaseId: IdSchema,
    inputSeq: z.number().int().min(0).max(0xffffffff),
    success: z.literal(false),
    ...RequiredRequestErrorShape,
  }),
]);

const DevicePreviewControlClaimResponseSchema = z.discriminatedUnion("success", [
  z.object({
    type: z.literal("device_preview_control_claim_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    leaseId: IdSchema,
    success: z.literal(true),
    ...NoRequestErrorShape,
    controlMode: z.literal("controller"),
    grantEpoch,
  }),
  z.object({
    type: z.literal("device_preview_control_claim_response"),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    leaseId: IdSchema,
    success: z.literal(false),
    controlMode: z.never().optional(),
    grantEpoch: z.never().optional(),
    ...RequiredRequestErrorShape,
  }),
]);

const SessionPermissionModeSchema = SubagentPermissionSchema;

const AgentJsonSessionCreateSchema = z
  .object({
    type: z.literal("session_create"),
    ...RequiredRequestIdShape,
    kind: z.literal("agent"),
    cwd: z.string(),
    name: z.string().optional(),
    provider: z.enum(providerValues),
    mode: z.literal("json"),
    resumeSessionId: z.string().optional(),
    permissionMode: SessionPermissionModeSchema.optional(),
  })
  .strict();

const AgentPtySessionCreateSchema = z
  .object({
    type: z.literal("session_create"),
    ...RequiredRequestIdShape,
    kind: z.literal("agent"),
    cwd: z.string(),
    name: z.string().optional(),
    provider: z.enum(providerValues),
    mode: z.literal("pty"),
    resumeSessionId: z.string().optional(),
    cols: z.number().int().positive().max(PTY_INITIAL_MAX_COLS),
    rows: z.number().int().positive().max(PTY_INITIAL_MAX_ROWS),
    permissionMode: SessionPermissionModeSchema.optional(),
  })
  .strict();

const TerminalSessionCreateSchema = z
  .object({
    type: z.literal("session_create"),
    ...RequiredRequestIdShape,
    kind: z.literal("terminal"),
    name: z.string().optional(),
    shell: TerminalShellSchema.optional(),
    mode: z.literal("pty"),
    cols: z.number().int().positive().max(PTY_INITIAL_MAX_COLS),
    rows: z.number().int().positive().max(PTY_INITIAL_MAX_ROWS),
  })
  .strict();

const SessionCreateSchema = z.discriminatedUnion("mode", [
  AgentJsonSessionCreateSchema,
  z.discriminatedUnion("kind", [AgentPtySessionCreateSchema, TerminalSessionCreateSchema]),
]);

const SessionCreateSuccessBaseShape = {
  ...NoRequestErrorShape,
  activeWriterPid: z.never().optional(),
  type: z.literal("session_create_response"),
  ...RequiredRequestIdShape,
  success: z.literal(true),
  sessionId: IdSchema,
  cwd: z.string(),
  lastActive: z.number(),
  name: z.string().optional(),
  nameLocked: z.boolean().optional(),
};

const SessionCreateSuccessResponseSchema = z.discriminatedUnion("mode", [
  z.object({
    ...SessionCreateSuccessBaseShape,
    kind: z.literal("agent"),
    mode: z.literal("json"),
    ptyOwner: z.never().optional(),
    provider: z.enum(providerValues),
  }),
  z.discriminatedUnion("kind", [
    z.object({
      ...SessionCreateSuccessBaseShape,
      kind: z.literal("agent"),
      mode: z.literal("pty"),
      provider: z.enum(providerValues),
      ptyOwner: z.enum(ptyOwnerValues),
    }),
    z.object({
      ...SessionCreateSuccessBaseShape,
      kind: z.literal("terminal"),
      mode: z.literal("pty"),
      provider: z.literal("claude"),
      ptyOwner: z.literal("proxy-hosted"),
      shellFamily: TerminalShellFamilySchema.optional(),
    }),
  ]),
]);

const SessionCreateResponseSchema = z.discriminatedUnion("success", [
  SessionCreateSuccessResponseSchema,
  z.object({
    type: z.literal("session_create_response"),
    ...RequiredRequestIdShape,
    success: z.literal(false),
    sessionId: z.never().optional(),
    cwd: z.never().optional(),
    lastActive: z.never().optional(),
    name: z.never().optional(),
    nameLocked: z.never().optional(),
    kind: z.never().optional(),
    mode: z.never().optional(),
    provider: z.never().optional(),
    ptyOwner: z.never().optional(),
    ...RequiredRequestErrorShape,
    activeWriterPid: z.number().int().positive().optional(),
  }),
]);

// 中转服务器控制消息，独立于 MessageEnvelope 的传输层协议
const relayControlDefinitions = [
  controlSchema("e2ee_init", E2eeInitSchema),
  controlSchema("e2ee_ack", E2eeAckSchema),
  controlSchema("e2ee_close", E2eeCloseSchema),
  // Desktop requests have no generic forwarding direction. Both Relay
  // handlers rebuild the authenticated route and address only that viewer.
  strictControl("remote_desktop_request", {
    remoteDesktopVersions: RemoteDesktopVersions.optional(),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    action: RemoteDesktopActionSchema,
  }),
  strictControl("remote_desktop_command", {
    desktopVersion: z.literal(REMOTE_DESKTOP_VERSIONS[0]),
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    clientId: IdSchema,
    action: RemoteDesktopActionSchema,
  }),
  strictControl("remote_desktop_result", {
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    clientId: IdSchema,
    result: RemoteDesktopResultSchema,
  }),
  strictControl("remote_desktop_response", {
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    result: RemoteDesktopResultSchema,
  }),
  strictControl("remote_desktop_event", {
    scope: PreviewScopeSchema,
    leaseId: IdSchema,
    event: RemoteDesktopEventSchema,
  }),
  strictControl("remote_desktop_stream_start", {
    displayGeneration: z.number().int().positive().safe(),
    scope: PreviewScopeSchema,
    clientId: IdSchema,
    leaseId: IdSchema,
    streamId: IdSchema,
    connectionId: IdSchema,
    ticket: IdSchema,
    failedPeerId: IdSchema.optional(),
  }),
  strictControl("remote_desktop_revoke", {
    scope: PreviewScopeSchema,
    clientId: IdSchema,
    leaseId: IdSchema.optional(),
  }),
  control("proxy_register", {
    subagentVersions: z.array(z.number().int().positive()).max(16).optional(),
    remoteDesktopVersions: RemoteDesktopVersions.optional(),
    protocolVersion: z.literal(RELAY_CONTROL_PROTOCOL_VERSION),
    proxyId: IdSchema,
    name: z.string().optional(),
    osName: z.string().min(1).max(64).optional(),
    proxyVersion: z.string().min(1).max(64),
  }),
  control("proxy_register_response", {
    subagentVersion: z.literal(1).optional(),
    crossProxySubagents: z.boolean().optional(),
    protocolVersion: z.literal(RELAY_CONTROL_PROTOCOL_VERSION),
    status: z.enum(["new", "reconnected"]),
    relayVersion: z.string().min(1).max(64),
    // Relay rotates this nonce for every successful main Proxy registration. The dedicated image
    // stream socket must present it before Relay accepts frames, so a superseded Proxy connection
    // cannot keep publishing into a newly registered Proxy with the same persistent proxyId.
    connectionId: IdSchema,
  }),
  control("proxy_list_request", RequestIdShape),
  control("proxy_list_response", {
    ...RequestIdShape,
    proxies: z.array(ProxyInfoSchema),
  }),
  control("proxy_remove", {
    ...RequiredRequestIdShape,
    proxyId: IdSchema,
  }),
  control("proxy_remove_response", {
    ...RequiredRequestIdShape,
    proxyId: IdSchema,
    success: z.boolean(),
    ...RequestErrorShape,
  }),
  control("relay_client_list_request", RequestIdShape),
  control("relay_client_list_response", {
    ...RequestIdShape,
    clients: z.array(RelayClientInfoSchema),
  }),
  control("relay_client_kick", { ...RequiredRequestIdShape, clientId: IdSchema }),
  control("relay_client_kick_response", {
    ...RequiredRequestIdShape,
    clientId: IdSchema,
    success: z.boolean(),
    ...RequestErrorShape,
  }),
  control("relay_client_kicked", {
    reason: z.string().optional(),
  }),
  control("remote_file_url_request", {
    ...RequiredRequestIdShape,
    sessionId: IdSchema,
    path: z.string().min(1),
    disposition: RemoteFileDispositionSchema,
    version: FileVersionSchema.optional(),
    imageSnapshot: z.literal(true).optional(),
  }),
  control("remote_file_url_response", {
    ...RequiredRequestIdShape,
    ...RequestErrorShape,
    sessionId: IdSchema,
    path: z.string().optional(),
    success: z.boolean(),
    url: z.string().optional(),
    previewUrl: z.string().optional(),
    mimeType: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
    mtimeMs: z.number().finite().optional(),
    expiresAt: z.number().int().nonnegative().optional(),
  }),
  control("remote_file_metadata_request", {
    ...RequiredRequestIdShape,
    sessionId: IdSchema,
    path: z.string().min(1),
  }),
  control("remote_file_metadata_response", {
    ...RequiredRequestIdShape,
    ...RequestErrorShape,
    sessionId: IdSchema,
    path: z.string().min(1),
    success: z.boolean(),
    mimeType: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
    mtimeMs: z.number().finite().optional(),
    fileName: z.string().optional(),
  }),
  control("remote_file_stream_request", {
    streamId: IdSchema,
    sessionId: IdSchema,
    path: z.string().min(1),
    disposition: RemoteFileDispositionSchema,
    version: FileVersionSchema.optional(),
    representation: z.enum(["original", "webp95"]).optional(),
    range: z.string().optional(),
    head: z.boolean().optional(),
  }),
  control("remote_file_stream_response", {
    ...RequestErrorShape,
    streamId: IdSchema,
    sessionId: IdSchema,
    success: z.boolean(),
    path: z.string().optional(),
    mimeType: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
    fileName: z.string().optional(),
    actualRepresentation: z.enum(["original", "webp95"]).optional(),
    statusCode: z.union([z.literal(200), z.literal(206), z.literal(416)]).optional(),
    contentRange: z
      .string()
      .regex(/^bytes (?:(?:\d+-\d+)|\*)\/\d+$/)
      .optional(),
  }),
  control("remote_file_stream_complete", {
    ...RequestErrorShape,
    streamId: IdSchema,
    success: z.boolean(),
  }),
  control("remote_file_stream_cancel", {
    streamId: IdSchema,
  }),
  control("remote_file_stream_ack", {
    streamId: IdSchema,
    chunkSeq: z.number().int().nonnegative().safe(),
  }),
  // Private replies to authenticated binary clipboard records.
  strictControl(
    "clipboard_upload_result",
    {
      ...RequiredRequestIdShape,
      success: z.boolean(),
      offset: UploadBytes,
      path: z.string().min(1).optional(),
      error: z.string().optional(),
    },
    "proxy_to_client",
  ),
  control("remote_file_upload_url_request", {
    ...RequiredRequestIdShape,
    sessionId: IdSchema,
    ...FileUploadSchema.shape,
  }),
  control("remote_file_upload_url_response", {
    ...RequiredRequestIdShape,
    ...RequestErrorShape,
    sessionId: IdSchema,
    success: z.boolean(),
    uploadUrl: z.string().optional(),
    expiresAt: z.number().int().nonnegative().optional(),
  }),
  // The authenticated binding scopes an upload across direct and HTTP attempts.
  // Each attempt gets a separate stream id so late frames cannot enter its successor.
  control("remote_file_upload_stream_request", {
    ...RequiredRequestIdShape,
    bindingId: IdSchema,
    sessionId: IdSchema,
    ...FileUploadSchema.shape,
    action: UploadAction,
  }),
  control("remote_file_upload_stream_ack", {
    ...RequiredRequestIdShape,
    offset: UploadBytes,
  }),
  control("remote_file_upload_stream_complete", RequiredRequestIdShape),
  control("remote_file_upload_stream_cancel", RequiredRequestIdShape),
  control("remote_file_upload_stream_response", {
    ...RequiredRequestIdShape,
    ...RequestErrorShape,
    success: z.boolean(),
    offset: UploadBytes,
    path: z.string().min(1).optional(),
  }),
  control("remote_file_peer_start", FilePeerIdentity),
  control("remote_file_peer_offer", {
    ...FilePeerIdentity,
    clientId: IdSchema,
    offer: z.string().min(1).max(65536).optional(),
  }),
  control("remote_file_peer_answer", {
    ...FilePeerIdentity,
    answer: z.string().min(1).max(65536),
  }),
  control("remote_file_peer_candidate", { ...FilePeerIdentity, candidate: FileIceCandidateSchema }),
  control("remote_file_peer_lease", { scope: PreviewScopeSchema, clientId: IdSchema }),
  control("remote_file_peer_revoke", { scope: PreviewScopeSchema, clientId: IdSchema }),
  control("remote_file_channel_request"),
  control("remote_file_channel_response", { ticket: z.string().min(1).max(64) }),
  control("proxy_select", { ...RequestIdShape, proxyId: IdSchema }),
  controlSchema("proxy_select_response", ProxySelectResponseSchema),
  control("relay_error", {
    code: z.enum(Object.values(RelayErrorCode) as [RelayErrorCode, ...RelayErrorCode[]]),
    message: z.string(),
    // 可选 requestId: relay 把 client 发来 raw 的 requestId 字段透传回来,
    // client 侧 waitForMessage 据此把对应 pending request 立即拒掉而不必等到 timeout。
    requestId: IdSchema.optional(),
  }),

  // Voice Pilot config is relay-local: client reads/updates the relay's stored provider settings.
  control("voice_config_request", RequestIdShape),
  control("voice_config_response", {
    ...RequestIdShape,
    ...RequestErrorShape,
    config: VoiceProviderConfigSchema.optional(),
  }),
  control("voice_config_update", {
    ...RequestIdShape,
    config: VoiceConfigUpdateSchema,
  }),
  control("voice_config_update_response", {
    ...RequestIdShape,
    ...RequestErrorShape,
    success: z.boolean(),
    config: VoiceProviderConfigSchema.optional(),
  }),
  control("voice_config_test", {
    ...RequestIdShape,
    config: VoiceConfigUpdateSchema.optional(),
  }),
  control("voice_config_test_response", {
    ...RequestIdShape,
    ...RequestErrorShape,
    success: z.boolean(),
    audioBase64: z.string().optional(),
    audioSampleRate: z.number().int().positive().optional(),
    audioEncoding: z.literal("pcm_s16le").optional(),
    transcript: z.string().optional(),
  }),
  control("voice_capabilities_request", {
    ...RequestIdShape,
    config: VoiceConfigUpdateSchema.optional(),
  }),
  control("voice_capabilities_response", {
    ...RequestIdShape,
    ...RequestErrorShape,
    capabilities: VoiceCapabilitiesSchema.optional(),
  }),

  // Lightweight latency probes. These measure synthetic round-trip latency for the transport
  // segments and intentionally stay separate from PTY input echo tracing.
  control("latency_web_relay_ping", RequiredRequestIdShape),
  control("latency_web_relay_pong", {
    ...RequiredRequestIdShape,
    relayNow: z.number().optional(),
  }),
  control("latency_relay_proxy_request", RequiredRequestIdShape),
  control("latency_relay_proxy_response", {
    ...RequiredRequestIdShape,
    success: z.boolean(),
    rttMs: z.number().nonnegative().optional(),
    error: z.string().optional(),
  }),
  control("latency_relay_proxy_ping", {
    ...RequiredRequestIdShape,
    relayNow: z.number().optional(),
  }),
  control("latency_relay_proxy_pong", {
    ...RequiredRequestIdShape,
    proxyNow: z.number().optional(),
  }),
  control("latency_web_proxy_ping", RequiredRequestIdShape, "client_to_proxy"),
  control(
    "latency_web_proxy_pong",
    { ...RequiredRequestIdShape, proxyNow: z.number().optional() },
    "proxy_to_client",
  ),

  // Web preview is independent from Agent/terminal sessions. Relay rewrites requestId and routes
  // every response to the exact requesting WebSocket; only the two push messages are broadcast.
  strictControl(
    "preview_capability_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      refreshPath: z.boolean(),
    },
    "client_to_proxy",
  ),
  controlSchema("preview_capability_response", PreviewCapabilityResponseSchema, "proxy_to_client"),
  strictControl(
    "preview_static_inspect_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      path: WebPreviewPathSchema,
    },
    "client_to_proxy",
  ),
  controlSchema(
    "preview_static_inspect_response",
    PreviewStaticInspectResponseSchema,
    "proxy_to_client",
  ),
  strictControl(
    "preview_create_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      source: WebPreviewSourceInputSchema,
      tunnelProvider: TunnelProviderSchema,
      name: WebPreviewNameSchema.optional(),
    },
    "client_to_proxy",
  ),
  controlSchema("preview_create_response", PreviewCreateResponseSchema, "proxy_to_client"),
  strictControl(
    "preview_list_request",
    { ...RequiredRequestIdShape, scope: PreviewScopeSchema },
    "client_to_proxy",
  ),
  control(
    "preview_list_response",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      epoch: IdSchema,
      revision: z.number().int().nonnegative(),
      previews: z.array(PreviewSummarySchema),
    },
    "proxy_to_client",
  ),
  strictControl(
    "preview_rename_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      previewId: IdSchema,
      name: WebPreviewNameSchema,
    },
    "client_to_proxy",
  ),
  controlSchema("preview_rename_response", PreviewRenameResponseSchema, "proxy_to_client"),
  strictControl(
    "preview_reconnect_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      previewId: IdSchema,
    },
    "client_to_proxy",
  ),
  controlSchema("preview_reconnect_response", PreviewReconnectResponseSchema, "proxy_to_client"),
  strictControl(
    "preview_close_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      previewId: IdSchema,
    },
    "client_to_proxy",
  ),
  controlSchema("preview_close_response", PreviewCloseResponseSchema, "proxy_to_client"),
  control("preview_state_event", {
    epoch: IdSchema,
    revision: z.number().int().nonnegative(),
    preview: PreviewSummarySchema,
  }),
  control("preview_removed_event", {
    epoch: IdSchema,
    revision: z.number().int().nonnegative(),
    previewId: IdSchema,
  }),
  control(
    "preview_state_push",
    {
      scope: PreviewScopeSchema,
      epoch: IdSchema,
      revision: z.number().int().nonnegative(),
      preview: PreviewSummarySchema,
    },
    "proxy_to_client",
  ),
  control(
    "preview_removed_push",
    {
      scope: PreviewScopeSchema,
      epoch: IdSchema,
      revision: z.number().int().nonnegative(),
      previewId: IdSchema,
    },
    "proxy_to_client",
  ),

  // Device previews are a sibling of Web previews under the product-level Preview entry, but
  // their data plane is private. Management and input use the authenticated main sockets;
  // JPEG/H.264 frames use `/proxy-stream` plus a one-use HTTP stream URL issued by Relay.
  strictControl(
    "device_preview_capability_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      refreshPath: z.boolean(),
    },
    "client_to_proxy",
  ),
  controlSchema(
    "device_preview_capability_response",
    DevicePreviewCapabilityResponseSchema,
    "proxy_to_client",
  ),
  strictControl(
    "device_preview_targets_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      refresh: z.boolean(),
    },
    "client_to_proxy",
  ),
  controlSchema(
    "device_preview_targets_response",
    DevicePreviewTargetsResponseSchema,
    "proxy_to_client",
  ),
  strictControl(
    "device_preview_create_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      targetId: IdSchema,
      name: DevicePreviewNameSchema.optional(),
    },
    "client_to_proxy",
  ),
  controlSchema(
    "device_preview_create_response",
    DevicePreviewCreateResponseSchema,
    "proxy_to_client",
  ),
  strictControl(
    "device_preview_list_request",
    { ...RequiredRequestIdShape, scope: PreviewScopeSchema },
    "client_to_proxy",
  ),
  control(
    "device_preview_list_response",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      epoch: IdSchema,
      revision: z.number().int().nonnegative(),
      previews: DevicePreviewListSchema,
    },
    "proxy_to_client",
  ),
  strictControl(
    "device_preview_rename_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      previewId: IdSchema,
      name: DevicePreviewNameSchema,
    },
    "client_to_proxy",
  ),
  controlSchema(
    "device_preview_rename_response",
    devicePreviewMutationResponse("device_preview_rename_response"),
    "proxy_to_client",
  ),
  strictControl(
    "device_preview_reconnect_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      previewId: IdSchema,
    },
    "client_to_proxy",
  ),
  controlSchema(
    "device_preview_reconnect_response",
    devicePreviewMutationResponse("device_preview_reconnect_response"),
    "proxy_to_client",
  ),
  strictControl(
    "device_preview_close_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      previewId: IdSchema,
    },
    "client_to_proxy",
  ),
  controlSchema(
    "device_preview_close_response",
    devicePreviewMutationResponse("device_preview_close_response"),
    "proxy_to_client",
  ),
  strictControl(
    "device_preview_shutdown_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      operationId: IdSchema,
      previewId: IdSchema,
    },
    "client_to_proxy",
  ),
  controlSchema(
    "device_preview_shutdown_response",
    devicePreviewMutationResponse("device_preview_shutdown_response"),
    "proxy_to_client",
  ),
  control("device_preview_state_event", {
    epoch: IdSchema,
    revision: z.number().int().nonnegative(),
    preview: DevicePreviewSummarySchema,
  }),
  control("device_preview_removed_event", {
    epoch: IdSchema,
    revision: z.number().int().nonnegative(),
    previewId: IdSchema,
  }),
  control(
    "device_preview_state_push",
    {
      scope: PreviewScopeSchema,
      epoch: IdSchema,
      revision: z.number().int().nonnegative(),
      preview: DevicePreviewSummarySchema,
    },
    "proxy_to_client",
  ),
  control(
    "device_preview_removed_push",
    {
      scope: PreviewScopeSchema,
      epoch: IdSchema,
      revision: z.number().int().nonnegative(),
      previewId: IdSchema,
    },
    "proxy_to_client",
  ),
  strictControl("device_preview_stream_url_request", {
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    previewId: IdSchema,
    profile: DevicePreviewStreamProfileSchema,
    directPeerId: IdSchema.optional(),
  }),
  controlSchema("device_preview_stream_url_response", DevicePreviewStreamUrlResponseSchema),
  controlSchema("device_preview_stream_start", DevicePreviewStreamStartSchema),
  controlSchema("device_preview_stream_start_response", DevicePreviewStreamStartResponseSchema),
  strictControl("device_preview_stream_stop", {
    streamId: IdSchema,
    reason: DevicePreviewStreamStopReasonSchema,
  }),
  controlSchema("device_preview_stream_complete", DevicePreviewStreamCompleteSchema),
  strictControl(
    "device_preview_input",
    {
      scope: PreviewScopeSchema,
      leaseId: IdSchema,
      inputSeq: z.number().int().min(0).max(0xffffffff),
      grantEpoch,
      input: DevicePreviewInputSchema,
    },
    "client_to_proxy",
  ),
  controlSchema("device_preview_input_ack", DevicePreviewInputAckSchema, "proxy_to_client"),
  strictControl("device_preview_quality", { ...previewLease, quality: DevicePreviewQualitySchema }),
  strictControl("device_preview_direct_attach", directPreviewRoute),
  strictControl("device_preview_direct_detach", directPreviewRoute),
  strictControl("device_preview_direct_started", {
    streamId: IdSchema,
    leaseId: IdSchema,
    peerId: IdSchema,
    sequence: z.number().int().min(0).max(0xffffffff),
  }),
  strictControl("device_preview_input_grant", previewGrant),
  strictControl("device_preview_input_grant_ack", { ...previewGrant, success: z.boolean() }),
  strictControl("device_preview_input_release", {
    ...previewLease,
    grantEpoch,
    inputSeq: z.number().int().min(0).max(0xffffffff),
  }),
  strictControl("device_preview_frame_ack", {
    scope: PreviewScopeSchema,
    leaseId: IdSchema,
    sequence: z.number().int().min(0).max(0xffffffff),
  }),
  // Relay-internal ordering barrier. It is deliberately absent from both public direction sets:
  // browsers cannot abort another viewer's queued input, and Proxy never sends it to browsers.
  strictControl("device_preview_input_revoke", {
    ...previewGrant,
    reason: z.literal("control_taken_over"),
  }),
  strictControl("device_preview_control_claim_request", {
    ...RequiredRequestIdShape,
    scope: PreviewScopeSchema,
    leaseId: IdSchema,
  }),
  controlSchema("device_preview_control_claim_response", DevicePreviewControlClaimResponseSchema),
  control("device_preview_control_revoked_push", {
    grantEpoch,
    scope: PreviewScopeSchema,
    leaseId: IdSchema,
    reason: z.enum(["taken_over", "stream_closed", "proxy_offline", "lease_expired"]),
  }),

  // 客户端注册协议
  control("client_register", {
    remoteDesktopVersions: RemoteDesktopVersions.optional(),
    protocolVersion: z.literal(RELAY_CONTROL_PROTOCOL_VERSION),
    clientId: IdSchema,
    allowDistinctClientId: z.boolean().optional(),
    userAgent: z.string().optional(),
    platform: z.string().optional(),
    maxTouchPoints: z.number().int().nonnegative().optional(),
    browserName: z.string().min(1),
    osName: z.string().min(1),
    deviceKind: z.enum(["desktop", "tablet", "phone", "unknown"]),
  }),
  controlSchema("client_register_response", ClientRegisterResponseSchema),

  // Proxy 离线通知
  control("proxy_offline", {
    proxyId: IdSchema,
  }),

  // 用户明确删除了离线 Proxy。与列表暂时缺项分开建模，客户端据此永久清理选择态。
  control("proxy_removed", {
    proxyId: IdSchema,
  }),

  // Proxy 主动断开，relay 立即清理资源
  control("proxy_disconnect", {
    proxyId: IdSchema,
  }),

  // Proxy 重连后通知 client 恢复
  control("proxy_online", {
    ...E2eeBindingFields,
    bindingId: IdSchema.optional(),
    proxyId: IdSchema,
  }),

  strictControl("filesystem_roots_request", { ...RequestIdShape }, "client_to_proxy"),
  control(
    "filesystem_roots_response",
    {
      ...RequestIdShape,
      ...RequestErrorShape,
      roots: z.array(FileSystemRootSchema),
    },
    "proxy_to_client",
  ),

  // 目录列表请求与响应
  strictControl(
    "dir_list_request",
    {
      ...RequestIdShape,
      path: z.string(),
      includeHidden: z.boolean(),
    },
    "client_to_proxy",
  ),
  control(
    "dir_list_response",
    {
      ...RequestIdShape,
      ...RequestErrorShape,
      entries: z.array(DirEntrySchema),
      path: z.string(),
      includeHidden: z.boolean(),
    },
    "proxy_to_client",
  ),

  // 目录创建请求与响应
  control("dir_create_request", { ...RequestIdShape, path: z.string() }, "client_to_proxy"),
  control(
    "dir_create_response",
    {
      ...RequestIdShape,
      ...RequestErrorShape,
      path: z.string(),
      success: z.boolean(),
    },
    "proxy_to_client",
  ),

  // 命令列表推送，proxy 将可用命令列表推给 client
  control(
    "command_list_push",
    {
      sessionId: IdSchema,
      commands: z.array(CommandEntrySchema),
    },
    "proxy_to_client",
  ),

  // 文件树推送: 按目录分组, 首组 path 即为 session cwd。
  // 前端把它写入普通目录树；includeHidden=true 的按需响应使用独立缓存。
  control(
    "file_tree_push",
    {
      groups: z.array(FileTreeGroupSchema),
    },
    "proxy_to_client",
  ),

  // 会话列表请求与权限模式变更
  strictControl("session_list_request", {}, "client_to_proxy"),
  strictControl(
    "session_layout_update",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      change: ActiveSessionLayoutChangeSchema,
    },
    "client_to_proxy",
  ),
  strictControl(
    "session_layout_update_response",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      success: z.boolean(),
      layout: ActiveSessionLayoutSchema,
      revision: z.number().int().nonnegative(),
      ...RequestErrorShape,
    },
    "proxy_to_client",
  ),
  control(
    "permission_mode_change",
    {
      mode: z.enum(["default", "auto_accept", "plan"]),
      // sessionId 可选：传入时 proxy 按该会话的 mode 分叉（PTY 发 Tab ANSI），未传走全局日志行为
      sessionId: IdSchema.optional(),
    },
    "client_to_proxy",
  ),

  // 会话历史浏览
  control("session_history_request", RequiredRequestIdShape, "client_to_proxy"),
  control(
    "session_history_response",
    {
      ...RequiredRequestIdShape,
      ...RequestErrorShape,
      success: z.boolean(),
      sessions: z.array(HistorySessionSchema),
    },
    "proxy_to_client",
  ),
  control(
    "session_history_trash_request",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      sessions: z
        .array(
          z.object({
            ...HistorySessionIdentityShape,
            id: z.string().regex(/^[A-Za-z0-9_-]+$/),
          }),
        )
        .min(1),
    },
    "client_to_proxy",
  ),
  control(
    "session_history_trash_response",
    {
      ...RequiredRequestIdShape,
      scope: PreviewScopeSchema,
      results: z.array(
        z.object({
          ...HistorySessionIdentityShape,
          error: z.string().optional(),
        }),
      ),
    },
    "proxy_to_client",
  ),

  // PTY 语义状态，从 Envelope 迁移到 Control 层
  control("pty_state", { sessionId: IdSchema, payload: PtyStatePayloadSchema }, "proxy_to_client"),

  // Provider 语义状态，来自 Claude/Codex hook 等结构化事件，不从 PTY 字节推断
  control(
    "agent_status",
    { sessionId: IdSchema, payload: AgentStatusPayloadSchema },
    "proxy_to_client",
  ),

  // 终端标题变化，proxy -> client
  control("terminal_title", { sessionId: IdSchema, title: z.string() }, "proxy_to_client"),

  // 终端尺寸变化，proxy -> client
  control(
    "terminal_resize",
    {
      sessionId: IdSchema,
      cols: z.number().int().positive(),
      rows: z.number().int().positive(),
      // PTY output and resize events share one ordered render sequence. The client can therefore
      // place a resize between the exact byte frames that preceded and followed it.
      outputSeq: z.number().int().nonnegative(),
    },
    "proxy_to_client",
  ),
  control(
    "terminal_resize_request",
    { sessionId: IdSchema, cols: z.number().int().positive(), rows: z.number().int().positive() },
    "client_to_proxy",
  ),

  // 远程终止 JSON 会话，client -> proxy
  strictControl("session_terminate", { sessionId: IdSchema }, "client_to_proxy"),
  control(
    "session_rename",
    { ...RequestIdShape, sessionId: IdSchema, name: z.string() },
    "client_to_proxy",
  ),
  control(
    "session_rename_response",
    {
      ...RequestIdShape,
      sessionId: IdSchema,
      success: z.boolean(),
      name: z.string().optional(),
      ...RequestErrorShape,
    },
    "proxy_to_client",
  ),

  // 中断当前 turn，client -> proxy；JSON 由 session-worker 打断 Claude 子进程并保留会话。
  control("session_worker_abort", { sessionId: IdSchema }, "client_to_proxy"),

  // turn 完成信号，proxy -> client，对应 claude stream-json 的 result 事件
  control(
    "turn_result",
    {
      sessionId: IdSchema,
      success: z.boolean(),
      isError: z.boolean(),
      // 启动压缩被拒绝时只结束等待并提示，不添加助手回复。
      compactStartFailed: z.literal(true).optional(),
      // stream-json result.result 是本轮最终文本。assistant_message 流丢失或 CLI 未发增量时，
      // Web 用它作为 JSON 模式兜底展示，避免 turn 已结束但界面空白。
      result: z.string().optional(),
    },
    "proxy_to_client",
  ),

  // 客户端发送到 PTY 的原始字节（ANSI 序列），不追加换行
  control(
    "remote_input_raw",
    { sessionId: IdSchema, data: z.string(), traceId: IdSchema.optional() },
    "client_to_proxy",
  ),
  // 客户端询问 proxy 的环境信息 (home 路径等), client -> proxy -> response
  // FilePathPicker 用 homePath 作为 select 模式下的默认起点, 新建会话时打开即可浏览
  controlSchema("proxy_info_request", ProxyInfoRequestSchema, "client_to_proxy"),
  controlSchema("proxy_info", ProxyInfoResponseSchema, "proxy_to_client"),
  control(
    "agent_cli_config_update",
    { ...RequestIdShape, provider: z.enum(providerValues), path: z.string().min(1) },
    "client_to_proxy",
  ),
  control(
    "agent_cli_config_update_response",
    {
      ...RequestIdShape,
      provider: z.enum(providerValues),
      agentCli: AgentCliStatusSchema.optional(),
      ...RequestErrorShape,
    },
    "proxy_to_client",
  ),

  // 远程创建会话，client -> proxy -> response。PTY 初始几何是一次性的；
  // 创建后尺寸由会话端持有，浏览器刷新、重连或换设备不重排既有内容。
  controlSchema("session_create", SessionCreateSchema, "client_to_proxy"),
  controlSchema("session_create_response", SessionCreateResponseSchema, "proxy_to_client"),

  // 会话创建响应已经成功返回、页面已进入终端后，Provider 仍可能在 bootstrap 阶段
  // 非零退出。把可识别的运行时错误结构化推给 Web，避免关键错误只留在终端闪屏里。
  control(
    "session_runtime_error",
    {
      sessionId: IdSchema,
      error: z.string(),
      errorCode: ControlErrorCodeSchema,
      activeWriterPid: z.number().int().positive().optional(),
    },
    "proxy_to_client",
  ),

  // 客户端请求会话历史消息，client -> proxy
  control(
    "session_messages_request",
    {
      ...RequestIdShape,
      sessionId: IdSchema,
      limit: z.number().int().min(1).max(200).optional(),
      before: z.string().optional(),
      e2eeDeflate: z.boolean().optional(),
    },
    "client_to_proxy",
  ),

  control(
    "session_controls_push",
    { sessionId: IdSchema, controls: SessionControlsStateSchema },
    "proxy_to_client",
  ),
  control(
    "session_model_update",
    {
      ...RequiredRequestIdShape,
      sessionId: IdSchema,
      modelId: IdSchema,
      reasoningEffort: IdSchema.optional(),
    },
    "client_to_proxy",
  ),
  control(
    "session_model_update_response",
    {
      ...RequiredRequestIdShape,
      sessionId: IdSchema,
      success: z.boolean(),
      controls: SessionControlsStateSchema.optional(),
      ...RequestErrorShape,
    },
    "proxy_to_client",
  ),
  control(
    "session_compact_request",
    { ...RequiredRequestIdShape, sessionId: IdSchema },
    "client_to_proxy",
  ),
  control(
    "session_compact_response",
    { ...RequiredRequestIdShape, sessionId: IdSchema, success: z.boolean(), ...RequestErrorShape },
    "proxy_to_client",
  ),

  // 客户端请求会话资源（命令列表、模型控制和文件树），client -> proxy
  control(
    "session_resources_request",
    { ...RequiredRequestIdShape, sessionId: IdSchema, e2eeDeflate: z.boolean().optional() },
    "client_to_proxy",
  ),
  control(
    "session_resources_response",
    {
      ...RequiredRequestIdShape,
      ...RequestErrorShape,
      sessionId: IdSchema,
      commands: z.array(CommandEntrySchema),
      controls: SessionControlsStateSchema.optional(),
      groups: z.array(FileTreeGroupSchema),
    },
    "proxy_to_client",
  ),

  // 会话级 Git Source Control 只读查询（全程走私有 E2EE 通道，Relay 盲转发）
  strictControl(
    "source_control_status_request",
    {
      ...RequiredRequestIdShape,
      sessionId: IdSchema,
      includeStats: z.boolean().optional(),
      commitLimit: z.number().int().min(0).max(SOURCE_CONTROL_MAX_COMMITS).optional(),
      worktreePath: SourceControlWorktreePathSchema.optional(),
    },
    "client_to_proxy",
  ),
  control(
    "source_control_status_response",
    {
      ...RequiredRequestIdShape,
      ...RequestErrorShape,
      sessionId: IdSchema,
      available: z.boolean(),
      repoRoot: z.string().max(4096).optional(),
      repoName: z.string().max(256).optional(),
      cwdRelativePath: z.string().max(4096).optional(),
      branch: SourceControlBranchInfoSchema.optional(),
      worktrees: z.array(SourceControlWorktreeSchema).max(SOURCE_CONTROL_MAX_WORKTREES).optional(),
      staged: z.array(SourceControlFileEntrySchema).max(SOURCE_CONTROL_MAX_FILES),
      unstaged: z.array(SourceControlFileEntrySchema).max(SOURCE_CONTROL_MAX_FILES),
      totalChangedCount: z.number().int().nonnegative(),
      truncatedFiles: z.boolean().optional(),
      commits: z.array(SourceControlCommitSummarySchema).max(SOURCE_CONTROL_MAX_COMMITS),
    },
    "proxy_to_client",
  ),
  strictControl(
    "source_control_commit_files_request",
    {
      ...RequiredRequestIdShape,
      sessionId: IdSchema,
      oid: GitCommitOidSchema,
      worktreePath: SourceControlWorktreePathSchema.optional(),
    },
    "client_to_proxy",
  ),
  control(
    "source_control_commit_files_response",
    {
      ...RequiredRequestIdShape,
      ...RequestErrorShape,
      sessionId: IdSchema,
      oid: GitCommitOidSchema,
      commit: SourceControlCommitDetailSchema.optional(),
      files: z.array(SourceControlFileEntrySchema).max(SOURCE_CONTROL_MAX_FILES),
      truncatedFiles: z.boolean().optional(),
    },
    "proxy_to_client",
  ),
  strictControl(
    "source_control_diff_request",
    {
      ...RequiredRequestIdShape,
      sessionId: IdSchema,
      target: SourceControlDiffTargetSchema,
      path: SourceControlRepoPathSchema,
      oldPath: SourceControlRepoPathSchema.optional(),
      status: SourceControlFileStatusSchema.optional(),
      worktreePath: SourceControlWorktreePathSchema.optional(),
    },
    "client_to_proxy",
  ),
  control(
    "source_control_diff_response",
    {
      ...RequiredRequestIdShape,
      ...RequestErrorShape,
      sessionId: IdSchema,
      target: SourceControlDiffTargetSchema,
      path: SourceControlRepoPathSchema,
      oldPath: SourceControlRepoPathSchema.optional(),
      status: SourceControlFileStatusSchema.optional(),
      diff: SourceControlFileDiffSchema.optional(),
    },
    "proxy_to_client",
  ),

  // 客户端请求当前 provider 语义状态；不经 relay 缓存，由 proxy 返回当前值
  control(
    "agent_status_request",
    { ...RequestIdShape, sessionId: IdSchema.optional(), e2eeDeflate: z.boolean().optional() },
    "client_to_proxy",
  ),
  control(
    "agent_status_response",
    {
      ...RequestIdShape,
      statuses: z.array(z.object({ sessionId: IdSchema, payload: AgentStatusPayloadSchema })),
    },
    "proxy_to_client",
  ),

  // 客户端确认已收到审批请求；proxy 只记录送达状态，不把它当成用户决策
  control(
    "permission_request_delivered",
    { sessionId: IdSchema, requestId: IdSchema },
    "client_to_proxy",
  ),
  control(
    "tool_approve",
    { sessionId: IdSchema, payload: ToolApprovePayloadSchema },
    "client_to_proxy",
  ),
  control("tool_deny", { sessionId: IdSchema, payload: ToolDenyPayloadSchema }, "client_to_proxy"),

  // proxy 确认用户决策已进入 provider/worker 路径；web 用它更新审批卡片状态
  control(
    "permission_decision_result",
    {
      sessionId: IdSchema,
      requestId: IdSchema,
      toolCallId: IdSchema.optional(),
      decisionKind: ToolDecisionKindSchema.optional(),
      summary: z.string().max(512).optional(),
      decidedAt: z.number().optional(),
      outcome: z.enum(["allow", "deny"]),
      delivered: z.boolean(),
      message: z.string().optional(),
      cursorAnswer: CursorAnswerSchema.optional(),
    },
    "proxy_to_client",
  ),

  // proxy 推送当前 pending 的工具审批列表，client 据此恢复审批卡片
  control(
    "pending_approvals_push",
    {
      sessionId: IdSchema,
      recentDecisions: z.array(RecentDecisionSchema).max(32).optional(),
      approvals: z.array(
        z.object({
          requestId: IdSchema,
          toolCallId: IdSchema.optional(),
          toolName: z.string(),
          input: z.record(z.string(), z.unknown()),
          options: z.array(ApprovalOptionSchema).optional(),
          cursorPrompt: CursorPromptSchema.optional(),
        }),
      ),
    },
    "proxy_to_client",
  ),

  control(
    "cursor_session_ui",
    {
      sessionId: IdSchema,
      payload: CursorSessionUiSchema,
    },
    "proxy_to_client",
  ),

  // 恢复会话时推送历史消息，proxy -> client
  control(
    "session_history_messages",
    {
      ...RequestIdShape,
      ...RequestErrorShape,
      sessionId: IdSchema,
      before: z.string().optional(),
      messages: z.array(SessionHistoryMessageSchema),
      hasMore: z.boolean().optional(),
      nextBefore: z.string().optional(),
    },
    "proxy_to_client",
  ),

  // proxy 重连后同步活跃 session 列表给 relay。session_sync 由 relay 自消费（更新 proxy-session
  // 关联）不转发给 client，因此**没有** direction 标注——RelayControlDirection 只描述转发流。
  strictControl("session_sync", {
    ...syncFields,
    sessions: z.array(z.union([ActiveSessionRouteSchema, LegacySessionRouteSchema])),
  }),

  // Proxy-to-Proxy only. No client direction or historical replay.
  strictControl("agent_subagent_peers", {
    connectionId: IdSchema,
    peers: z.array(SubagentPeerSchema),
  }),
  strictControl("agent_subagent_request", {
    connectionId: IdSchema,
    rpcId: IdSchema,
    targetProxyId: IdSchema,
    operation: SubagentOperationSchema,
  }),
  strictControl("agent_subagent_command", {
    connectionId: IdSchema,
    rpcId: IdSchema,
    sourceProxyId: IdSchema,
    operation: SubagentOperationSchema,
  }),
  strictControl("agent_subagent_result", {
    connectionId: IdSchema,
    rpcId: IdSchema,
    result: SubagentResultSchema,
  }),
  strictControl("agent_subagent_response", {
    connectionId: IdSchema,
    rpcId: IdSchema,
    result: SubagentResultSchema,
  }),
  strictControl("agent_subagent_child_update", {
    connectionId: IdSchema,
    peerProxyId: IdSchema,
    child: SubagentSnapshotSchema,
  }),
  strictControl(
    "subagent_close",
    { bindingId: IdSchema, relationId: IdSchema, parentSessionId: IdSchema },
    "client_to_proxy",
  ),
  ...delegationControls(),

  // PTY 会话订阅，client -> proxy，触发 terminal serialize() 返回当前状态
  control(
    "session_subscribe",
    { sessionId: IdSchema, requestId: IdSchema, e2eeDeflate: z.boolean().optional() },
    "client_to_proxy",
  ),

  // PTY 会话快照，proxy -> client，serialize() 的全量终端状态
  control(
    "session_snapshot",
    {
      sessionId: IdSchema,
      cols: z.number().int().positive(),
      rows: z.number().int().positive(),
      data: z.string(),
      outputSeq: z.number().int().nonnegative(),
      requestId: IdSchema,
    },
    "proxy_to_client",
  ),
] as const;

// Keep the legacy content schema disjoint from the authenticated handshake.
// In particular an init or challenge cannot carry a plaintext fallback copy.
function delegationControls() {
  const key = z.string().regex(/^[A-Za-z0-9_-]{59}$/u);
  const proof = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
  const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/u);
  const peer = z.strictObject({
    networkId: IdSchema,
    proxyId: IdSchema,
    deviceId: IdSchema,
    authEpoch: z.number().int().positive(),
    ed25519PublicKey: key,
    x25519PublicKey: key,
  });
  const handshake = z.strictObject({ ephemeral: key, nonce: proof, signature });
  const route = {
    sourceSessionId: DelegationId,
    targetSessionId: DelegationId,
    replyTo: DelegationId.optional(),
    sizes: z.array(UploadBytes).max(65536),
    hello: handshake,
  };
  const transaction = { requestId: DelegationId, deliveryId: IdSchema };
  const encoded = (limit: number) =>
    z
      .string()
      .min(38)
      .max(limit)
      .regex(/^[A-Za-z0-9_-]+$/u);
  const sealed = (limit: number) => z.strictObject({ ciphertext: encoded(limit) });
  return [
    strictControl("agent_delegate_send", {
      requestId: DelegationId,
      ...delegationContent,
      replyProof: z.string().length(43).optional(),
    }),
    strictControl("agent_delegate_prepare", {
      deliveryId: IdSchema,
      messageId: DelegationId,
      sourceProxyId: IdSchema,
      targetProxyId: IdSchema,
      ...delegationContent,
      replyProof: z.string().length(43),
    }),
    strictControl("agent_delegate_init", {
      ...route,
      requestId: DelegationId,
      replyProof: z.string().length(43).optional(),
    }),
    strictControl("agent_delegate_challenge", {
      ...route,
      deliveryId: IdSchema,
      messageId: DelegationId,
      targetProxyId: IdSchema,
      source: peer,
      replyProof: proof,
    }),
    strictControl("agent_delegate_prepared", {
      deliveryId: IdSchema,
      answer: handshake.optional(),
    }),
    strictControl("agent_delegate_ready", {
      ...transaction,
      targetProxyId: IdSchema,
      security: z.strictObject({ target: peer, answer: handshake }).optional(),
    }),
    strictControl("agent_delegate_payload", {
      ...transaction,
      ciphertext: encoded(8 * 1024 * 1024),
      signature,
    }),
    strictControl("agent_delegate_accepted", { ...transaction, proof }),
    strictControl("agent_delegate_commit", { ...transaction, proof: proof.optional() }),
    strictControl("agent_delegate_cancel", { requestId: DelegationId }),
    strictControl("agent_delegate_abort", { deliveryId: IdSchema }),
    strictControl("agent_delegate_ack", {
      deliveryId: IdSchema,
      status: DelegationStatusSchema,
      proof: proof.optional(),
    }),
    strictControl("agent_delegate_result", {
      requestId: DelegationId,
      status: DelegationStatusSchema,
      proof: proof.optional(),
    }),
    // Only the Relay can report time actually spent waiting on its data budget.
    strictControl("agent_delegate_pacing", {
      ...delegationStream,
      deliveryId: IdSchema,
      index: UploadBytes,
      waitedMs: UploadBytes,
    }),

    // This peer only accepts ordered attachment writes for the prepared delivery.
    // No browser binding or Web file/preview control is shared with the other Proxy.
    strictControl("agent_delegate_peer_offer", {
      ...delegationPeer,
      offer: delegationSdp.or(sealed(128 * 1024)),
    }),
    strictControl("agent_delegate_peer_answer", {
      ...delegationPeer,
      answer: delegationSdp.or(sealed(128 * 1024)),
    }),
    strictControl("agent_delegate_peer_candidate", {
      ...delegationPeer,
      candidate: FileIceCandidateSchema.or(sealed(16 * 1024)),
    }),
    strictControl("agent_delegate_peer_close", delegationPeer),
    strictControl("agent_delegate_peer_progress", {
      ...delegationPeer,
      index: UploadBytes,
      offset: UploadBytes,
    }),
    strictControl("agent_delegate_peer_published", { ...delegationPeer, index: UploadBytes }),

    // These messages travel on /proxy-files with the binary stream. A fresh
    // streamId on recovery fences late frames from the interrupted attempt.
    strictControl("agent_delegate_file_open", {
      ...delegationStream,
      deliveryId: IdSchema,
      index: UploadBytes,
    }),
    strictControl("agent_delegate_file_ack", { ...delegationStream, offset: UploadBytes }),
    strictControl("agent_delegate_file_finish", delegationStream),
    strictControl("agent_delegate_file_saved", delegationStream),
    strictControl("agent_delegate_file_reset", { ...delegationStream, retryable: z.boolean() }),
  ] as const;
}

const relayControlSchemas = relayControlDefinitions.map((definition) => definition.schema) as [
  (typeof relayControlDefinitions)[number]["schema"],
  ...Array<(typeof relayControlDefinitions)[number]["schema"]>,
];

export const RelayControlSchema = z.discriminatedUnion("type", relayControlSchemas);

export type RelayControlMessage = z.infer<typeof RelayControlSchema>;
export type RelayControlType = RelayControlMessage["type"];
export type DelegationPeerMessage = Extract<
  RelayControlMessage,
  { type: `agent_delegate_peer_${string}` }
>;
export function isDelegationPeerMessage(
  message: RelayControlMessage,
): message is DelegationPeerMessage {
  return message.type.startsWith("agent_delegate_peer_");
}

export type DelegationFileMessage = Extract<
  RelayControlMessage,
  { type: `agent_delegate_file_${string}` }
>;
export function isDelegationFileMessage(
  message: RelayControlMessage,
): message is DelegationFileMessage {
  return message.type.startsWith("agent_delegate_file_");
}

export const ProxyToClientRelayControlTypes = new Set(
  relayControlDefinitions
    .filter((definition) => definition.directions.has("proxy_to_client"))
    .map((definition) => definition.type),
);

export function isProxyToClientRelayControlType(type: RelayControlType): boolean {
  return ProxyToClientRelayControlTypes.has(type);
}

export const ClientToProxyRelayControlTypes = new Set(
  relayControlDefinitions
    .filter((definition) => definition.directions.has("client_to_proxy"))
    .map((definition) => definition.type),
);

export function isClientToProxyRelayControlType(type: RelayControlType): boolean {
  return ClientToProxyRelayControlTypes.has(type);
}
