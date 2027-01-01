import { DevicePreviewInputRoute } from "./device-preview-input-route";
import { createClientUuid } from "@/lib/client-operation-id";
// Relay 协议客户端，处理注册、代理选择、消息发送和控制消息路由
import type { WebSocketManager } from "@/services/websocket";
import {
  MessageEnvelopeSchema,
  CLIPBOARD_CHUNK_BYTES,
  encodeClipboardChunk,
  FileVersionConflict,
  RELAY_CONTROL_PROTOCOL_VERSION,
  REMOTE_DESKTOP_VERSIONS,
  RemoteDesktopActionSchema,
  type RemoteDesktopAction,
  type RemoteDesktopResult,
  type ControlMessage,
  RelayControlSchema,
  RelayProtocolRejectReason,
} from "@dev-anywhere/shared";
import type {
  ActiveSessionLayoutChange,
  AgentStatusPayload,
  AgentCliStatus,
  CommandEntry,
  ControlErrorCodeType,
  DevicePreviewCapability,
  DevicePreviewInput,
  DevicePreviewQuality,
  DevicePreviewStreamProfile,
  DevicePreviewSummary,
  DevicePreviewTarget,
  DirEntry,
  FileUpload,
  FileVersion,
  FileSystemRoot,
  FileTreeGroup,
  HistorySession,
  HistorySessionIdentity,
  MessageEnvelope,
  ProviderId,
  PreviewSummary,
  PreviewScope,
  RelayControlMessage,
  SessionControlsState,
  SourceControlDiffTarget,
  SourceControlFileStatus,
  TerminalShellOption,
  TunnelProvider,
  VoiceConfigUpdate,
  VoiceCapabilities,
  VoiceProviderConfig,
  WebPreviewCapability,
  WebPreviewSourceInput,
} from "@dev-anywhere/shared";
import { SESSION_CREATE_CLIENT_TIMEOUT_MS } from "@dev-anywhere/shared";
import { describeCurrentClientDevice } from "@/lib/client-device";
import { discardUpload, uploadRelayFile } from "@/lib/relay-file-upload";
import {
  DirectFileRoute,
  uploadFileDirect,
  type DirectDownload,
  type FileTransferOptions,
} from "@/lib/direct-file-transfer";
import { measureInitialPtyGeometry } from "@/lib/pty-initial-geometry";
import { samePreviewScope } from "@/services/preview-scope";
import { useAppStore } from "@/stores/app-store";
import { transferFile } from "@/lib/file-transfer-routes";
import { getMediaPreviewKind } from "@/lib/media-preview-path";
import { ImagePreviewLoader, type ImageSnapshot } from "@/lib/image-preview-loader";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
// Allow a provider's 10s history timeout to reach the client before its transport timer expires.
const HISTORY_PAGE_TIMEOUT_MS = 15_000;
// Shutting down can require rediscovery, the native command, and confirmation of disconnect.
const SIMULATOR_SHUTDOWN_TIMEOUT_MS = 60_000;
const LATENCY_PROBE_TIMEOUT_MS = 3_000;

// Voice answers accumulate by question ID across spoken turns. Normalize them
// to the same ordered wire payload used by CursorAskQuestionCard.
export interface IndexedQuestionApproval {
  type: "tool_approve";
  sessionId: string;
  payload: {
    toolId: string;
    cursorAnswer: {
      type: "ask_question";
      outcome: "answered";
      answers: Record<string, { selectedOptionIds: string[]; freeText?: string }>;
    };
  };
}

export type InboundMessage = MessageEnvelope | RelayControlMessage;
type ProxyInfoResult = Array<{
  proxyId: string;
  name?: string;
  osName?: string;
  online: boolean;
  sessions: string[];
}>;
type ProxyRemoveResult = {
  proxyId: string;
  success: boolean;
} & RequestError;
type SessionHistoryMessage = Extract<
  RelayControlMessage,
  { type: "session_history_messages" }
>["messages"][number];
type SessionHistoryPage = {
  messages: SessionHistoryMessage[];
  hasMore: boolean;
  nextBefore?: string;
  before?: string;
};
type AgentStatusSnapshot = Array<{ sessionId: string; payload: AgentStatusPayload }>;
export type SessionResourcesSnapshot = {
  sessionId: string;
  commands: CommandEntry[];
  controls?: SessionControlsState;
  groups: FileTreeGroup[];
} & RequestError;
type RemoteFileUrlResponse = Extract<RelayControlMessage, { type: "remote_file_url_response" }>;
type RemoteFileDisposition = Extract<
  RelayControlMessage,
  { type: "remote_file_url_request" }
>["disposition"];
type RemoteFileUploadUrlResponse = Extract<
  RelayControlMessage,
  { type: "remote_file_upload_url_response" }
>;
type RemoteFileUploadKind = Extract<
  RelayControlMessage,
  { type: "remote_file_upload_url_request" }
>["kind"];
type RemoteFileUrlResult = {
  snapshot?: ImageSnapshot;
  previewUrl?: string;
  mtimeMs?: number;
  direct?: DirectDownload;
  relayUrl?: (signal?: AbortSignal) => Promise<string>;
  sessionId: string;
  success: boolean;
  path?: string;
  url?: string;
  mimeType?: string;
  size?: number;
  expiresAt?: number;
} & RequestError;
type FileUploadResult = {
  sessionId: string;
  success: boolean;
  path?: string;
} & RequestError;

type RelayTransport = Pick<
  WebSocketManager,
  | "e2eeActive"
  | "failPermanently"
  | "markProtocolReady"
  | "onMessage"
  | "onStatusChange"
  | "send"
  | "sendAdmission"
> & {
  readonly clipboardTransport?: WebSocketManager["clipboardTransport"];
  readonly secureDesktopTransport?: boolean;
  desktopCipher?: WebSocketManager["desktopCipher"];
};
type SessionCreateRequest = Extract<RelayControlMessage, { type: "session_create" }>;
type SessionCreateResponse = Extract<RelayControlMessage, { type: "session_create_response" }>;
type SessionCreateInput<T> = T extends unknown
  ? Omit<T, "type" | "requestId" | "cols" | "rows">
  : never;
type SessionRenameResponse = Extract<RelayControlMessage, { type: "session_rename_response" }>;
type SessionRenameResult = {
  sessionId: string;
  success: boolean;
  name?: string;
} & RequestError;
type VoiceConfigResponse = Extract<RelayControlMessage, { type: "voice_config_response" }>;
type VoiceConfigResult = {
  config?: VoiceProviderConfig;
} & RequestError;
type VoiceConfigUpdateResponse = Extract<
  RelayControlMessage,
  { type: "voice_config_update_response" }
>;
type VoiceConfigUpdateResult = {
  success: boolean;
  config?: VoiceProviderConfig;
} & RequestError;
type VoiceConfigTestResponse = Extract<RelayControlMessage, { type: "voice_config_test_response" }>;
type VoiceConfigTestResult = {
  success: boolean;
  audioBase64?: string;
  audioSampleRate?: number;
  audioEncoding?: "pcm_s16le";
  transcript?: string;
} & RequestError;
type VoiceCapabilitiesResponse = Extract<
  RelayControlMessage,
  { type: "voice_capabilities_response" }
>;
type VoiceCapabilitiesResult = {
  capabilities?: VoiceCapabilities;
} & RequestError;
export type LatencyProbeResult = {
  success: boolean;
  rttMs?: number;
  error?: string;
};
type RequestError = { error?: string; errorCode?: ControlErrorCodeType };
type PreviewRequestFailure = { error: string; errorCode: ControlErrorCodeType };
type ProxyEnvironmentInfo = {
  homePath: string;
  agentCli: AgentCliStatus;
  terminalShells?: TerminalShellOption[];
};
type WebPreviewCapabilityResult =
  | { success: true; capability: WebPreviewCapability }
  | ({ success: false } & PreviewRequestFailure);
type PreviewStaticInspectResponse = Extract<
  RelayControlMessage,
  { type: "preview_static_inspect_response" }
>;
type PreviewCreateResponse = Extract<RelayControlMessage, { type: "preview_create_response" }>;
type PreviewRenameResponse = Extract<RelayControlMessage, { type: "preview_rename_response" }>;
type PreviewReconnectResponse = Extract<
  RelayControlMessage,
  { type: "preview_reconnect_response" }
>;
type PreviewCloseResponse = Extract<RelayControlMessage, { type: "preview_close_response" }>;
type PreviewStaticInspectResult =
  | {
      success: true;
      entryPath?: string;
      htmlEntries: string[];
    }
  | ({ success: false } & PreviewRequestFailure);
