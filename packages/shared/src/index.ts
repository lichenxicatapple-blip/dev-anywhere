// schemas
export * from "./schemas/e2ee.js";
export * from "./e2ee.js";
export * from "./e2ee-compression.js";
export * from "./e2ee-client.js";
export * from "./e2ee-clipboard.js";
export * from "./e2ee-desktop.js";
export * from "./e2ee-media.js";
export { PTY_DEFAULT_FOREGROUND, PTY_DEFAULT_BACKGROUND } from "./constants/terminal-colors.js";
export { IdSchema } from "./schemas/id.js";
export {
  DELEGATION_ACK_BYTES,
  DELEGATION_CHUNK_BYTES,
  DELEGATION_WINDOW_BYTES,
  DELEGATION_IDLE_MS,
  DELEGATION_STREAM_PREFIX,
  DELEGATION_RECORD_MAGIC,
  DELEGATION_RECORD_OVERHEAD,
  delegationWireSize,
  delegationPlainSize,
  DelegationModeSchema,
  DelegationFileSchema,
  type DelegationMode,
  type DelegationFile,
  DelegationResultSchema,
  DelegationTextSchema,
  type DelegationResult,
} from "./schemas/delegation.js";
export { MessageEnvelopeSchema } from "./schemas/envelope.js";
export type { MessageEnvelope, MessageType, MessageSource } from "./schemas/envelope.js";
export { MESSAGE_ENVELOPE_VERSION } from "./constants/envelope.js";
export {
  UserInputPayloadSchema,
  AssistantMessagePayloadSchema,
  ThinkingPayloadSchema,
} from "./schemas/chat.js";
export type { UserInputPayload, AssistantMessagePayload, ThinkingPayload } from "./schemas/chat.js";
export {
  ApprovalOptionKindSchema,
  ApprovalOptionSchema,
  CursorAnswerSchema,
  CursorAskQuestionAnswerSchema,
  CursorAskQuestionPromptSchema,
  CursorCreatePlanAnswerSchema,
  CursorCreatePlanPromptSchema,
  CursorPromptSchema,
  CursorSessionUiSchema,
  CursorTodoSchema,
  CursorTodoStatusSchema,
  ToolUseRequestPayloadSchema,
  ToolApprovePayloadSchema,
  ToolDenyPayloadSchema,
  ToolResultPayloadSchema,
  validToolCallId,
} from "./schemas/tool.js";
export type {
  ApprovalOptionKind,
  ApprovalOption,
  CursorAnswer,
  CursorPrompt,
  CursorSessionUi,
  CursorTodo,
  ToolUseRequestPayload,
  ToolApprovePayload,
  ToolDenyPayload,
  ToolResultPayload,
  RecentDecision,
} from "./schemas/tool.js";
export {
  ActiveSessionLayoutSchema,
  normalizeActiveSessionLayout,
  applyActiveSessionLayoutChange,
  type ActiveSessionLayout,
  type ActiveSessionLayoutChange,
} from "./active-session-layout.js";
export {
  TerminalShellFamilySchema,
  SessionInfoSchema,
  SessionExitInfoSchema,
  SessionListPayloadSchema,
  SessionStatusPayloadSchema,
  PtyStatePayloadSchema,
  AgentStatusPayloadSchema,
} from "./schemas/session.js";
export type {
  TerminalShellFamily,
  SessionInfo,
  RemoteSubagent,
  SessionExitInfo,
  SessionListPayload,
  SessionStatusPayload,
  PtyStatePayload,
  AgentStatusPayload,
} from "./schemas/session.js";
export {
  HeartbeatPayloadSchema,
  AuthPayloadSchema,
  SyncRequestPayloadSchema,
  SyncResponsePayloadSchema,
} from "./schemas/system.js";
export type {
  HeartbeatPayload,
  AuthPayload,
  SyncRequestPayload,
  SyncResponsePayload,
} from "./schemas/system.js";
export {
  VoiceConfigUpdateSchema,
  VoiceIdleTimeoutMinutesSchema,
  voiceIdleTimeoutValues,
  DOUBAO_DEFAULT_IDLE_TIMEOUT_MINUTES,
  VoiceCapabilitiesSchema,
  VoiceOptionSchema,
  VoiceProviderConfigSchema,
  DOUBAO_DEFAULT_RESOURCE_ID,
  DOUBAO_DEFAULT_SPEAKER,
  DOUBAO_DEFAULT_SPEECH_STYLE,
  DOUBAO_SPEECH_STYLES,
  voiceSpeechStyleValues,
  voiceSpeakerGenderValues,
  getDoubaoSpeechStyles,
  resolveDoubaoSpeakerGender,
  DOUBAO_DEFAULT_BOT_NAME,
  DOUBAO_OFFICIAL_VOICES,
  createBundledDoubaoVoiceCapabilities,
  isDoubaoOfficialVoice,
  isValidDoubaoSpeaker,
  voiceOptionGenderValues,
  voiceOptionSourceValues,
  voiceProviderValues,
} from "./schemas/voice.js";
export type {
  VoiceCapabilities,
  VoiceConfigUpdate,
  VoiceIdleTimeoutMinutes,
  VoiceOption,
  VoiceProviderConfig,
  VoiceSpeechStyle,
  VoiceSpeakerGender,
} from "./schemas/voice.js";
export { PreviewScopeSchema } from "./schemas/preview-scope.js";
export type { PreviewScope } from "./schemas/preview-scope.js";
export {
  SOURCE_CONTROL_MAX_FILES,
  SOURCE_CONTROL_MAX_COMMITS,
  SOURCE_CONTROL_MAX_WORKTREES,
  SOURCE_CONTROL_MAX_FULL_TEXT_BYTES,
  SOURCE_CONTROL_MAX_FULL_TEXT_CHARS,
  SOURCE_CONTROL_MAX_PATCH_BYTES,
  SOURCE_CONTROL_MAX_DIFF_LINES,
  SOURCE_CONTROL_MAX_IMAGE_SIDE_BYTES,
  GitCommitOidSchema,
  isValidSourceControlRepoPath,
  SourceControlRepoPathSchema,
  sourceControlFileStatusValues,
  SourceControlFileStatusSchema,
  SourceControlFileEntrySchema,
  SourceControlWorktreeSchema,
  SourceControlBranchInfoSchema,
  SourceControlCommitSummarySchema,
  SourceControlCommitDetailSchema,
  SourceControlDiffTargetSchema,
  SourceControlDiffLineSchema,
  SourceControlDiffHunkSchema,
  sourceControlImageMimeValues,
  SourceControlImageMimeSchema,
  SourceControlImageSideSchema,
  SourceControlFileDiffSchema,
} from "./schemas/source-control.js";
export type {
  GitCommitOid,
  SourceControlRepoPath,
  SourceControlFileStatus,
  SourceControlFileEntry,
  SourceControlWorktree,
  SourceControlBranchInfo,
  SourceControlCommitSummary,
  SourceControlCommitDetail,
  SourceControlDiffTarget,
  SourceControlDiffLine,
  SourceControlDiffHunk,
  SourceControlImageMime,
  SourceControlImageSide,
  SourceControlFileDiff,
} from "./schemas/source-control.js";
export {
  PROXY_UPGRADE_BOOTSTRAP_VERSION,
  ProxyUpgradeBootstrapResponseSchema,
} from "./schemas/proxy-upgrade-bootstrap.js";
export type { ProxyUpgradeBootstrapResponse } from "./schemas/proxy-upgrade-bootstrap.js";
export {
  PreviewHtmlEntriesSchema,
  PreviewSourceSchema,
  PreviewStateSchema,
  PreviewSummarySchema,
  TunnelProviderSchema,
  WebPreviewCapabilitySchema,
  WebPreviewNameSchema,
  WebPreviewPathSchema,
  WebPreviewRelayModeSchema,
  WebPreviewRelayStatusSchema,
  WebPreviewSourceInputSchema,
  WebPreviewTunnelStatusSchema,
  previewStateValues,
  tunnelProviderValues,
  webPreviewRelayModeValues,
} from "./schemas/web-preview.js";
export {
  DevicePreviewCapabilitySchema,
  DevicePreviewH264StreamProfileSchema,
  DevicePreviewInputSchema,
  DevicePreviewDirectInputSchema,
  DevicePreviewQualitySchema,
  DevicePreviewJpegStreamProfileSchema,
  DevicePreviewNameSchema,
  DevicePreviewOrientationSchema,
  DevicePreviewPlatformSchema,
  DevicePreviewStreamFlowSchema,
  DevicePreviewStreamFormatSchema,
  DevicePreviewStreamProfileSchema,
  DevicePreviewStreamRegisterResponseSchema,
  DevicePreviewStreamRegisterSchema,
  DevicePreviewStreamServerMessageSchema,
  DevicePreviewStreamStopReasonSchema,
  DevicePreviewSummarySchema,
  DevicePreviewListSchema,
  DevicePreviewStateSchema,
  DevicePreviewTargetSchema,
  DevicePreviewTouchPhaseSchema,
  DevicePreviewToolStatusSchema,
  devicePreviewOrientationValues,
  devicePreviewPlatformValues,
  devicePreviewStreamFormatValues,
  devicePreviewStreamStopReasonValues,
  devicePreviewTouchPhaseValues,
} from "./schemas/device-preview.js";
export type {
  DevicePreviewCapability,
  DevicePreviewInput,
  DevicePreviewQuality,
  DevicePreviewOrientation,
  DevicePreviewPlatform,
  DevicePreviewStreamFlow,
  DevicePreviewStreamFormat,
  DevicePreviewStreamProfile,
  DevicePreviewStreamRegister,
  DevicePreviewStreamRegisterResponse,
  DevicePreviewStreamServerMessage,
  DevicePreviewStreamStopReason,
  DevicePreviewSummary,
  DevicePreviewState,
  DevicePreviewTarget,
  DevicePreviewTouchPhase,
  DevicePreviewToolStatus,
} from "./schemas/device-preview.js";
export type {
  PreviewSource,
  PreviewState,
  PreviewSummary,
  TunnelProvider,
  WebPreviewCapability,
  WebPreviewRelayMode,
  WebPreviewRelayStatus,
  WebPreviewSourceInput,
  WebPreviewTunnelStatus,
} from "./schemas/web-preview.js";
export {
  VoiceRealtimeClientMessageSchema,
  VoiceRealtimeServerMessageSchema,
  VoiceCopilotActionSchema,
  voiceTtsToneValues,
} from "./schemas/voice-stream.js";
export type {
  VoiceRealtimeClientMessage,
  VoiceRealtimeServerMessage,
  VoiceCopilotAction,
  VoiceTtsTone,
} from "./schemas/voice-stream.js";