type PreviewCreateResult =
  | { operationId: string; accepted: true; previewId: string }
  | ({ operationId: string; accepted: false } & PreviewRequestFailure);
type PreviewMutationResult = { operationId: string; previewId: string } & (
  | { success: true }
  | ({ success: false } & PreviewRequestFailure)
);
type PreviewRenameResult = PreviewMutationResult;
interface PreviewListResult {
  epoch: string;
  revision: number;
  previews: PreviewSummary[];
}
type DevicePreviewCapabilityResult =
  | { success: true; capability: DevicePreviewCapability }
  | ({ success: false } & PreviewRequestFailure);
type DevicePreviewTargetsResult =
  | { success: true; targets: DevicePreviewTarget[] }
  | ({ success: false } & PreviewRequestFailure);
type DevicePreviewCreateResult = PreviewCreateResult;
type DevicePreviewMutationResult = PreviewMutationResult;

interface PreviewRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
interface DevicePreviewDataPlaneRequestOptions extends PreviewRequestOptions {
  signal: AbortSignal;
}
interface DevicePreviewListResult {
  epoch: string;
  revision: number;
  previews: DevicePreviewSummary[];
}
type DevicePreviewStreamAccess = { previewId: string } & (
  | {
      success: true;
      url: string;
      leaseId: string;
      expiresAt: number;
      controlMode: "controller" | "view_only";
      grantEpoch: number;
      directPeerId?: string;
    }
  | ({ success: false } & PreviewRequestFailure)
);
type DevicePreviewInputResult = { leaseId: string; inputSeq: number } & (
  | { success: true }
  | ({ success: false } & PreviewRequestFailure)
);
type DevicePreviewControlClaimResult =
  | { success: true; controlMode: "controller"; grantEpoch: number }
  | ({ success: false } & PreviewRequestFailure);

const MAX_INBOUND_DIAGNOSTIC_LENGTH = 200;

function inboundMessageType(value: unknown): string {
  if (!value || typeof value !== "object" || !("type" in value)) return "(missing)";
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" ? type.slice(0, MAX_INBOUND_DIAGNOSTIC_LENGTH) : "(invalid)";
}

function issueSummary(issues: readonly { code: string; path: readonly PropertyKey[] }[]): string {
  return issues
    .slice(0, 2)
    .map((issue) => `${issue.path.map(String).join(".") || "<root>"}:${issue.code}`)
    .join(",")
    .slice(0, MAX_INBOUND_DIAGNOSTIC_LENGTH);
}

function parseInboundMessage(raw: string): InboundMessage | null {
  let candidate: unknown;
  try {
    candidate = JSON.parse(raw) as unknown;
  } catch {
    console.warn("RelayClient: invalid inbound JSON dropped", {
      length: raw.length,
    });
    return null;
  }

  const envelope = MessageEnvelopeSchema.safeParse(candidate);
  if (envelope.success) return envelope.data;

  const control = RelayControlSchema.safeParse(candidate);
  if (control.success) return control.data;

  console.warn("RelayClient: malformed inbound message dropped", {
    type: inboundMessageType(candidate),
    envelope: issueSummary(envelope.error.issues),
    control: issueSummary(control.error.issues),
  });
  return null;
}

function isClientRegisterResponse(raw: string): boolean {
  try {
    const candidate = JSON.parse(raw) as { type?: unknown } | null;
    return (
      candidate !== null &&
      typeof candidate === "object" &&
      candidate.type === "client_register_response"
    );
  } catch {
    return false;
  }
}

let requestSeq = 0;