// types
export * from "./types/index.js";

// builders
export { buildMessage, serializeControl } from "./builders/index.js";

// slash command helpers
export { isControlSlashCommand } from "./slash-commands.js";
export {
  getToolQuestions,
  isQuestionToolName,
  summarizeQuestions,
  summarizeToolActivity,
  describeToolActivity,
} from "./tool-activity-summary.js";
export { redactToolText, toolErrorOutput } from "./tool-output.js";

// relay control
export {
  RELAY_CONTROL_PROTOCOL_VERSION,
  MAX_RELAY_UPLOAD_CHUNK_BYTES,
  ProxyInfoSchema,
  RelayClientInfoSchema,
  AgentCliAvailabilitySchema,
  AgentCliStatusSchema,
  TerminalShellSchema,
  TerminalShellOptionSchema,
  DirEntrySchema,
  FileSystemRootSchema,
  FileTreeGroupSchema,
  CommandEntrySchema,
  SessionControlsStateSchema,
  HistorySessionSchema,
  SessionHistoryMessageSchema,
  DevicePreviewInputAckSchema,
  RelayControlSchema,
  SessionSyncWireSchema,
  isDelegationPeerMessage,
  type DelegationPeerMessage,
  isDelegationFileMessage,
  type DelegationFileMessage,
  ProxyToClientRelayControlTypes,
  isProxyToClientRelayControlType,
  ClientToProxyRelayControlTypes,
  isClientToProxyRelayControlType,
} from "./schemas/relay-control.js";
export type {
  ProxyInfo,
  RelayClientInfo,
  AgentCliAvailability,
  AgentCliStatus,
  TerminalShell,
  TerminalShellOption,
  DirEntry,
  FileSystemRoot,
  FileTreeGroup,
  CommandEntry,
  SessionControlsState,
  HistorySession,
  HistorySessionIdentity,
  SessionHistoryMessage,
  RelayControlMessage,
  RelayControlType,
} from "./schemas/relay-control.js";
// 类型别名，便于在 handler 签名里写 ControlMessage<"tool_approve"> / Envelope<"user_input">
// 而不是冗长的 Extract<RelayControlMessage, ...>。
import type { RelayControlMessage as _RelayControlMessage } from "./schemas/relay-control.js";
import type { MessageEnvelope as _MessageEnvelope } from "./schemas/envelope.js";
export type ControlMessage<T extends _RelayControlMessage["type"]> = Extract<
  _RelayControlMessage,
  { type: T }
>;
export type Envelope<T extends _MessageEnvelope["type"]> = Extract<_MessageEnvelope, { type: T }>;

// constants
export * from "./schemas/subagent.js";
export { SessionState } from "./constants/session.js";
export {
  SESSION_CREATE_CLIENT_TIMEOUT_MS,
  SESSION_CREATE_RESPONSE_GRACE_MS,
  SESSION_CREATE_SERVER_DEADLINE_MS,
} from "./constants/session-create.js";
export { RelayErrorCode } from "./constants/relay-errors.js";
export { ControlErrorCode } from "./constants/control-errors.js";
export type { ControlErrorCode as ControlErrorCodeType } from "./constants/control-errors.js";
export {
  isProviderId,
  providerValues,
  ptyOwnerValues,
  sessionKindValues,
  sessionModeValues,
} from "./constants/enums.js";
export type { ProviderId, PtyOwner, SessionMode } from "./constants/enums.js";
export {
  PtySemanticState,
  ptySemanticStateValues,
  PTY_INITIAL_MIN_COLS,
  PTY_INITIAL_MIN_ROWS,
  PTY_INITIAL_MAX_COLS,
  PTY_INITIAL_MAX_ROWS,
} from "./constants/pty.js";
export {
  compareProxyRelayProtocolVersions,
  isProxyProtocolRejectDirection,
  ProxyProtocolAdmissionDirection,
  RelayCloseCode,
  RelayProtocolRejectReason,
  type ProxyProtocolAdmissionDirectionType,
  type ProxyProtocolRejectDirection,
  type RelayProtocolRejectReasonType,
} from "./constants/relay-close-codes.js";
export {
  RELAY_BINARY_FRAME_MAX_BYTES,
  RELAY_JSON_MESSAGE_MAX_BYTES,
} from "./constants/wire-limits.js";