function nextRequestId(prefix: string): string {
  requestSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${requestSeq.toString(36)}`;
}

export class RelayClient {
  private ws: RelayTransport;
  private clientId: string;
  private boundProxyId: string | null = null;
  private bindingGeneration = 0;
  private selecting?: {
    generation: number;
    proxyId: string;
    promise: ReturnType<RelayClient["selectProxy"]>;
  };
  private previewScope: PreviewScope | null = null;
  private messageHandlers = new Set<(msg: InboundMessage) => void>();
  private pendingMessages: InboundMessage[] = [];
  private devicePreviewInputSequence = 0;
  private readonly inputRoutes = new Map<string, DevicePreviewInputRoute>();
  private registered = false;
  private desktopSupported = false;
  devicePreviewCapabilities: Extract<
    RelayControlMessage,
    { type: "client_register_response" }
  >["devicePreviewCapabilities"];
  readonly fileDirect = new DirectFileRoute();
  private imageLoader?: ImagePreviewLoader;

  constructor(ws: RelayTransport, clientId: string) {
    this.ws = ws;
    this.clientId = clientId;

    // 只注册一次 ws listener，收到消息后分发给所有 handler
    // handler 未注册时先缓冲，等 onMessage 注册后 flush
    this.ws.onMessage((raw) => {
      const parsed = parseInboundMessage(raw);
      if (!parsed) {
        if (!this.registered || isClientRegisterResponse(raw)) {
          this.ws.failPermanently(RelayProtocolRejectReason.PROTOCOL_MISMATCH);
        }
        return;
      }
      if (parsed.type === "client_register_response") {
        this.clearImages();
        this.registered = true;
        this.devicePreviewCapabilities = parsed.devicePreviewCapabilities;
        this.desktopSupported =
          parsed.remoteDesktopVersions?.includes(REMOTE_DESKTOP_VERSIONS[0]) === true;
        if (parsed.status === "restored" || parsed.status === "proxy_offline") {
          if (parsed.clientId && parsed.clientId !== this.clientId) {
            if (useAppStore.getState().clientId === this.clientId) {
              useAppStore.getState().setClientId(parsed.clientId);
            }
            this.clientId = parsed.clientId;
          }
          this.boundProxyId = parsed.proxyId;
          this.previewScope = Object.freeze({
            proxyId: parsed.proxyId,
            bindingId: parsed.bindingId,
          });
        } else {
          this.boundProxyId = null;
          this.previewScope = null;
        }
        this.ws.markProtocolReady();
        if (parsed.status === "restored") this.startDirectFileRoute();
      } else if (!this.registered) {
        this.ws.failPermanently(RelayProtocolRejectReason.PROTOCOL_MISMATCH);
        return;
      }
      if (
        parsed.type === "device_preview_control_revoked_push" &&
        this.previewScope &&
        samePreviewScope(this.previewScope, parsed.scope)
      ) {
        this.inputRoutes.get(parsed.leaseId)?.revoke(parsed.grantEpoch);
      }
      if (parsed.type === "remote_file_peer_candidate") {
        if (
          this.previewScope &&
          samePreviewScope(this.previewScope, parsed.scope) &&
          parsed.clientId === this.clientId
        )
          this.fileDirect.candidate(parsed.peerId, parsed.candidate);
        return;
      }
      if (parsed.type === "proxy_offline" && parsed.proxyId === this.boundProxyId) {
        this.resetFileRoutes();
      }
      if (parsed.type === "proxy_online" && parsed.bindingId) {
        this.bindingGeneration++;
        this.resetFileRoutes();
        this.boundProxyId = parsed.proxyId;
        this.previewScope = Object.freeze({ proxyId: parsed.proxyId, bindingId: parsed.bindingId });
      }
      if (parsed.type === "proxy_online" && parsed.proxyId === this.boundProxyId) {
        this.startDirectFileRoute();
      }
      if (this.messageHandlers.size === 0) {
        if (parsed.type.startsWith("remote_desktop_")) return;
        this.pendingMessages.push(parsed);
        return;
      }
      this.dispatch(parsed);
    });
  }

  private dispatch(msg: InboundMessage): void {
    this.messageHandlers.forEach((h) => {
      try {
        h(msg);
      } catch (e) {
        console.warn("RelayClient: message handler error:", (msg as { type?: string }).type, e);
      }
    });
  }

  // clientId 标识此连接，设备会话已由 WebSocket 握手中的 Cookie 验证。
  // 注册意味着新连接，旧绑定对新 relay 实例无效
  register(): void {
    this.bindingGeneration++;
    this.resetFileRoutes();
    this.registered = false;
    this.devicePreviewCapabilities = undefined;
    this.desktopSupported = false;
    this.boundProxyId = null;
    this.previewScope = null;
    const clientDevice = describeCurrentClientDevice();
    this.ws.sendAdmission(
      JSON.stringify({
        type: "client_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        remoteDesktopVersions: REMOTE_DESKTOP_VERSIONS,
        clientId: this.clientId,
        allowDistinctClientId: true,
        ...clientDevice,
      }),
    );
  }

  // 请求可用代理列表（fire-and-forget，响应通过 onMessage 处理）
  listProxies(): void {
    this.ws.send(JSON.stringify({ type: "proxy_list_request" }));
  }

  // 请求代理列表并返回 Promise，等待 proxy_list_response 响应
  requestProxyList(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<ProxyInfoResult> {
    const requestId = nextRequestId("proxy-list");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "proxy_list_response" }> =>
        msg.type === "proxy_list_response" && msg.requestId === requestId,
      () => this.ws.send(JSON.stringify({ type: "proxy_list_request", requestId })),
      "请求开发机列表超时",
      timeoutMs,
      requestId,
    ).then((msg) => msg.proxies as ProxyInfoResult);
  }

  removeOfflineProxy(
    proxyId: string,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<ProxyRemoveResult> {
    const requestId = nextRequestId("proxy-remove");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "proxy_remove_response" }> =>
        msg.type === "proxy_remove_response" && msg.requestId === requestId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "proxy_remove",
            requestId,
            proxyId,
          }),
        ),
      "移除开发机超时",
      timeoutMs,
      requestId,
    ).then((resp) => {
      if (resp.success) this.clearBoundProxy(proxyId);
      return {
        proxyId: resp.proxyId,
        success: resp.success,
        error: resp.error,
        errorCode: resp.errorCode,
      };
    });
  }

  // 选择并绑定一个代理，返回 Promise 等待 proxy_select_response ACK
  selectProxy(
    proxyId: string,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<
    { success: true; proxyId: string; bindingId: string } | ({ success: false } & RequestError)
  > {
    // A manual visit can race a list-driven recovery on the same slot. They
    // must share the in-flight ACK and handshake for this generation.
    if (
      this.selecting?.proxyId === proxyId &&
      this.selecting.generation === this.bindingGeneration
    ) {
      return this.selecting.promise;
    }
    const generation = ++this.bindingGeneration;
    const requestId = nextRequestId("proxy-select");
    const promise = this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "proxy_select_response" }> =>
        msg.type === "proxy_select_response" && msg.requestId === requestId,
      () => this.ws.send(JSON.stringify({ type: "proxy_select", requestId, proxyId })),
      "连接开发机超时",
      timeoutMs,
      requestId,
    )
      .then((resp) => {
        if (generation !== this.bindingGeneration) throw new Error("开发机绑定已失效");
        if (resp.success) {
          this.clearImages();
          this.boundProxyId = resp.proxyId;
          this.previewScope = Object.freeze({
            proxyId: resp.proxyId,
            bindingId: resp.bindingId,
          });
          this.startDirectFileRoute();
          return {
            success: true as const,
            proxyId: resp.proxyId,
            bindingId: resp.bindingId,
          };
        }
        return {
          success: false as const,
          error: resp.error,
          errorCode: resp.errorCode,
        };
      })
      .finally(() => {
        if (this.selecting?.generation === generation) this.selecting = undefined;
      });
    this.selecting = { generation, proxyId, promise };
    return promise;
  }

  createDirectory(
    path: string,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<{ success: boolean; path: string } & RequestError> {
    const requestId = nextRequestId("dir-create");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "dir_create_response" }> =>
        msg.type === "dir_create_response" && msg.requestId === requestId,
      () => this.ws.send(JSON.stringify({ type: "dir_create_request", requestId, path })),
      "创建目录超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      success: resp.success,
      path: resp.path,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  requestFileSystemRoots(
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<{ roots: FileSystemRoot[] } & RequestError> {
    const requestId = nextRequestId("filesystem-roots");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "filesystem_roots_response" }> =>
        msg.type === "filesystem_roots_response" && msg.requestId === requestId,
      () => this.ws.send(JSON.stringify({ type: "filesystem_roots_request", requestId })),
      "读取磁盘位置超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      roots: resp.roots,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  requestDirectoryList(
    path: string,
    options: { includeHidden?: boolean; timeoutMs?: number } = {},
  ): Promise<{ path: string; entries: DirEntry[]; includeHidden: boolean } & RequestError> {
    const requestId = nextRequestId("dir-list");
    const includeHidden = options.includeHidden ?? false;
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "dir_list_response" }> =>
        msg.type === "dir_list_response" && msg.requestId === requestId,
      () =>
        this.ws.send(JSON.stringify({ type: "dir_list_request", requestId, path, includeHidden })),
      "读取目录超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
    ).then((resp) => ({
      path: resp.path,
      entries: resp.entries,
      includeHidden: resp.includeHidden,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  uploadClipboardImage(
    sessionId: string,
    file: File,
    options?: FileTransferOptions,
  ): Promise<FileUploadResult> {
    return this.uploadRemoteFile(sessionId, file, "clipboard_image", options);
  }

  async requestRemoteFileUrl(
    sessionId: string,
    path: string,
    disposition: RemoteFileDisposition,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<RemoteFileUrlResult> {
    const scope = this.previewScope;
    const image = disposition === "inline" && getMediaPreviewKind(path) === "image";
    const check = () => {
      if (scope !== this.previewScope) throw new Error("开发机连接已切换");
    };
    signal?.throwIfAborted();
    const metadata = this.fileDirect.ready
      ? await this.fileDirect.metadata(sessionId, path, signal)
      : undefined;
    signal?.throwIfAborted();
    check();
    if (metadata && !metadata.success) return metadata;
    const direct = metadata?.direct;
    let pending: Promise<RemoteFileUrlResult> | undefined;
    const urls = async (abort?: AbortSignal) => {
      check();
      pending ??= this.requestRelayFileUrl(
        sessionId,
        direct?.path ?? path,
        disposition,
        timeoutMs,
        direct?.version,
        image,
        abort,
      ).catch((error: unknown) => {
        pending = undefined;
        throw error;
      });
      const result = await pending;
      check();
      return result;
    };
    const relay = async (abort?: AbortSignal) => {
      const result = await urls(abort);
      if (!result.success || !result.url) {
        pending = undefined;
        if (result.errorCode === "OPERATION_CONFLICT") throw new FileVersionConflict();
        throw new Error(result.error ?? "无法获取文件地址");
      }
      return { url: result.url, previewUrl: result.previewUrl };
    };
    const result: RemoteFileUrlResult =
      metadata && direct
        ? {
            ...metadata,
            mtimeMs: direct.version.mtimeMs,
            relayUrl: async (abort) => {
              const ticket = await relay(abort);
              return ticket.previewUrl ?? ticket.url;
            },
          }
        : await urls(signal);
    check();
    if (scope && image && result.success) {
      if (
        !result.path ||
        result.size === undefined ||
        result.mtimeMs === undefined ||
        !result.mimeType
      )
        throw new Error("图片元数据无效");
      return {
        ...result,
        snapshot: {
          loader: (this.imageLoader ??= new ImagePreviewLoader()),
          proxyId: scope.proxyId,
          path: result.path,
          size: result.size,
          mtimeMs: result.mtimeMs,
          mimeType: result.mimeType,
          relay,
          direct: direct && { route: this.fileDirect, source: direct },
        },
      };
    }
    return result;
  }

  private requestRelayFileUrl(
    sessionId: string,
    path: string,
    disposition: RemoteFileDisposition,
    timeoutMs: number,
    version?: FileVersion,
    imageSnapshot = false,
    signal?: AbortSignal,
  ): Promise<RemoteFileUrlResult> {
    const requestId = nextRequestId("remote-file-url");
    return this.waitForMessage(
      (msg): msg is RemoteFileUrlResponse =>
        msg.type === "remote_file_url_response" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "remote_file_url_request",
            requestId,
            sessionId,
            path,
            disposition,
            version,
            imageSnapshot: imageSnapshot || undefined,
          }),
        ),
      "读取文件地址超时",
      timeoutMs,
      requestId,
      signal,
    ).then((resp) => ({
      sessionId: resp.sessionId,
      success: resp.success,
      path: resp.path,
      url: resp.url,
      mimeType: resp.mimeType,
      size: resp.size,
      mtimeMs: resp.mtimeMs,
      previewUrl: resp.previewUrl,
      expiresAt: resp.expiresAt,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  uploadFile(
    sessionId: string,
    file: File,
    options?: FileTransferOptions & { clipboard?: boolean },
  ): Promise<FileUploadResult> {
    return this.uploadRemoteFile(sessionId, file, "file", options);
  }

  private requestRemoteFileUploadUrl(
    sessionId: string,
    upload: FileUpload,
    signal?: AbortSignal,
  ): Promise<RemoteFileUploadUrlResponse> {
    const requestId = nextRequestId("remote-file-upload-url");
    return this.waitForMessage(
      (msg): msg is RemoteFileUploadUrlResponse =>
        msg.type === "remote_file_upload_url_response" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "remote_file_upload_url_request",
            requestId,
            sessionId,
            ...upload,
          }),
        ),
      "创建上传地址超时",
      DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      signal,
    );
  }

  private async uploadRemoteFile(
    sessionId: string,
    file: File,
    kind: RemoteFileUploadKind,
    options?: FileTransferOptions & { clipboard?: boolean },
  ): Promise<FileUploadResult> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const scope = this.previewScope;
    const upload: FileUpload = {
      uploadId: createClientUuid(),
      kind,
      fileName: file.name || "upload",
      mimeType: file.type || "application/octet-stream",
      size: file.size,
    };
    const send = this.ws.clipboardTransport;
    if (send && (kind === "clipboard_image" || options?.clipboard)) {
      if (!scope) throw new Error("未绑定开发机");
      const current = () => scope === this.previewScope;
      let offset = 0;
      options?.onTransport?.("relay");
      try {
        // A separate finish after the last acknowledged write prevents a cancelled
        // upload from being published by a late chunk.
        for (;;) {
          signal?.throwIfAborted();
          if (!current()) throw new Error("开发机连接已切换");
          const requestId = nextRequestId("clipboard");
          const finish = offset === file.size;
          const bytes = finish
            ? undefined
            : new Uint8Array(
                await file.slice(offset, offset + CLIPBOARD_CHUNK_BYTES).arrayBuffer(),
              );
          const packet = encodeClipboardChunk(
            {
              ...upload,
              sessionId,
              requestId,
              offset,
              action: finish ? "finish" : "append",
            },
            bytes,
          );
          const receipt = await this.waitForMessage(
            (msg): msg is ControlMessage<"clipboard_upload_result"> =>
              msg.type === "clipboard_upload_result" && msg.requestId === requestId,
            () => current() && send(scope, packet),
            "等待开发机确认剪贴板上传超时",
            30_000,
            requestId,
            signal,
          );
          if (!receipt.success) throw new Error(receipt.error ?? "剪贴板上传失败");
          if (receipt.offset !== offset + (bytes?.length ?? 0) || finish !== !!receipt.path)
            throw new Error("剪贴板上传确认无效");
          if (finish) return { sessionId, success: true, path: receipt.path };
          offset = receipt.offset;
          options?.onProgress?.(offset, file.size);
        }
      } catch (error) {
        if (current())
          send(
            scope,
            encodeClipboardChunk({
              ...upload,
              sessionId,
              requestId: nextRequestId("discard"),
              offset,
              action: "discard",
            }),
          );
        throw error;
      }
    }
    let attempted = false;
    let url: string | undefined;
    const cancel = async () => {
      if (url) return discardUpload(url);
      if (!attempted || scope !== this.previewScope) return;
      if (await this.fileDirect.discard(sessionId, upload)) return;
      // A blackholed direct channel may also lose the discard. Cancel only;
      // never send file bytes or publish after a user abort.
      if (scope !== this.previewScope) return;
      const cleanup = await this.requestRemoteFileUploadUrl(
        sessionId,
        upload,
        AbortSignal.timeout(5_000),
      );
      if (cleanup.uploadUrl) await discardUpload(cleanup.uploadUrl);
    };
    const abort = () => void cancel().catch(() => {});
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await transferFile<FileUploadResult>(this, {
        signal,
        direct: async (route) => {
          // A lost ready can leave a live writer at the Proxy. A lost saved can
          // leave a published file. Both recover through the very same identity.
          attempted = true;
          const path = await uploadFileDirect(route, sessionId, upload, file, options);
          if (path !== undefined) return { sessionId, success: true, path };
        },
        relay: async () => {
          if (this.previewScope !== scope) throw new Error("开发机连接已切换");
          const response = await this.requestRemoteFileUploadUrl(sessionId, upload, signal);
          if (!response.success || !response.uploadUrl)
            return {
              sessionId,
              success: false,
              error: response.error ?? "创建上传地址失败",
              errorCode: response.errorCode,
            };
          if (this.previewScope !== scope) throw new Error("开发机连接已切换");
          url = response.uploadUrl;
          signal?.throwIfAborted();
          options?.onTransport?.("relay");
          return { sessionId, ...(await uploadRelayFile(url, file, options, attempted)) };
        },
      });
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  requestProxyInfo(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<ProxyEnvironmentInfo> {
    const requestId = nextRequestId("proxy-info");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "proxy_info" }> =>
        msg.type === "proxy_info" && msg.requestId === requestId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "proxy_info_request",
            requestId,
          }),
        ),
      "读取开发机信息超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      homePath: resp.homePath,
      agentCli: resp.agentCli,
      ...(resp.terminalShells ? { terminalShells: resp.terminalShells } : {}),
    }));
  }

  requestWebPreviewCapability(
    scope: PreviewScope,
    refreshPath = false,
    options: PreviewRequestOptions = {},
  ): Promise<WebPreviewCapabilityResult> {
    const requestId = nextRequestId("preview-capability");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "preview_capability_response" }> =>
        msg.type === "preview_capability_response" &&
        msg.requestId === requestId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "preview_capability_request",
          requestId,
          refreshPath,
        }),
      "检查网页预览支持情况超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.success
        ? { success: true as const, capability: resp.capability }
        : {
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  private sendPreviewRequest(scope: PreviewScope, message: Record<string, unknown>): boolean {
    const current = this.previewScope;
    if (!current || current.proxyId !== scope.proxyId || current.bindingId !== scope.bindingId) {
      throw new Error("预览上下文已失效，请重新选择开发机");
    }
    return this.ws.send(JSON.stringify({ ...message, scope }));
  }

  inspectStaticWebPreview(
    scope: PreviewScope,
    path: string,
    options: PreviewRequestOptions = {},
  ): Promise<PreviewStaticInspectResult> {
    const requestId = nextRequestId("preview-static-inspect");
    return this.waitForMessage(
      (msg): msg is PreviewStaticInspectResponse =>
        msg.type === "preview_static_inspect_response" &&
        msg.requestId === requestId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, { type: "preview_static_inspect_request", requestId, path }),
      "检查本地网页超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.success
        ? {
            success: true as const,
            entryPath: resp.entryPath,
            htmlEntries: resp.htmlEntries,
          }
        : {
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  createWebPreview(
    scope: PreviewScope,
    source: WebPreviewSourceInput,
    options: {
      tunnelProvider: TunnelProvider;
      name?: string;
      operationId: string;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<PreviewCreateResult> {
    const requestId = nextRequestId("preview-create");
    const tunnelProvider = options.tunnelProvider;
    const operationId = options.operationId;
    const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return this.waitForMessage(
      (msg): msg is PreviewCreateResponse =>
        msg.type === "preview_create_response" &&
        msg.requestId === requestId &&
        msg.operationId === operationId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "preview_create_request",
          requestId,
          operationId,
          source,
          tunnelProvider,
          name: options.name,
        }),
      "创建网页预览超时",
      timeoutMs,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.accepted
        ? {
            operationId: resp.operationId,
            accepted: true,
            previewId: resp.previewId,
          }
        : {
            operationId: resp.operationId,
            accepted: false,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  requestWebPreviewList(
    scope: PreviewScope,
    options: PreviewRequestOptions = {},
  ): Promise<PreviewListResult> {
    const requestId = nextRequestId("preview-list");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "preview_list_response" }> =>
        msg.type === "preview_list_response" &&
        msg.requestId === requestId &&
        samePreviewScope(msg.scope, scope),
      () => this.sendPreviewRequest(scope, { type: "preview_list_request", requestId }),
      "读取网页预览列表超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) => ({
      epoch: resp.epoch,
      revision: resp.revision,
      previews: resp.previews,
    }));
  }

  renameWebPreview(
    scope: PreviewScope,
    previewId: string,
    name: string,
    options: PreviewRequestOptions & { operationId: string },
  ): Promise<PreviewRenameResult> {
    const requestId = nextRequestId("preview-rename");
    return this.waitForMessage(
      (msg): msg is PreviewRenameResponse =>
        msg.type === "preview_rename_response" &&
        msg.requestId === requestId &&
        msg.operationId === options.operationId &&
        msg.previewId === previewId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "preview_rename_request",
          requestId,
          operationId: options.operationId,
          previewId,
          name,
        }),
      "重命名网页预览超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.success
        ? {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: true as const,
          }
        : {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  reconnectWebPreview(
    scope: PreviewScope,
    previewId: string,
    options: PreviewRequestOptions & { operationId: string },
  ): Promise<PreviewMutationResult> {
    const requestId = nextRequestId("preview-reconnect");
    return this.waitForMessage(
      (msg): msg is PreviewReconnectResponse =>
        msg.type === "preview_reconnect_response" &&
        msg.requestId === requestId &&
        msg.operationId === options.operationId &&
        msg.previewId === previewId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "preview_reconnect_request",
          requestId,
          operationId: options.operationId,
          previewId,
        }),
      "重新连接网页预览超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.success
        ? {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: true as const,
          }
        : {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  closeWebPreview(
    scope: PreviewScope,
    previewId: string,
    options: PreviewRequestOptions & { operationId: string },
  ): Promise<PreviewMutationResult> {
    const requestId = nextRequestId("preview-close");
    return this.waitForMessage(
      (msg): msg is PreviewCloseResponse =>
        msg.type === "preview_close_response" &&
        msg.requestId === requestId &&
        msg.operationId === options.operationId &&
        msg.previewId === previewId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "preview_close_request",
          requestId,
          operationId: options.operationId,
          previewId,
        }),
      "关闭网页预览超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.success
        ? {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: true as const,
          }
        : {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  requestDevicePreviewCapability(
    scope: PreviewScope,
    refreshPath = false,
    options: PreviewRequestOptions = {},
  ): Promise<DevicePreviewCapabilityResult> {
    const requestId = nextRequestId("device-preview-capability");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "device_preview_capability_response" }> =>
        msg.type === "device_preview_capability_response" &&
        msg.requestId === requestId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "device_preview_capability_request",
          requestId,
          refreshPath,
        }),
      "检查模拟器支持情况超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.success
        ? { success: true as const, capability: resp.capability }
        : {
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  requestDevicePreviewTargets(
    scope: PreviewScope,
    refresh = false,
    options: PreviewRequestOptions = {},
  ): Promise<DevicePreviewTargetsResult> {
    const requestId = nextRequestId("device-preview-targets");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "device_preview_targets_response" }> =>
        msg.type === "device_preview_targets_response" &&
        msg.requestId === requestId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "device_preview_targets_request",
          requestId,
          refresh,
        }),
      "读取模拟器列表超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.success
        ? { success: true as const, targets: resp.targets }
        : {
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  createDevicePreview(
    scope: PreviewScope,
    targetId: string,
    options: { name?: string; operationId: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<DevicePreviewCreateResult> {
    const requestId = nextRequestId("device-preview-create");
    const operationId = options.operationId;
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "device_preview_create_response" }> =>
        msg.type === "device_preview_create_response" &&
        msg.requestId === requestId &&
        msg.operationId === operationId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "device_preview_create_request",
          requestId,
          operationId,
          targetId,
          name: options.name,
        }),
      "创建模拟器预览超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.accepted
        ? {
            operationId: resp.operationId,
            accepted: true,
            previewId: resp.previewId,
          }
        : {
            operationId: resp.operationId,
            accepted: false,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  requestDevicePreviewList(
    scope: PreviewScope,
    options: PreviewRequestOptions = {},
  ): Promise<DevicePreviewListResult> {
    const requestId = nextRequestId("device-preview-list");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "device_preview_list_response" }> =>
        msg.type === "device_preview_list_response" &&
        msg.requestId === requestId &&
        samePreviewScope(msg.scope, scope),
      () => this.sendPreviewRequest(scope, { type: "device_preview_list_request", requestId }),
      "读取模拟器预览列表超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) => ({ epoch: resp.epoch, revision: resp.revision, previews: resp.previews }));
  }

  renameDevicePreview(
    scope: PreviewScope,
    previewId: string,
    name: string,
    options: PreviewRequestOptions & { operationId: string },
  ): Promise<PreviewRenameResult> {
    const requestId = nextRequestId("device-preview-rename");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "device_preview_rename_response" }> =>
        msg.type === "device_preview_rename_response" &&
        msg.requestId === requestId &&
        msg.operationId === options.operationId &&
        msg.previewId === previewId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "device_preview_rename_request",
          requestId,
          operationId: options.operationId,
          previewId,
          name,
        }),
      "重命名模拟器预览超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.success
        ? {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: true as const,
          }
        : {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  reconnectDevicePreview(
    scope: PreviewScope,
    previewId: string,
    options: PreviewRequestOptions & { operationId: string },
  ): Promise<DevicePreviewMutationResult> {
    return this.mutateDevicePreview(
      "reconnect",
      "重新连接模拟器预览超时",
      scope,
      previewId,
      options,
    );
  }

  closeDevicePreview(
    scope: PreviewScope,
    previewId: string,
    options: PreviewRequestOptions & { operationId: string },
  ): Promise<DevicePreviewMutationResult> {
    return this.mutateDevicePreview("close", "关闭模拟器预览超时", scope, previewId, options);
  }

  shutdownDevicePreview(
    scope: PreviewScope,
    previewId: string,
    options: PreviewRequestOptions & { operationId: string },
  ): Promise<DevicePreviewMutationResult> {
    return this.mutateDevicePreview("shutdown", "关闭模拟器超时", scope, previewId, {
      ...options,
      timeoutMs: options.timeoutMs ?? SIMULATOR_SHUTDOWN_TIMEOUT_MS,
    });
  }

  private mutateDevicePreview(
    action: "reconnect" | "close" | "shutdown",
    timeoutMessage: string,
    scope: PreviewScope,
    previewId: string,
    options: PreviewRequestOptions & { operationId: string },
  ): Promise<DevicePreviewMutationResult> {
    const requestId = nextRequestId(`device-preview-${action}`);
    const responseType = `device_preview_${action}_response` as const;
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: typeof responseType }> =>
        msg.type === responseType &&
        msg.requestId === requestId &&
        msg.operationId === options.operationId &&
        msg.previewId === previewId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: `device_preview_${action}_request`,
          requestId,
          operationId: options.operationId,
          previewId,
        }),
      timeoutMessage,
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) =>
      resp.success
        ? {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: true as const,
          }
        : {
            operationId: resp.operationId,
            previewId: resp.previewId,
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  desktopCipher(scope: PreviewScope, leaseId: string) {
    if (!this.ws.desktopCipher) throw new Error("Secure desktop unavailable");
    return this.ws.desktopCipher(scope, leaseId);
  }

  requestDesktop(
    scope: PreviewScope,
    action: RemoteDesktopAction,
    signal?: AbortSignal,
  ): Promise<RemoteDesktopResult> {
    if (!this.registered || !this.previewScope || !samePreviewScope(this.previewScope, scope))
      return Promise.resolve({ kind: "error", code: "disconnected" });
    if (!this.desktopSupported) return Promise.resolve({ kind: "error", code: "unsupported" });
    if (!this.ws.secureDesktopTransport)
      return Promise.resolve({ kind: "error", code: "insecure" });
    if (!RemoteDesktopActionSchema.safeParse(action).success)
      return Promise.resolve({ kind: "error", code: "protocol" });
    const requestId = nextRequestId("desktop");
    // Never use offline replay for desktop commands, including keyboard and clipboard input.
    return this.waitForMessage(
      (msg): msg is ControlMessage<"remote_desktop_response"> =>
        msg.type === "remote_desktop_response" &&
        msg.requestId === requestId &&
        samePreviewScope(scope, msg.scope),
      () =>
        this.ws.send(
          JSON.stringify({
            type: "remote_desktop_request",
            requestId,
            scope,
            action,
            remoteDesktopVersions: REMOTE_DESKTOP_VERSIONS,
          }),
        ),
      "远程桌面响应超时",
      action.kind === "probe" ? 95_000 : action.kind === "auth" ? 25_000 : 8000,
      requestId,
      signal,
    ).then(
      (msg) => msg.result,
      () => ({ kind: "error", code: "transport" }) as const,
    );
  }

  requestDevicePreviewStream(
    scope: PreviewScope,
    previewId: string,
    profile: DevicePreviewStreamProfile,
    options: DevicePreviewDataPlaneRequestOptions,
  ): Promise<DevicePreviewStreamAccess> {
    const requestId = nextRequestId("device-preview-stream");
    const directPeerId = this.fileDirect.previewPeerId;
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "device_preview_stream_url_response" }> =>
        msg.type === "device_preview_stream_url_response" &&
        msg.requestId === requestId &&
        msg.previewId === previewId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "device_preview_stream_url_request",
          requestId,
          previewId,
          profile,
          directPeerId,
        }),
      "打开模拟器画面超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) => {
      if (resp.success) {
        options.signal.throwIfAborted();
        const inputs = new DevicePreviewInputRoute(scope, resp.leaseId);
        if (resp.controlMode === "controller") inputs.authorize(resp.grantEpoch);
        this.inputRoutes.set(resp.leaseId, inputs);
        options.signal.addEventListener(
          "abort",
          () => {
            inputs.close();
            if (this.inputRoutes.get(resp.leaseId) === inputs)
              this.inputRoutes.delete(resp.leaseId);
          },
          { once: true },
        );
      }
      return resp.success
        ? {
            directPeerId: resp.directPeerId,
            grantEpoch: resp.grantEpoch,
            previewId: resp.previewId,
            success: true as const,
            url: resp.url,
            leaseId: resp.leaseId,
            expiresAt: resp.expiresAt,
            controlMode: resp.controlMode,
          }
        : {
            previewId: resp.previewId,
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          };
    });
  }

  setDevicePreviewQuality(
    scope: PreviewScope,
    leaseId: string,
    quality: DevicePreviewQuality,
  ): boolean {
    return this.sendPreviewRequest(scope, { type: "device_preview_quality", leaseId, quality });
  }

  setDevicePreviewDirect(
    scope: PreviewScope,
    leaseId: string,
    peerId: string,
    active: boolean,
  ): boolean {
    if (!this.previewScope || !samePreviewScope(scope, this.previewScope)) return false;
    return this.sendPreviewRequest(scope, {
      type: active ? "device_preview_direct_attach" : "device_preview_direct_detach",
      leaseId,
      peerId,
    });
  }

  attachDevicePreviewInput(scope: PreviewScope, leaseId: string, channel: RTCDataChannel): void {
    const inputs = this.inputRoutes.get(leaseId);
    if (!inputs || !this.previewScope || !samePreviewScope(scope, this.previewScope))
      return channel.close();
    inputs.attach(channel);
  }

  releaseDevicePreviewInput(scope: PreviewScope, leaseId: string, grantEpoch: number) {
    if (!this.previewScope || !samePreviewScope(scope, this.previewScope)) return;
    const inputSeq = this.inputRoutes.get(leaseId)?.cancel(grantEpoch);
    if (inputSeq !== undefined)
      this.sendPreviewRequest(scope, {
        type: "device_preview_input_release",
        leaseId,
        grantEpoch,
        inputSeq,
      });
  }

  sendDevicePreviewInput(
    scope: PreviewScope,
    leaseId: string,
    input: DevicePreviewInput,
    options: DevicePreviewDataPlaneRequestOptions & { grantEpoch: number },
  ): Promise<DevicePreviewInputResult> {
    this.devicePreviewInputSequence = (this.devicePreviewInputSequence + 1) >>> 0;
    const inputSeq = this.devicePreviewInputSequence;
    const { grantEpoch } = options;
    if (!this.previewScope || !samePreviewScope(scope, this.previewScope))
      return Promise.reject(new Error("预览上下文已失效，请重新选择开发机"));
    const viaRelay = () =>
      this.waitForMessage(
        (msg): msg is Extract<RelayControlMessage, { type: "device_preview_input_ack" }> =>
          msg.type === "device_preview_input_ack" &&
          msg.leaseId === leaseId &&
          msg.inputSeq === inputSeq &&
          msg.grantEpoch === grantEpoch &&
          samePreviewScope(msg.scope, scope),
        () =>
          this.sendPreviewRequest(scope, {
            type: "device_preview_input",
            leaseId,
            inputSeq,
            grantEpoch,
            input,
          }),
        "模拟器操作超时",
        options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        undefined,
        options.signal,
      );
    const inputs = this.inputRoutes.get(leaseId);
    const ack = inputs
      ? inputs.send({ inputSeq, grantEpoch, input }, options.signal, viaRelay)
      : viaRelay();
    return ack.then((resp) =>
      resp.success
        ? {
            leaseId: resp.leaseId,
            inputSeq: resp.inputSeq,
            success: true as const,
          }
        : {
            leaseId: resp.leaseId,
            inputSeq: resp.inputSeq,
            success: false as const,
            error: resp.error,
            errorCode: resp.errorCode,
          },
    );
  }

  claimDevicePreviewControl(
    scope: PreviewScope,
    leaseId: string,
    options: DevicePreviewDataPlaneRequestOptions,
  ): Promise<DevicePreviewControlClaimResult> {
    const requestId = nextRequestId("device-preview-control");
    return this.waitForMessage(
      (
        msg,
      ): msg is Extract<RelayControlMessage, { type: "device_preview_control_claim_response" }> =>
        msg.type === "device_preview_control_claim_response" &&
        msg.requestId === requestId &&
        msg.leaseId === leaseId &&
        samePreviewScope(msg.scope, scope),
      () =>
        this.sendPreviewRequest(scope, {
          type: "device_preview_control_claim_request",
          requestId,
          leaseId,
        }),
      "获取模拟器控制权超时",
      options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
      options.signal,
    ).then((resp) => {
      if (!resp.success)
        return { success: false as const, error: resp.error, errorCode: resp.errorCode };
      this.inputRoutes.get(leaseId)?.authorize(resp.grantEpoch);
      return { success: true as const, controlMode: resp.controlMode, grantEpoch: resp.grantEpoch };
    });
  }

  updateAgentCliPath(
    provider: ProviderId,
    path: string,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<{ provider: ProviderId; agentCli?: AgentCliStatus } & RequestError> {
    const requestId = nextRequestId("agent-cli-config");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "agent_cli_config_update_response" }> =>
        msg.type === "agent_cli_config_update_response" && msg.requestId === requestId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "agent_cli_config_update",
            requestId,
            provider,
            path,
          }),
        ),
      "保存 Agent CLI 路径超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      provider: resp.provider,
      agentCli: resp.agentCli,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  requestVoiceConfig(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<VoiceConfigResult> {
    const requestId = nextRequestId("voice-config");
    return this.waitForMessage(
      (msg): msg is VoiceConfigResponse =>
        msg.type === "voice_config_response" && msg.requestId === requestId,
      () => this.ws.send(JSON.stringify({ type: "voice_config_request", requestId })),
      "读取语音设置超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      config: resp.config,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  updateVoiceConfig(
    config: VoiceConfigUpdate,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<VoiceConfigUpdateResult> {
    const requestId = nextRequestId("voice-config-update");
    return this.waitForMessage(
      (msg): msg is VoiceConfigUpdateResponse =>
        msg.type === "voice_config_update_response" && msg.requestId === requestId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "voice_config_update",
            requestId,
            config,
          }),
        ),
      "保存语音设置超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      success: resp.success,
      config: resp.config,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  testVoiceConfig(
    config: VoiceConfigUpdate = {},
    timeoutMs = 70_000,
  ): Promise<VoiceConfigTestResult> {
    const requestId = nextRequestId("voice-config-test");
    return this.waitForMessage(
      (msg): msg is VoiceConfigTestResponse =>
        msg.type === "voice_config_test_response" && msg.requestId === requestId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "voice_config_test",
            requestId,
            config,
          }),
        ),
      "测试语音配置超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      success: resp.success,
      audioBase64: resp.audioBase64,
      audioSampleRate: resp.audioSampleRate,
      audioEncoding: resp.audioEncoding,
      transcript: resp.transcript,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  requestVoiceCapabilities(
    config?: VoiceConfigUpdate,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<VoiceCapabilitiesResult> {
    const requestId = nextRequestId("voice-capabilities");
    return this.waitForMessage(
      (msg): msg is VoiceCapabilitiesResponse =>
        msg.type === "voice_capabilities_response" && msg.requestId === requestId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "voice_capabilities_request",
            requestId,
            config,
          }),
        ),
      "读取语音能力列表超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      capabilities: resp.capabilities,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  measureWebRelayLatency(timeoutMs = LATENCY_PROBE_TIMEOUT_MS): Promise<LatencyProbeResult> {
    const requestId = nextRequestId("latency-web-relay");
    const startedAt = performance.now();
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "latency_web_relay_pong" }> =>
        msg.type === "latency_web_relay_pong" && msg.requestId === requestId,
      () => this.ws.send(JSON.stringify({ type: "latency_web_relay_ping", requestId })),
      "Web 到 Relay 服务器测速超时",
      timeoutMs,
      requestId,
    ).then(() => ({
      success: true,
      rttMs: performance.now() - startedAt,
    }));
  }

  measureRelayProxyLatency(timeoutMs = LATENCY_PROBE_TIMEOUT_MS): Promise<LatencyProbeResult> {
    const requestId = nextRequestId("latency-relay-proxy");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "latency_relay_proxy_response" }> =>
        msg.type === "latency_relay_proxy_response" && msg.requestId === requestId,
      () => this.ws.send(JSON.stringify({ type: "latency_relay_proxy_request", requestId })),
      "Relay 服务器到开发机测速超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      success: resp.success,
      rttMs: resp.rttMs,
      error: resp.error,
    }));
  }

  measureWebProxyLatency(timeoutMs = LATENCY_PROBE_TIMEOUT_MS): Promise<LatencyProbeResult> {
    const requestId = nextRequestId("latency-web-proxy");
    const startedAt = performance.now();
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "latency_web_proxy_pong" }> =>
        msg.type === "latency_web_proxy_pong" && msg.requestId === requestId,
      () => this.ws.send(JSON.stringify({ type: "latency_web_proxy_ping", requestId })),
      "Web 到开发机测速超时",
      timeoutMs,
      requestId,
    ).then(() => ({
      success: true,
      rttMs: performance.now() - startedAt,
    }));
  }

  requestSessionHistory(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<HistorySession[]> {
    const requestId = nextRequestId("session-history");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "session_history_response" }> =>
        msg.type === "session_history_response" && msg.requestId === requestId,
      () => this.ws.send(JSON.stringify({ type: "session_history_request", requestId })),
      "读取历史会话超时",
      timeoutMs,
      requestId,
    ).then((resp) => {
      if (!resp.success) throw new Error(resp.error ?? "读取历史会话失败");
      return resp.sessions;
    });
  }

  trashSessionHistory(
    scope: PreviewScope,
    sessions: HistorySessionIdentity[],
  ): Promise<Array<HistorySessionIdentity & { error?: string }>> {
    const requestId = nextRequestId("session-history-trash");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "session_history_trash_response" }> =>
        msg.type === "session_history_trash_response" &&
        msg.requestId === requestId &&
        samePreviewScope(msg.scope, scope),
      () => {
        if (!this.previewScope || !samePreviewScope(this.previewScope, scope)) {
          throw new Error("请重新选择开发机");
        }
        return this.ws.send(
          JSON.stringify({ type: "session_history_trash_request", requestId, scope, sessions }),
        );
      },
      "未收到删除结果，请刷新会话列表确认",
      120_000,
      requestId,
    ).then((resp) => resp.results);
  }

  requestSessionMessages(
    sessionId: string,
    timeoutMs = HISTORY_PAGE_TIMEOUT_MS,
  ): Promise<SessionHistoryMessage[]> {
    return this.requestSessionMessagesPage(sessionId, {}, timeoutMs).then((resp) => resp.messages);
  }

  requestSessionMessagesPage(
    sessionId: string,
    options: { limit?: number; before?: string } = {},
    timeoutMs = HISTORY_PAGE_TIMEOUT_MS,
  ): Promise<SessionHistoryPage> {
    const requestId = nextRequestId("session-messages");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "session_history_messages" }> =>
        msg.type === "session_history_messages" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "session_messages_request",
            requestId,
            sessionId,
            ...(options.limit !== undefined ? { limit: options.limit } : {}),
            ...(options.before !== undefined ? { before: options.before } : {}),
          }),
        ),
      "读取会话消息超时",
      timeoutMs,
      requestId,
    ).then((resp) => {
      if (resp.error) throw new Error(resp.error);
      return {
        messages: resp.messages,
        hasMore: resp.hasMore ?? false,
        ...(resp.nextBefore !== undefined ? { nextBefore: resp.nextBefore } : {}),
        ...(resp.before !== undefined ? { before: resp.before } : {}),
      };
    });
  }

  requestAgentStatuses(
    sessionId?: string,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<AgentStatusSnapshot> {
    const requestId = nextRequestId("agent-status");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "agent_status_response" }> =>
        msg.type === "agent_status_response" && msg.requestId === requestId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "agent_status_request",
            requestId,
            ...(sessionId ? { sessionId } : {}),
          }),
        ),
      "读取 Agent 状态超时",
      timeoutMs,
      requestId,
    ).then((resp) => resp.statuses);
  }

  async updateSessionModel(
    sessionId: string,
    modelId: string,
    reasoningEffort?: string,
    timeoutMs = 30_000,
  ): Promise<SessionControlsState | undefined> {
    const requestId = nextRequestId("session-model");
    const response = await this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "session_model_update_response" }> =>
        msg.type === "session_model_update_response" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId,
      () =>
        this.sendControl({
          type: "session_model_update",
          requestId,
          sessionId,
          modelId,
          reasoningEffort,
        }),
      "切换模型超时",
      timeoutMs,
      requestId,
    );
    if (!response.success) throw new Error(response.error || "切换模型失败");
    return response.controls;
  }

  async compactSession(sessionId: string, timeoutMs = 30_000): Promise<void> {
    const requestId = nextRequestId("session-compact");
    const response = await this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "session_compact_response" }> =>
        msg.type === "session_compact_response" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId,
      () => this.sendControl({ type: "session_compact_request", requestId, sessionId }),
      "请求压缩上下文超时",
      timeoutMs,
      requestId,
    );
    if (!response.success) throw new Error(response.error || "压缩上下文失败");
  }

  get e2eeActive(): boolean {
    return this.ws.e2eeActive;
  }

  // Unpaired development connections support chat but discard Git requests.
  // Reject before waitForMessage installs a listener and its timeout.
  private sourceControlScope() {
    if (!this.e2eeActive) throw new Error("源代码管理需要端到端加密连接");
    return this.previewScope;
  }

  async requestSourceControlStatus(
    sessionId: string,
    options: { includeStats?: boolean; commitLimit?: number; worktreePath?: string } = {},
  ) {
    const scope = this.sourceControlScope();
    const requestId = nextRequestId("git-status");
    const response = await this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "source_control_status_response" }> =>
        msg.type === "source_control_status_response" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId,
      () =>
        this.sendControl({
          type: "source_control_status_request",
          requestId,
          sessionId,
          includeStats: options.includeStats,
          commitLimit: options.commitLimit,
          ...(options.worktreePath ? { worktreePath: options.worktreePath } : {}),
        }),
      "读取仓库状态超时",
      DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
    );
    this.checkSourceControlResponse(scope, response);
    return response;
  }

  async requestSourceControlCommitFiles(sessionId: string, oid: string, worktreePath?: string) {
    const scope = this.sourceControlScope();
    const requestId = nextRequestId("git-commit");
    const response = await this.waitForMessage(
      (
        msg,
      ): msg is Extract<RelayControlMessage, { type: "source_control_commit_files_response" }> =>
        msg.type === "source_control_commit_files_response" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId &&
        msg.oid === oid &&
        (!msg.commit || msg.commit.oid.startsWith(oid)),
      () =>
        this.sendControl({
          type: "source_control_commit_files_request",
          requestId,
          sessionId,
          oid,
          ...(worktreePath ? { worktreePath } : {}),
        }),
      "读取提交文件超时",
      DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
    );
    this.checkSourceControlResponse(scope, response);
    return response;
  }

  async requestSourceControlDiff(
    sessionId: string,
    {
      target,
      path,
      oldPath,
      status,
      worktreePath,
    }: {
      target: SourceControlDiffTarget;
      path: string;
      oldPath?: string;
      status?: SourceControlFileStatus;
      worktreePath?: string;
    },
  ) {
    const scope = this.sourceControlScope();
    const requestId = nextRequestId("git-diff");
    const response = await this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "source_control_diff_response" }> =>
        msg.type === "source_control_diff_response" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId &&
        msg.path === path &&
        (msg.oldPath === undefined || msg.oldPath === oldPath) &&
        (msg.status === undefined || status === undefined || msg.status === status) &&
        msg.target.kind === target.kind &&
        (msg.target.kind !== "commit" ||
          (target.kind === "commit" && msg.target.oid === target.oid)),
      () =>
        this.sendControl({
          type: "source_control_diff_request",
          requestId,
          sessionId,
          target,
          path,
          oldPath,
          status,
          ...(worktreePath ? { worktreePath } : {}),
        }),
      "读取文件差异超时",
      DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
    );
    this.checkSourceControlResponse(scope, response);
    if (!response.diff) throw new Error("未收到文件差异");
    return response.diff;
  }

  private checkSourceControlResponse(scope: PreviewScope | null, response: RequestError) {
    // The wire response is session scoped. A new registration replaces the
    // frozen scope even when it restores the same proxy on the same client.
    if (scope !== this.sourceControlScope()) throw new Error("开发机绑定已更换");
    if (response.error || response.errorCode) throw new Error(response.error || response.errorCode);
  }

  requestSessionResources(
    sessionId: string,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<SessionResourcesSnapshot> {
    const requestId = nextRequestId("session-resources");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "session_resources_response" }> =>
        msg.type === "session_resources_response" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "session_resources_request",
            requestId,
            sessionId,
          }),
        ),
      "读取会话资源超时",
      timeoutMs,
      requestId,
    ).then((resp) => ({
      sessionId: resp.sessionId,
      commands: resp.commands,
      controls: resp.controls,
      groups: resp.groups,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  createSession(
    request: SessionCreateInput<SessionCreateRequest>,
    timeoutMs = SESSION_CREATE_CLIENT_TIMEOUT_MS,
  ): Promise<SessionCreateResponse> {
    const requestId = nextRequestId("session-create");
    const initialPtyGeometry =
      request.mode === "pty"
        ? measureInitialPtyGeometry(useAppStore.getState().ptyFontSize)
        : undefined;
    return this.waitForMessage(
      (msg): msg is SessionCreateResponse =>
        msg.type === "session_create_response" && msg.requestId === requestId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "session_create",
            requestId,
            ...initialPtyGeometry,
            ...request,
          }),
        ),
      "创建超时，请检查开发机连接后重试",
      timeoutMs,
    );
  }

  updateSessionLayout(scope: PreviewScope, change: ActiveSessionLayoutChange) {
    const requestId = nextRequestId("session-layout");
    return this.waitForMessage(
      (msg): msg is Extract<RelayControlMessage, { type: "session_layout_update_response" }> =>
        msg.type === "session_layout_update_response" &&
        msg.requestId === requestId &&
        samePreviewScope(msg.scope, scope),
      () => {
        if (!this.previewScope || !samePreviewScope(this.previewScope, scope))
          throw new Error("开发机连接已切换");
        return this.ws.send(
          JSON.stringify({ type: "session_layout_update", requestId, scope, change }),
        );
      },
      "保存会话布局超时",
      DEFAULT_REQUEST_TIMEOUT_MS,
      requestId,
    );
  }

  renameSession(
    sessionId: string,
    name: string,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<SessionRenameResult> {
    const requestId = nextRequestId("session-rename");
    return this.waitForMessage(
      (msg): msg is SessionRenameResponse =>
        msg.type === "session_rename_response" &&
        msg.requestId === requestId &&
        msg.sessionId === sessionId,
      () =>
        this.ws.send(
          JSON.stringify({
            type: "session_rename",
            requestId,
            sessionId,
            name,
          }),
        ),
      "重命名超时，请检查开发机连接后重试",
      timeoutMs,
    ).then((resp) => ({
      sessionId: resp.sessionId,
      success: resp.success,
      name: resp.name,
      error: resp.error,
      errorCode: resp.errorCode,
    }));
  }

  // 发送 MessageEnvelope
  sendEnvelope(envelope: MessageEnvelope): boolean {
    return this.ws.send(JSON.stringify(envelope));
  }

  // 发送控制消息
  sendControl(msg: RelayControlMessage | IndexedQuestionApproval): boolean {
    if (msg.type === "tool_approve") {
      const answer = msg.payload.cursorAnswer;
      if (answer?.type === "ask_question" && answer.answers && !Array.isArray(answer.answers)) {
        const answers = Object.entries(answer.answers).map(([questionId, choice]) => ({
          questionId,
          ...choice,
        }));
        const normalized: RelayControlMessage = {
          ...msg,
          payload: { ...msg.payload, cursorAnswer: { ...answer, answers } },
        };
        return this.ws.send(JSON.stringify(normalized));
      }
    }
    return this.ws.send(JSON.stringify(msg));
  }

  private waitForMessage<T extends InboundMessage>(
    predicate: (msg: InboundMessage) => msg is T,
    send: () => boolean | void,
    timeoutMessage: string,
    timeoutMs: number,
    // 传入则同时监听 relay_error 上的同 requestId, 命中即按 relay 给的原因 reject。
    // 这条让 schema 不认 / proxy_offline 这类失败立刻报错而不是等 timeout 兜底。
    requestId?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let unsubscribeMessage: (() => void) | null = null;
      let unsubscribeStatus: (() => void) | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (): void => {
        unsubscribeMessage?.();
        unsubscribeStatus?.();
        signal?.removeEventListener("abort", abortRequest);
        if (timer) clearTimeout(timer);
      };

      const settle = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        callback();
      };

      const abortRequest = (): void => {
        const error = new Error("请求已取消");
        error.name = "AbortError";
        settle(() => reject(error));
      };

      if (signal?.aborted) {
        abortRequest();
        return;
      }
      signal?.addEventListener("abort", abortRequest, { once: true });

      unsubscribeMessage = this.onMessage((msg) => {
        if (predicate(msg)) {
          settle(() => resolve(msg));
          return;
        }
        if (
          requestId &&
          msg.type === "relay_error" &&
          (msg as { requestId?: string }).requestId === requestId
        ) {
          const message = (msg as { message?: string }).message ?? "relay error";
          settle(() => reject(new Error(`Relay 服务器拒绝请求: ${message}`)));
        }
      });
      unsubscribeStatus = this.ws.onStatusChange((connected, status) => {
        if (connected || status?.transportOpen === true) return;
        settle(() => reject(new Error("连接已断开")));
      });
      timer = setTimeout(() => {
        settle(() => reject(new Error(timeoutMessage)));
      }, timeoutMs);

      try {
        const sent = send();
        if (sent === false) {
          settle(() => reject(new Error("连接已断开")));
        }
      } catch (err) {
        settle(() => reject(err instanceof Error ? err : new Error(String(err))));
      }
    });
  }

  clearImages(scope?: PreviewScope): void {
    if (scope && (!this.previewScope || !samePreviewScope(scope, this.previewScope))) return;
    this.imageLoader?.dispose();
    this.imageLoader = undefined;
  }

  resetFileRoutes(): void {
    this.clearImages();
    for (const route of this.inputRoutes.values()) route.close();
    this.inputRoutes.clear();
    this.fileDirect.reset();
  }

  private startDirectFileRoute(): void {
    const scope = this.previewScope;
    if (!scope) return;
    this.fileDirect.start({
      bindingId: scope.bindingId,
      requestOffer: async (peerId, signal) => {
        const response = await this.waitForMessage(
          (msg): msg is Extract<RelayControlMessage, { type: "remote_file_peer_offer" }> =>
            msg.type === "remote_file_peer_offer" &&
            msg.peerId === peerId &&
            msg.clientId === this.clientId &&
            samePreviewScope(scope, msg.scope),
          () => this.sendControl({ type: "remote_file_peer_start", scope, peerId }),
          "文件直连探测超时",
          DEFAULT_REQUEST_TIMEOUT_MS,
          undefined,
          signal,
        );
        return response.offer;
      },
      sendAnswer: (peerId, answer) =>
        this.previewScope === scope &&
        this.sendControl({ type: "remote_file_peer_answer", scope, peerId, answer }),
      sendCandidate: (peerId, candidate) => {
        if (this.previewScope === scope)
          this.sendControl({ type: "remote_file_peer_candidate", scope, peerId, candidate });
      },
    });
  }

  get id(): string {
    return this.clientId;
  }

  getBoundProxyId(): string | null {
    return this.boundProxyId;
  }

  getPreviewScope(): PreviewScope | null {
    return this.previewScope;
  }

  clearBoundProxy(proxyId?: string): void {
    if (!proxyId || this.boundProxyId === proxyId) {
      this.bindingGeneration++;
      this.resetFileRoutes();
      this.boundProxyId = null;
      this.previewScope = null;
    }
  }

  // 注册收到消息的回调，返回取消注册函数
  onMessage(handler: (msg: InboundMessage) => void): () => void {
    this.messageHandlers.add(handler);
    if (this.pendingMessages.length > 0) {
      const buffered = this.pendingMessages;
      this.pendingMessages = [];
      for (const msg of buffered) {
        this.dispatch(msg);
      }
    }
    return () => {
      this.messageHandlers.delete(handler);
    };
  }
}