// logger 不在主入口导出: 它依赖 node:fs / node:os, 会被 vite 当作浏览器模块拉进 web bundle
// 让整个 web 启动崩。Node 端从 "@dev-anywhere/shared/logger" 子路径导入。

// binary PTY frame codec
export {
  encodeBinaryFrame,
  decodeBinaryFrame,
  binaryFrameHeaderLength,
  encodeFileStreamFrame,
  decodeFileStreamFrame,
  fileStreamFrameHeaderLength,
} from "./binary-frame.js";
export type { DecodedBinaryFrame, DecodedFileStreamFrame } from "./binary-frame.js";
export {
  FileSocketTransport,
  fileSocketErrorCode,
  RELAY_UPLOAD_ACK_BYTES,
} from "./file-socket-transport.js";

export {
  DEVICE_PREVIEW_FRAME_MAX_BYTES,
  DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX,
  DEVICE_PREVIEW_INPUT_CHANNEL_PREFIX,
  DEVICE_PREVIEW_DIRECT_CHUNK_BYTES,
  DEVICE_PREVIEW_DIRECT_PING,
  DEVICE_PREVIEW_DIRECT_PONG,
  DEVICE_PREVIEW_H264_FLAG_CONFIGURATION,
  DEVICE_PREVIEW_H264_FLAG_KEYFRAME,
  DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES,
  DEVICE_PREVIEW_H264_PACKET_SENTINEL,
  DEVICE_PREVIEW_H264_PACKET_VERSION,
  DEVICE_PREVIEW_H264_PROXY_PACKET_FIXED_HEADER_BYTES,
  DEVICE_PREVIEW_HTTP_FRAME_HEADER_BYTES,
  decodeDevicePreviewFrame,
  decodeDevicePreviewH264HttpPacketHeader,
  decodeDevicePreviewH264ProxyPacket,
  decodeDevicePreviewHttpFrameHeader,
  encodeDevicePreviewFrame,
  encodeDevicePreviewH264HttpPacket,
  encodeDevicePreviewH264ProxyPacket,
  encodeDevicePreviewHttpFrame,
} from "./device-preview-frame.js";
export type {
  DecodedDevicePreviewFrame,
  DecodedDevicePreviewH264HttpPacketHeader,
  DecodedDevicePreviewH264ProxyPacket,
  DecodedDevicePreviewHttpFrameHeader,
  DevicePreviewH264Packet,
} from "./device-preview-frame.js";

export { voicePilotMessageId, isVoicePilotMessage } from "./voice-pilot-message.js";

// FSM helper (createFSM / defineFSM)
export { createFSM, defineFSM } from "./state-machine.js";
export {
  canPreviewImageAsWebp,
  isUsefulImagePreview,
  FILE_PEER_STUN_SERVERS,
  FILE_PEER_LEASE_MS,
  FILE_PEER_SETUP_MS,
  MAX_ICE_CANDIDATES,
  RemoteIceCandidates,
  FilePeerRequestSchema,
  FilePeerResponseSchema,
  type FileIceCandidate,
  type FilePeerRequest,
  type FilePeerResponse,
  type DirectTransfer,
  type FileUpload,
  type FileVersion,
} from "./file-peer.js";
export {
  DIRECT_FILE_CHANNEL,
  DIRECT_FILE_PEER_READY,
  DIRECT_FILE_CHUNK_BYTES,
  DirectFileChannel,
  FilePeerTraffic,
  DirectFileConnectionError,
  FileVersionConflict,
  expectFileControl,
  receiveDirectFile,
  sendDirectFile,
} from "./direct-file-transfer.js";
export { encodeContentDisposition } from "./file-content-disposition.js";
export {
  parseRemoteFileRange,
  RemoteFileDirectRangeSchema,
  type RemoteFileDirectRange,
} from "./remote-file-range.js";
export {
  type DesktopVersion,
  type RemoteDesktopPlatform,
  type RemoteDesktopAuthMethod,
  REMOTE_DESKTOP_VERSIONS,
  DESKTOP_SCROLL_LIMIT,
  desktopVersion,
  desktopChannelId,
  supportsDesktopInput,
  validDesktopText,
  validDesktopTyping,
  needsUnicodeInput,
  RemoteDesktopDisplaysSchema,
  type RemoteDesktopDisplay,
  type RemoteDesktopDisplays,
  type RemoteDesktopUnicodeInput,
  REMOTE_DESKTOP_MEDIA_PREFIX,
  REMOTE_DESKTOP_INPUT_PREFIX,
  RemoteDesktopActionSchema,
  RemoteDesktopDirectInputSchema,
  RemoteDesktopInputAckSchema,
  RemoteDesktopFailure,
  type RemoteDesktopInput,
  type RemoteDesktopDirectInput,
  type RemoteDesktopInputAck,
  type RemoteDesktopAction,
  type RemoteDesktopResult,
  type RemoteDesktopEvent,
  type RemoteDesktopErrorCode,
  type RemoteDesktopQuality,
} from "./schemas/remote-desktop.js";
export {
  clientSessionText,
  proxyTicketText,
  pairRequestText,
  pairGrantText,
  pairClaimText,
  sasCode,
  type DevicePublicKeys,
  type PairRequest,
} from "./device-auth.js";
