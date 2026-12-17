import {
  ControlErrorCode,
  DEVICE_PREVIEW_FRAME_MAX_BYTES,
  type ControlErrorCode as ControlErrorCodeType,
  type DevicePreviewCapability,
  type DevicePreviewInput,
  type ControlMessage,
  type DevicePreviewQuality,
  type DevicePreviewStreamFormat,
  type DevicePreviewSummary,
  type DevicePreviewTarget,
  type PreviewScope,
} from "@dev-anywhere/shared";
import {
  viewerProfile,
  mergeProfiles,
  sameProfile,
  type CaptureProfile,
} from "./capture-profile.js";
import { nanoid } from "nanoid";
import { serviceLogger } from "../../common/logger.js";
import {
  normalizeOptionalPreviewName,
  normalizeRequiredPreviewName,
} from "../preview/preview-name.js";
import type {
  DevicePreviewBackend,
  DirectPreviewTransport,
  DevicePreviewH264Packet,
  DevicePreviewJpegFrame,
  DevicePreviewManagerEvent,
  DevicePreviewSnapshot,
  DevicePreviewStreamStarted,
  DevicePreviewStreamStart,
  DevicePreviewStreamTransport,
} from "./types.js";

const MAX_DEVICE_PREVIEWS = 16;
const MAX_DEVICE_VIEWERS = 8;
const INPUT_RESULT_CACHE_SIZE = 64;
const MAX_OUTSTANDING_INPUTS_PER_LEASE = 32;
const MAX_INPUTS_PER_SECOND = 120;
const DEFAULT_MAX_FPS = 15;
const MIN_MAX_FPS = 1;
const MAX_MAX_FPS = 60;
const DIRECT_ATTACH_GRACE_MS = 1_200;
const EARLY_DIRECT_CHANNEL_MS = 2_500;
const DIRECT_CONGESTION_MS = 3_000;
const DIRECT_SLOW_CREDIT_MS = 200;
const DIRECT_CONGESTION_GAP_MS = 1_250;
const DEFAULT_JPEG_BYTES_PER_SECOND = 200_000;
const MAX_JPEG_BYTES_PER_SECOND = 340_000;
const MAX_JPEG_PACING_INTERVAL_MS = 1_000;
const DIRECT_RECOVERY_MS = 8_000;
const PROFILE_RETRY_MS = 1_000;
const QUALITY_DEBOUNCE_MS = 140;
const MAX_H264_QUEUE_PACKETS = 4;
const MAX_H264_QUEUE_BYTES = 512 * 1024;
const MAX_H264_QUEUE_AGE_MS = 150;
const H264_KEYFRAME_REQUEST_COOLDOWN_MS = 500;
const H264_KEYFRAME_RESPONSE_TIMEOUT_MS = 2_500;
const MAX_H264_KEYFRAME_REQUEST_ATTEMPTS = 2;
const MAX_PUBLIC_ERROR_LENGTH = 1_024;

interface PreviewRecord {
  grantEpoch?: number;
  summary: DevicePreviewSummary;
}

interface Viewer {
  streamId: string;
  leaseId: string;
  previewId: string;
  targetId: string;
  format: DevicePreviewStreamFormat;
  maxFps: number;
  directMaxFps: number;
  paused: boolean;
  relayPaused: boolean;
  owner?: { clientId: string; scope: PreviewScope; peerId?: string };
  waitForDirect?: NodeJS.Timeout;
  confirmedDirect?: DirectPreviewTransport;
  direct?: DirectPreviewTransport;
  pendingDirect?: DirectPreviewTransport;
  stopped: boolean;
  sending?: symbol;
  frameSequence: number;
  nextJpegFrameAt: number;
  waitingForCreditAt?: number;
  congestion?: { first: number; last: number; limited: boolean };
  pendingFrame?: DevicePreviewJpegFrame;
  h264Queue: { packet: DevicePreviewH264Packet; queuedAt: number }[];
  keyframeSequence?: number;
  needsKeyframe: boolean;
  sendTimer?: NodeJS.Timeout;
  quality: DevicePreviewQuality;
  inputAbort: AbortController;
  inputChannel?: { close(): void };
}

interface EarlyChannel {
  leaseId: string;
  peerId: string;
  clientId: string;
  scope: PreviewScope;
  transport: DirectPreviewTransport;
  timer: NodeJS.Timeout;
}

interface CaptureGroup {
  targetId: string;
  androidBootId?: string;
  viewers: Set<string>;
  abort: AbortController;
  platform: "ios" | "android";
  profile: CaptureProfile;
  tuning?: { next: CaptureProfile; timer: NodeJS.Timeout };
  retryAfter?: number;
  outputs: Map<DevicePreviewStreamFormat, { encoder: AbortController; task: Promise<void> }>;
  switching?: AbortController;
  latestFrame?: DevicePreviewJpegFrame;
  h264Configuration?: DevicePreviewH264Packet;
  keyframeRequestInFlight: boolean;
  keyframeRequestGeneration: number;
  lastKeyframeRequestAt: number;
  keyframeRequestAttempts: number;
  keyframeRequestTimer?: NodeJS.Timeout;
  keyframeResponseTimer?: NodeJS.Timeout;
}

interface PendingStreamStart {
  directPeerId?: string;
  scope?: PreviewScope;
  quality: DevicePreviewQuality;
  streamId: string;
  leaseId: string;
  previewId: string;
  cancelled: boolean;
  promise?: Promise<DevicePreviewStreamStarted>;
}

interface LeaseInputState {
  grantEpoch: number;
  recent: number[];
  lastTouchChannel?: Viewer["inputChannel"];
  highestSequence: number;
  results: Map<number, Promise<void>>;
  pendingSequences: Set<number>;
  queuedMove?: { update: (input: DevicePreviewInput) => void; execution: Promise<void> };
}

interface ActiveTouchState {
  leaseId: string;
}

interface TargetDiscovery {
  generation: number;
  promise: Promise<DevicePreviewTarget[]>;
}

interface DevicePreviewManagerOptions {
  backend: DevicePreviewBackend;
  streamTransport: DevicePreviewStreamTransport;
  onEvent?: (event: DevicePreviewManagerEvent) => void;
  now?: () => number;
}

export class DevicePreviewOperationError extends Error {
  constructor(
    message: string,
    readonly errorCode: ControlErrorCodeType = ControlErrorCode.UNKNOWN,
  ) {
    super(message);
    this.name = "DevicePreviewOperationError";
  }
}

function publicError(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  return (value.trim() || "设备预览发生错误").slice(0, MAX_PUBLIC_ERROR_LENGTH);
}

function cloneTarget(target: DevicePreviewTarget): DevicePreviewTarget {
  return { ...target };
}

function cloneSummary(summary: DevicePreviewSummary): DevicePreviewSummary {
  return { ...summary };
}

function boundedMaxFps(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_FPS;
  if (!Number.isFinite(value)) return DEFAULT_MAX_FPS;
  return Math.max(MIN_MAX_FPS, Math.min(MAX_MAX_FPS, Math.floor(value)));
}

function validateInputSequence(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new DevicePreviewOperationError("无效的设备输入序号");
  }
}

export class DevicePreviewManager {
  readonly epoch = nanoid();
  private revision = 0;
  private readonly backend: DevicePreviewBackend;
  private readonly streamTransport: DevicePreviewStreamTransport;
  private readonly onEvent?: (event: DevicePreviewManagerEvent) => void;
  private readonly now: () => number;
  private readonly previews = new Map<string, PreviewRecord>();
  private readonly targets = new Map<string, DevicePreviewTarget>();
  private readonly pendingStarts = new Map<string, PendingStreamStart>();
  private readonly viewers = new Map<string, Viewer>();
  private readonly leaseViewers = new Map<string, Viewer>();
  private readonly earlyChannels = new Set<EarlyChannel>();
  private readonly captures = new Map<string, CaptureGroup>();
  private readonly captureTasks = new Set<Promise<void>>();
  private readonly targetAvailabilityProbes = new Map<string, Promise<void>>();
  private readonly leaseInputs = new Map<string, LeaseInputState>();
  private readonly targetInputQueues = new Map<string, Promise<void>>();
  private readonly activeTouches = new Map<string, ActiveTouchState>();
  private readonly pendingTargetReleases = new Set<string>();
  private readonly targetShutdowns = new Map<string, Promise<void>>();
  private discoveryGeneration = 0;
  private latestDiscovery?: TargetDiscovery;
  private shuttingDown = false;
  private shutdownTask?: Promise<void>;

  constructor(options: DevicePreviewManagerOptions) {
    this.backend = options.backend;
    this.streamTransport = options.streamTransport;
    this.onEvent = options.onEvent;
    this.now = options.now ?? Date.now;
  }

  inspectCapabilities(refreshPath = false): Promise<DevicePreviewCapability> {
    this.assertRunning();
    return this.backend.inspectCapabilities(refreshPath);
  }

  discoverTargets(refresh = false): Promise<DevicePreviewTarget[]> {
    this.assertRunning();
    const generation = ++this.discoveryGeneration;
    const promise = this.runTargetDiscovery(generation, refresh);
    this.latestDiscovery = { generation, promise };
    return promise;
  }

  private async runTargetDiscovery(
    generation: number,
    refresh: boolean,
  ): Promise<DevicePreviewTarget[]> {
    let targets: DevicePreviewTarget[];
    try {
      targets = await this.backend.discoverTargets(refresh);
    } catch (error) {
      this.assertRunning();
      if (generation !== this.discoveryGeneration) return this.awaitLatestDiscovery(generation);
      throw error;
    }
    this.assertRunning();
    if (generation !== this.discoveryGeneration) return this.awaitLatestDiscovery(generation);
    this.targets.clear();
    for (const target of targets) this.targets.set(target.targetId, cloneTarget(target));

    for (const record of this.previews.values()) {
      const target = this.targets.get(record.summary.targetId);
      if (target && !this.androidBootChanged(record.summary)) {
        this.updateTargetMetadata(record, target);
        if (record.summary.state === "disconnected") this.updateState(record, "ready");
      } else if (record.summary.state !== "disconnected") {
        this.stopPreviewViewers(record.summary.previewId, "设备已离线", true);
        this.releaseTargetIfIdle(record.summary.targetId);
        this.updateState(record, "disconnected");
      }
    }
    return targets.map(cloneTarget);
  }

  private awaitLatestDiscovery(completedGeneration: number): Promise<DevicePreviewTarget[]> {
    const latest = this.latestDiscovery;
    if (!latest || latest.generation <= completedGeneration) {
      throw new Error("设备发现代次异常");
    }
    return latest.promise;
  }

  list(): DevicePreviewSnapshot {
    return {
      epoch: this.epoch,
      revision: this.revision,
      previews: [...this.previews.values()]
        .map((record) => cloneSummary(record.summary))
        .sort((a, b) => b.createdAt - a.createdAt),
    };
  }

  create(targetId: string, name?: string): Promise<DevicePreviewSummary> {
    this.assertRunning();
    const customName = this.normalizeOptionalName(name);
    return this.createOnce(targetId, customName).then(cloneSummary);
  }

  /** Restore resource identities only. The first viewer rediscovers the live target and starts capture. */
  restorePreviews(summaries: readonly DevicePreviewSummary[]): void {
    this.assertRunning();
    for (const summary of summaries) {
      this.previews.set(summary.previewId, {
        summary: {
          ...summary,
          supportsShutdown: summary.platform === "ios" || !!summary.androidBootId,
        },
      });
    }
  }

  private async createOnce(
    targetId: string,
    customName: string | undefined,
  ): Promise<DevicePreviewSummary> {
    let target = this.targets.get(targetId);
    if (!target) {
      await this.discoverTargets(true);
      target = this.targets.get(targetId);
    }
    this.assertTargetNotShuttingDown(targetId);
    if (!target) throw new DevicePreviewOperationError("没有找到正在运行的模拟器");

    const existingTarget = [...this.previews.values()].find(
      (record) => record.summary.targetId === targetId,
    );
    if (existingTarget) {
      if (!this.androidBootChanged(existingTarget.summary))
        return cloneSummary(existingTarget.summary);
      this.close(existingTarget.summary.previewId);
    }
    if (this.previews.size >= MAX_DEVICE_PREVIEWS) {
      throw new DevicePreviewOperationError(
        `最多可保留 ${MAX_DEVICE_PREVIEWS} 个设备预览`,
        ControlErrorCode.RATE_LIMITED,
      );
    }

    const timestamp = this.now();
    const androidBootId = this.backend.getAndroidBootId?.(targetId);
    const summary: DevicePreviewSummary = {
      previewId: nanoid(),
      name: customName ?? target.name,
      platform: target.platform,
      targetId: target.targetId,
      model: target.model,
      osVersion: target.osVersion,
      state: "ready",
      interactive: target.interactive,
      supportsShutdown: target.platform === "ios" || !!androidBootId,
      ...(androidBootId ? { androidBootId } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const record: PreviewRecord = { summary };
    this.previews.set(summary.previewId, record);
    this.emitState(record);
    return cloneSummary(summary);
  }

  rename(previewId: string, name: string): DevicePreviewSummary {
    this.assertRunning();
    const record = this.previews.get(previewId);
    if (!record) throw new DevicePreviewOperationError("设备预览不存在");
    const normalized = this.normalizeRequiredName(name);
    if (record.summary.name === normalized) return cloneSummary(record.summary);
    record.summary = { ...record.summary, name: normalized, updatedAt: this.now() };
    this.emitState(record);
    return cloneSummary(record.summary);
  }

  async startStream(input: DevicePreviewStreamStart): Promise<DevicePreviewStreamStarted> {
    this.assertRunning();
    const existing = this.viewers.get(input.streamId);
    if (existing) {
      if (existing.leaseId !== input.leaseId || existing.previewId !== input.previewId) {
        throw new DevicePreviewOperationError(
          "设备画面流标识已被占用",
          ControlErrorCode.CONTROL_LEASE_INVALID,
        );
      }
      return this.describeStartedStream(existing);
    }

    const pending = this.pendingStarts.get(input.streamId);
    if (pending) {
      if (pending.leaseId !== input.leaseId || pending.previewId !== input.previewId) {
        throw new DevicePreviewOperationError(
          "设备画面流标识已被占用",
          ControlErrorCode.CONTROL_LEASE_INVALID,
        );
      }
      return pending.promise!;
    }

    if (
      this.leaseViewers.has(input.leaseId) ||
      [...this.pendingStarts.values()].some((start) => start.leaseId === input.leaseId)
    ) {
      throw new DevicePreviewOperationError(
        "设备控制租约已被占用",
        ControlErrorCode.CONTROL_LEASE_INVALID,
      );
    }
    if (this.viewers.size + this.pendingStarts.size >= MAX_DEVICE_VIEWERS) {
      throw new DevicePreviewOperationError(
        `每台开发机最多可同时打开 ${MAX_DEVICE_VIEWERS} 个设备画面`,
        ControlErrorCode.STREAM_CAPACITY_EXCEEDED,
      );
    }

    const start: PendingStreamStart = {
      directPeerId: input.directPeerId,
      scope: input.scope,
      quality: input.quality ?? "auto",
      streamId: input.streamId,
      leaseId: input.leaseId,
      previewId: input.previewId,
      cancelled: false,
    };
    this.pendingStarts.set(start.streamId, start);
    const operation = this.startStreamOnce(input, start).finally(() => {
      if (this.pendingStarts.get(start.streamId) === start) {
        if (!this.leaseViewers.has(start.leaseId)) this.dropEarlyForLease(start.leaseId);
        this.pendingStarts.delete(start.streamId);
      }
    });
    start.promise = operation;
    return operation;
  }

  private async startStreamOnce(
    input: DevicePreviewStreamStart,
    start: PendingStreamStart,
  ): Promise<DevicePreviewStreamStarted> {
    const record = this.previews.get(input.previewId);
    if (!record) throw new DevicePreviewOperationError("设备预览不存在");
    let target = this.targets.get(record.summary.targetId);
    if (!target) {
      await this.discoverTargets(true);
      this.assertPendingStart(start);
      target = this.targets.get(record.summary.targetId);
    }
    this.assertPendingStart(start);
    if (this.previews.get(input.previewId) !== record) {
      throw new DevicePreviewOperationError("设备预览已关闭");
    }
    this.assertTargetNotShuttingDown(record.summary.targetId);
    if (this.androidBootChanged(record.summary))
      throw new DevicePreviewOperationError("Android 模拟器的启动实例已变更，请重新创建设备预览");
    if (!target) {
      this.updateState(record, "disconnected");
      throw new DevicePreviewOperationError("模拟器没有运行");
    }
    const format =
      this.backend.streamFormat?.(target, input.format) ??
      (target.platform === "android" ? "h264_annex_b" : input.format);
    if (format !== input.format)
      throw new DevicePreviewOperationError(
        format === "h264_annex_b" ? "当前模拟器画面仅支持 H.264" : "当前模拟器画面仅支持 JPEG",
      );

    const relayFps = boundedMaxFps(input.format === "jpeg" ? input.maxFps : undefined);
    const viewer: Viewer = {
      streamId: input.streamId,
      leaseId: input.leaseId,
      previewId: input.previewId,
      targetId: target.targetId,
      format,
      maxFps: relayFps,
      directMaxFps:
        input.format === "jpeg" && input.directMaxFps !== undefined
          ? boundedMaxFps(input.directMaxFps)
          : relayFps,
      paused: false,
      relayPaused: false,
      owner:
        input.clientId && input.scope
          ? { clientId: input.clientId, scope: input.scope, peerId: start.directPeerId }
          : undefined,
      stopped: false,
      frameSequence: 0,
      nextJpegFrameAt: 0,
      h264Queue: [],
      needsKeyframe: format === "h264_annex_b",
      quality: start.quality,
      inputAbort: new AbortController(),
    };
    this.viewers.set(viewer.streamId, viewer);
    this.leaseViewers.set(viewer.leaseId, viewer);
    // A grant can overtake discovery for an older stream. A late start
    // may still display frames but must never reclaim the device.
    if (
      input.controlMode === "controller" &&
      this.reserveGrant(viewer.previewId, input.grantEpoch)
    ) {
      this.enableInput(viewer, input.grantEpoch);
    }
    if (viewer.owner?.peerId) {
      // Start capture immediately, but hold the first decodable record(s)
      // while the authenticated DataChannel races the HTTP request.
      viewer.waitForDirect = setTimeout(
        () => this.startStandby(viewer),
        DIRECT_ATTACH_GRACE_MS,
      ).unref();
    }
    this.consumeEarlyChannels(viewer);
    this.addViewerToCapture(viewer, target.platform);
    this.updateCaptureProfile(viewer.targetId);
    if (record.summary.state !== "ready") this.updateState(record, "ready");

    return this.describeStartedStream(viewer);
  }

  private describeStartedStream(viewer: Viewer): DevicePreviewStreamStarted {
    const target = this.targets.get(viewer.targetId);
    const result: DevicePreviewStreamStarted = {
      streamId: viewer.streamId,
      leaseId: viewer.leaseId,
      previewId: viewer.previewId,
      format: viewer.format,
    };
    if (this.backend.isPreparingTargetTool?.(viewer.targetId)) result.preparingTool = true;
    return target?.width !== undefined && target.height !== undefined
      ? { ...result, width: target.width, height: target.height }
      : result;
  }

  stopStream(streamId: string): void {
    this.cancelPendingStart(streamId);
    const viewer = this.viewers.get(streamId);
    if (!viewer) return;
    this.removeViewer(viewer);
  }

  hasLease(leaseId: string): boolean {
    const viewer = this.leaseViewers.get(leaseId);
    return !!viewer && !viewer.stopped;
  }

  /** connectionId has already been checked by PreviewRuntime. Its disconnect
   * disposes this bounded pool before a subsequent Serve can issue requests. */
  attachDirectTransport(
    leaseId: string,
    clientId: string,
    scope: PreviewScope,
    transport: DirectPreviewTransport,
    peerId: string,
  ): (() => void) | undefined {
    const viewer = this.leaseViewers.get(leaseId);
    if (viewer && !this.ownedBy(viewer, clientId, scope)) return;
    if (viewer && viewer.owner?.peerId === peerId) {
      if (!this.installDirect(viewer, transport)) return;
      return () => this.detachDirectTransport(viewer, transport);
    }
    if (
      this.shuttingDown ||
      this.earlyChannels.size >= MAX_DEVICE_VIEWERS ||
      [...this.earlyChannels].some((item) => item.leaseId === leaseId && item.peerId === peerId)
    )
      return;
    const item: EarlyChannel = {
      leaseId,
      clientId,
      scope,
      peerId,
      transport,
      timer: setTimeout(() => this.dropEarly(item), EARLY_DIRECT_CHANNEL_MS).unref(),
    };
    this.earlyChannels.add(item);
    return () => {
      clearTimeout(item.timer);
      if (this.earlyChannels.delete(item)) return;
      const current = this.leaseViewers.get(leaseId);
      if (current) this.detachDirectTransport(current, transport);
    };
  }

  private ownedBy(viewer: Viewer, clientId: string, scope: PreviewScope): boolean {
    return (
      !viewer.stopped &&
      viewer.owner?.clientId === clientId &&
      viewer.owner.scope.proxyId === scope.proxyId &&
      viewer.owner.scope.bindingId === scope.bindingId
    );
  }

  private dropEarly(item: EarlyChannel) {
    if (!this.earlyChannels.delete(item)) return;
    clearTimeout(item.timer);
    item.transport.close();
  }

  private dropEarlyForLease(leaseId: string, peerId?: string) {
    for (const item of this.earlyChannels)
      if (item.leaseId === leaseId && (!peerId || item.peerId === peerId)) this.dropEarly(item);
  }

  private consumeEarlyChannels(viewer: Viewer) {
    for (const item of this.earlyChannels) {
      if (item.leaseId !== viewer.leaseId) continue;
      if (
        !this.ownedBy(viewer, item.clientId, item.scope) ||
        (viewer.owner?.peerId && viewer.owner.peerId !== item.peerId)
      ) {
        this.dropEarly(item);
      } else if (viewer.owner?.peerId === item.peerId) {
        this.earlyChannels.delete(item);
        clearTimeout(item.timer);
        if (!this.installDirect(viewer, item.transport)) item.transport.close();
      }
    }
  }

  setDirectRoute(
    message: ControlMessage<"device_preview_direct_attach" | "device_preview_direct_detach">,
  ) {
    const viewer = this.leaseViewers.get(message.leaseId);
    const attaching = message.type === "device_preview_direct_attach";
    if (!viewer) {
      const pending = [...this.pendingStarts.values()].find(
        (start) => start.leaseId === message.leaseId,
      );
      if (
        !pending?.scope ||
        pending.scope.proxyId !== message.scope.proxyId ||
        pending.scope.bindingId !== message.scope.bindingId
      )
        return;
      if (attaching) pending.directPeerId = message.peerId;
      else if (pending.directPeerId === message.peerId) {
        pending.directPeerId = undefined;
        this.dropEarlyForLease(message.leaseId, message.peerId);
      }
      return;
    }
    if (!viewer.owner || !this.ownedBy(viewer, viewer.owner.clientId, message.scope)) return;
    const samePeer = viewer.owner.peerId === message.peerId;
    if (attaching ? samePeer : !samePeer) return;
    const previous = viewer.direct ?? viewer.pendingDirect;
    viewer.owner.peerId = attaching ? message.peerId : undefined;
    if (previous) this.detachDirectTransport(viewer, previous);
    if (attaching) this.consumeEarlyChannels(viewer);
    else {
      this.dropEarlyForLease(message.leaseId, message.peerId);
      this.startStandby(viewer);
    }
  }

  private startStandby(viewer: Viewer) {
    if (!viewer.waitForDirect || viewer.stopped) return;
    clearTimeout(viewer.waitForDirect);
    viewer.waitForDirect = undefined;
    this.updateCaptureProfile(viewer.targetId);
    this.flushInitialFrames(viewer);
  }

  private installDirect(viewer: Viewer, transport: DirectPreviewTransport) {
    if (viewer.stopped || viewer.direct || viewer.pendingDirect) return false;
    const hot = !!viewer.waitForDirect;
    clearTimeout(viewer.waitForDirect);
    viewer.waitForDirect = undefined;
    const capture = this.captures.get(viewer.targetId);
    if (viewer.format === "h264_annex_b" && !hot) {
      // A late upgrade keeps the HTTP GOP intact up to the new IDR.
      viewer.pendingDirect = transport;
    } else {
      if (!hot) this.resetRoute(viewer);
      viewer.direct = transport;
      viewer.paused = false;
    }
    this.updateCaptureProfile(viewer.targetId);
    if (viewer.format === "jpeg") this.applyFlow(viewer, false, true);
    else if (hot) this.flushInitialFrames(viewer);
    else if (capture?.h264Configuration) this.requestH264Keyframe(capture);
    return true;
  }

  private flushInitialFrames(viewer: Viewer) {
    // A retained configuration/IDR pair is still current on a static screen.
    // If movement invalidated that short chain, request exactly one fresh IDR
    // now that a route is known, not on every packet during negotiation.
    for (const entry of viewer.h264Queue) entry.queuedAt = this.now();
    const capture = this.captures.get(viewer.targetId);
    if (viewer.needsKeyframe && capture?.h264Configuration) this.requestH264Keyframe(capture);
    this.flushViewer(viewer);
  }

  confirmDirect(leaseId: string, transport: DirectPreviewTransport, sequence: number) {
    const viewer = this.leaseViewers.get(leaseId);
    if (
      !viewer?.owner?.peerId ||
      viewer.direct !== transport ||
      viewer.confirmedDirect === transport
    )
      return;
    viewer.confirmedDirect = transport;
    this.streamTransport.directStarted?.(viewer.streamId, leaseId, viewer.owner.peerId, sequence);
  }

  attachInputChannel(
    leaseId: string,
    clientId: string,
    scope: PreviewScope,
    peerId: string,
    channel: { close(): void },
  ) {
    const viewer = this.leaseViewers.get(leaseId);
    if (
      !viewer?.direct ||
      viewer.owner?.peerId !== peerId ||
      !this.ownedBy(viewer, clientId, scope) ||
      viewer.inputChannel
    )
      return;
    viewer.inputChannel = channel;
    return () => this.detachInput(viewer, channel);
  }

  private detachInput(viewer: Viewer, channel: NonNullable<Viewer["inputChannel"]>) {
    if (viewer.inputChannel !== channel) return;
    viewer.inputChannel = undefined;
    channel.close();
    const state = this.leaseInputs.get(viewer.leaseId);
    if (state?.lastTouchChannel !== channel) return;
    // Release after already-admitted points. A subsequent touch on WS can
    // take over the same gesture before this barrier runs.
    const pending = this.targetInputQueues.get(viewer.targetId) ?? Promise.resolve();
    const release = pending
      .catch(() => undefined)
      .then(async () => {
        if (
          state.lastTouchChannel === channel &&
          this.activeTouches.get(viewer.targetId)?.leaseId === viewer.leaseId
        ) {
          this.activeTouches.delete(viewer.targetId);
          await this.releaseInputBestEffort(viewer.targetId);
        }
      });
    this.targetInputQueues.set(viewer.targetId, release);
    void release.then(() => this.cleanupInputQueue(viewer.targetId, release));
  }

  private detachDirectTransport(viewer: Viewer, transport: DirectPreviewTransport): void {
    if (viewer.stopped) return;
    if (viewer.pendingDirect === transport) {
      viewer.pendingDirect = undefined;
      this.updateCaptureProfile(viewer.targetId);
      transport.close();
      const capture = this.captures.get(viewer.targetId);
      if (capture) this.cancelSatisfiedKeyframeRequest(capture);
      return;
    }
    if (viewer.direct !== transport) return;
    if (viewer.inputChannel) this.detachInput(viewer, viewer.inputChannel);
    viewer.confirmedDirect = undefined;
    this.resetRoute(viewer);
    viewer.direct = undefined;
    this.updateCaptureProfile(viewer.targetId);
    transport.close();
    this.applyFlow(viewer, viewer.relayPaused, true);
  }

  private resetRoute(viewer: Viewer): void {
    // A completion from the old socket must never flush or fail the new route.
    viewer.sending = undefined;
    viewer.nextJpegFrameAt = 0;
    viewer.waitingForCreditAt = undefined;
    viewer.congestion = undefined;
    viewer.keyframeSequence = undefined;
    this.clearH264Queue(viewer);
  }

  requestDirectKeyframe(
    leaseId: string,
    transport: DirectPreviewTransport,
    sequence: number,
  ): void {
    const viewer = this.leaseViewers.get(leaseId);
    if (
      !viewer ||
      viewer.stopped ||
      viewer.direct !== transport ||
      viewer.keyframeSequence === undefined ||
      viewer.needsKeyframe
    )
      return;
    // Only packets sent on this socket since the last IDR can invalidate the current GOP.
    if (
      (sequence - viewer.keyframeSequence) >>> 0 >=
      (viewer.frameSequence - viewer.keyframeSequence) >>> 0
    )
      return;
    this.applyFlow(viewer, false, true);
  }

  private noteCongestion(viewer: Viewer): void {
    if (!viewer.direct) return;
    const now = this.now();
    const previous = viewer.congestion;
    if (previous?.limited) {
      previous.last = now;
      return;
    }
    if (!previous || now - previous.last > DIRECT_CONGESTION_GAP_MS) {
      viewer.congestion = { first: now, last: now, limited: false };
      return;
    }
    previous.last = now;
    if (now - previous.first < DIRECT_CONGESTION_MS) return;
    // Only sustained credit starvation or repeated discarded GOPs reduce
    // this route's requested rate. A new direct generation starts at full speed.
    previous.limited = true;
    this.updateCaptureProfile(viewer.targetId);
  }

  private directFps(viewer: Viewer): number {
    return viewer.congestion?.limited ? Math.min(30, viewer.directMaxFps) : viewer.directMaxFps;
  }

  private profileFor(viewer: Viewer): CaptureProfile {
    const direct = !!(viewer.direct || viewer.pendingDirect || viewer.waitForDirect);
    const fps =
      viewer.format === "jpeg"
        ? Math.max(DEFAULT_MAX_FPS, direct ? viewer.directMaxFps : viewer.maxFps)
        : 60;
    return viewerProfile(viewer.quality, direct && !viewer.congestion?.limited, fps);
  }

  private requestedProfile(capture: CaptureGroup): CaptureProfile {
    let merged: CaptureProfile | undefined;
    for (const id of capture.viewers) {
      const viewer = this.viewers.get(id);
      if (!viewer || viewer.stopped) continue;
      const profile = this.profileFor(viewer);
      if (this.leaseInputs.has(viewer.leaseId)) return profile;
      merged = merged ? mergeProfiles(merged, profile) : profile;
    }
    return merged ?? capture.profile;
  }

  private inputBusy(targetId: string): boolean {
    if (this.targetInputQueues.has(targetId)) return true;
    if (!this.activeTouches.has(targetId)) return false;
    // A host rotation or an HID RPC error can already have released the contact.
    if (this.backend.isTouchActive?.(targetId) !== false) return true;
    this.activeTouches.delete(targetId);
    return false;
  }

  private updateCaptureProfile(targetId: string, debounce = false): void {
    const capture = this.captures.get(targetId);
    if (!capture?.viewers.size || capture.abort.signal.aborted) return;
    const next = this.requestedProfile(capture);
    if (capture.tuning) {
      if (sameProfile(capture.tuning.next, next)) return;
      clearTimeout(capture.tuning.timer);
      capture.tuning = undefined;
    }
    if (sameProfile(capture.profile, next) && capture.retryAfter === undefined) return;
    // Both scrcpy's control socket and an in-flight rotation must keep their
    // coordinate space through UP. Queue cleanup re-evaluates the latest choice.
    if (this.inputBusy(targetId)) return;
    const delay = debounce
      ? QUALITY_DEBOUNCE_MS
      : capture.platform === "android" && capture.profile.fps > next.fps
        ? 1000
        : 0;
    if (delay) {
      const timer = setTimeout(() => {
        capture.tuning = undefined;
        if (this.captures.get(targetId) !== capture || !capture.viewers.size) return;
        if (!sameProfile(this.requestedProfile(capture), next)) this.updateCaptureProfile(targetId);
        else this.applyProfile(capture, next);
      }, delay).unref();
      capture.tuning = { timer, next };
    } else this.applyProfile(capture, next);
  }

  private applyProfile(capture: CaptureGroup, profile: CaptureProfile): void {
    const { targetId } = capture;
    if (this.inputBusy(targetId)) return;
    capture.profile = profile;
    capture.retryAfter = undefined;
    if (capture.platform === "ios") {
      // Replace only video subscriptions. Keep the companion and HID session alive.
      void this.backend.setIosCaptureProfile?.(targetId, profile).catch((error) => {
        if (capture.abort.signal.aborted || capture.profile !== profile) return;
        capture.retryAfter = this.now() + PROFILE_RETRY_MS;
        serviceLogger.warn({ targetId, error: publicError(error) }, "Could not retune iOS capture");
      });
      return;
    }
    const output = capture.outputs.get("h264_annex_b");
    if (!output) return;
    this.clearKeyframeRequest(capture);
    capture.h264Configuration = undefined;
    for (const id of capture.viewers) {
      const viewer = this.viewers.get(id);
      if (!viewer) continue;
      viewer.needsKeyframe = true;
      this.clearH264Queue(viewer);
    }
    capture.lastKeyframeRequestAt = -Infinity;
    if (!capture.switching) {
      capture.switching = new AbortController();
      // Bound the input gate even if a replacement server opens its sockets
      // but never sends a usable picture. Use the existing IDR recovery budget.
      const timeout = setTimeout(() => {
        if (this.captures.get(targetId) === capture && capture.viewers.size) {
          this.failCapture(capture, new DevicePreviewOperationError("Android 模拟器画面恢复超时"));
        }
      }, H264_KEYFRAME_RESPONSE_TIMEOUT_MS * MAX_H264_KEYFRAME_REQUEST_ATTEMPTS);
      timeout.unref();
      capture.switching.signal.addEventListener("abort", () => clearTimeout(timeout), {
        once: true,
      });
    }
    output.encoder.abort();
    output.encoder = new AbortController();
  }

  async reconnect(previewId: string): Promise<void> {
    this.assertRunning();
    const record = this.previews.get(previewId);
    if (!record) throw new DevicePreviewOperationError("设备预览不存在");
    await this.discoverTargets(true);
    this.assertRunning();
    if (this.previews.get(previewId) !== record) {
      throw new DevicePreviewOperationError("设备预览已关闭");
    }
    this.assertTargetNotShuttingDown(record.summary.targetId);
    if (this.androidBootChanged(record.summary))
      throw new DevicePreviewOperationError("Android 模拟器的启动实例已变更，请重新创建设备预览");
    if (!this.targets.has(record.summary.targetId)) {
      this.updateState(record, "disconnected");
      throw new DevicePreviewOperationError("模拟器没有运行");
    }
    this.updateState(record, "ready");
  }

  setFlowPaused(streamId: string, paused: boolean, resyncRequired: boolean): void {
    const viewer = this.viewers.get(streamId);
    if (!viewer || viewer.stopped) return;
    viewer.relayPaused = paused;
    if (!viewer.direct) this.applyFlow(viewer, paused, resyncRequired);
  }

  private applyFlow(viewer: Viewer, paused: boolean, resyncRequired: boolean): void {
    if (paused) {
      if (viewer.paused && !resyncRequired) return;
      viewer.paused = true;
      if (viewer.format === "h264_annex_b" && (viewer.h264Queue.length > 0 || resyncRequired)) {
        this.clearH264Queue(viewer);
        viewer.needsKeyframe = true;
      }
      const capture = this.captures.get(viewer.targetId);
      if (viewer.format === "h264_annex_b" && capture) {
        this.cancelSatisfiedKeyframeRequest(capture);
      }
      return;
    }

    if (!viewer.paused && !resyncRequired) return;
    viewer.paused = false;
    if (viewer.format === "h264_annex_b" && resyncRequired) {
      this.noteCongestion(viewer);
      this.clearH264Queue(viewer);
      viewer.needsKeyframe = true;
    }
    if (viewer.format === "h264_annex_b" && viewer.needsKeyframe) {
      const capture = this.captures.get(viewer.targetId);
      if (capture?.h264Configuration) this.requestH264Keyframe(capture);
    }
    if (viewer.format === "jpeg") {
      const capture = this.captures.get(viewer.targetId);
      if (capture?.latestFrame) viewer.pendingFrame = capture.latestFrame;
    }
    this.flushViewer(viewer);
  }

  private reserveGrant(previewId: string, grantEpoch: number): boolean {
    const record = this.previews.get(previewId);
    if (!record || !Number.isSafeInteger(grantEpoch) || grantEpoch <= (record.grantEpoch ?? 0))
      return false;
    record.grantEpoch = grantEpoch;
    for (const other of this.viewers.values()) {
      if (other.targetId === record.summary.targetId) this.revokeInput(other.leaseId);
    }
    return true;
  }

  private enableInput(viewer: Viewer, grantEpoch: number) {
    viewer.inputAbort = new AbortController();
    this.leaseInputs.set(viewer.leaseId, {
      grantEpoch,
      highestSequence: -1,
      results: new Map(),
      pendingSequences: new Set(),
      recent: [],
    });
  }

  /** Seal every old queue synchronously. The grant ACK is also an all-UP barrier. */
  async grantInput(grant: ControlMessage<"device_preview_input_grant">): Promise<boolean> {
    // Relay has frozen the previous owner. Even if the claimant closed
    // while this command was in flight, the old direct path must stay sealed.
    if (!this.reserveGrant(grant.previewId, grant.grantEpoch)) return false;
    const viewer = this.leaseViewers.get(grant.leaseId);
    if (!viewer || viewer.streamId !== grant.streamId || viewer.previewId !== grant.previewId)
      return false;
    const barrier = (viewer.inputAbort = new AbortController());
    await this.targetInputQueues.get(viewer.targetId)?.catch(() => undefined);
    if (
      viewer.stopped ||
      viewer.inputAbort !== barrier ||
      barrier.signal.aborted ||
      this.previews.get(viewer.previewId)?.grantEpoch !== grant.grantEpoch
    )
      return false;
    this.enableInput(viewer, grant.grantEpoch);
    this.updateCaptureProfile(viewer.targetId, true);
    return true;
  }

  sendInput(
    leaseId: string,
    grantEpoch: number,
    inputSequence: number,
    input: DevicePreviewInput,
    channel?: Viewer["inputChannel"],
  ): Promise<void> {
    this.assertRunning();
    validateInputSequence(inputSequence);
    const viewer = this.leaseViewers.get(leaseId);
    const state = this.leaseInputs.get(leaseId);
    if (
      !viewer ||
      viewer.stopped ||
      !state ||
      grantEpoch !== state.grantEpoch ||
      (channel && (channel !== viewer.inputChannel || input.kind === "text"))
    ) {
      return Promise.reject(
        new DevicePreviewOperationError(
          "设备控制租约已失效",
          ControlErrorCode.CONTROL_LEASE_INVALID,
        ),
      );
    }
    const duplicate = state.results.get(inputSequence);
    if (duplicate) return duplicate;
    if (inputSequence <= state.highestSequence)
      return Promise.reject(
        new DevicePreviewOperationError(
          "设备输入序号已过期",
          ControlErrorCode.CONTROL_LEASE_INVALID,
        ),
      );
    // Refused sequences must not acquire side effects on delayed WS replay.
    state.highestSequence = inputSequence;
    const now = this.now();
    while (state.recent.length && now - state.recent[0]! >= 1000) state.recent.shift();
    if (state.recent.length >= MAX_INPUTS_PER_SECOND) {
      return Promise.reject(
        new DevicePreviewOperationError("设备输入过于频繁", ControlErrorCode.RATE_LIMITED),
      );
    }
    if (state.pendingSequences.size >= MAX_OUTSTANDING_INPUTS_PER_LEASE) {
      return Promise.reject(
        new DevicePreviewOperationError("设备输入队列已满", ControlErrorCode.RATE_LIMITED),
      );
    }
    state.recent.push(now);
    if (input.kind === "touch") state.lastTouchChannel = channel;

    const inputAbort = viewer.inputAbort;
    const previous = this.targetInputQueues.get(viewer.targetId) ?? Promise.resolve();
    const isMove = input.kind === "touch" && input.phase === "move";
    // Only merge the unsent tail of this lease's queue. Never cross a new
    // gesture, a key, or a command from another viewer.
    if (isMove && state.queuedMove?.execution === previous) {
      state.queuedMove.update(input);
      return this.trackInput(state, inputSequence, previous);
    }
    const execution = previous
      .catch(() => undefined)
      .then(async () => {
        const switching = this.captures.get(viewer.targetId)?.switching;
        if (switching) {
          const ready = AbortSignal.any([switching.signal, inputAbort.signal]);
          if (!ready.aborted)
            await new Promise<void>((resolve) =>
              ready.addEventListener("abort", () => resolve(), { once: true }),
            );
        }
        if (state.queuedMove?.execution === execution) state.queuedMove = undefined;
        if (
          viewer.stopped ||
          this.leaseViewers.get(leaseId) !== viewer ||
          inputAbort.signal.aborted
        ) {
          throw new DevicePreviewOperationError(
            "设备控制租约已失效",
            ControlErrorCode.CONTROL_LEASE_INVALID,
          );
        }
        const record = this.previews.get(viewer.previewId);
        if (!record) throw new DevicePreviewOperationError("设备预览不存在");
        this.assertTargetNotShuttingDown(viewer.targetId);
        if (!record.summary.interactive) {
          throw new DevicePreviewOperationError("当前设备仅支持查看画面");
        }
        if (
          (input.kind === "orientation" ||
            (record.summary.platform === "ios" && input.kind !== "touch")) &&
          this.activeTouches.has(viewer.targetId)
        ) {
          // Release the native gesture before changing coordinates or sending
          // an iOS home/paste action, even when the following action fails.
          this.activeTouches.delete(viewer.targetId);
          await this.backend.releaseInput(viewer.targetId);
          inputAbort.signal.throwIfAborted();
        }
        if (input.kind === "touch") {
          if (
            this.activeTouches.has(viewer.targetId) &&
            this.backend.isTouchActive?.(viewer.targetId) === false
          )
            this.activeTouches.delete(viewer.targetId);
          const activeTouch = this.activeTouches.get(viewer.targetId);
          if (input.phase === "down") {
            if (activeTouch) {
              throw new DevicePreviewOperationError(
                activeTouch.leaseId === leaseId
                  ? "设备触控手势已经开始"
                  : "设备正在处理另一条触控手势",
              );
            }
            this.activeTouches.set(viewer.targetId, { leaseId });
          } else if (activeTouch?.leaseId !== leaseId) {
            throw new DevicePreviewOperationError("设备触控手势尚未开始");
          }
        }
        try {
          await this.backend.sendInput(viewer.targetId, input, inputAbort.signal);
        } catch (error) {
          if (
            input.kind === "touch" &&
            this.activeTouches.get(viewer.targetId)?.leaseId === leaseId
          ) {
            this.activeTouches.delete(viewer.targetId);
            await this.releaseInputBestEffort(viewer.targetId);
          }
          throw error;
        }
        if (
          input.kind === "touch" &&
          input.phase === "up" &&
          this.activeTouches.get(viewer.targetId)?.leaseId === leaseId
        ) {
          this.activeTouches.delete(viewer.targetId);
        }
      });
    if (isMove)
      state.queuedMove = {
        update: (latest) => {
          input = latest;
        },
        execution,
      };
    this.targetInputQueues.set(viewer.targetId, execution);
    void execution.then(
      () => this.cleanupInputQueue(viewer.targetId, execution),
      () => this.cleanupInputQueue(viewer.targetId, execution),
    );

    return this.trackInput(state, inputSequence, execution);
  }

  private trackInput(state: LeaseInputState, inputSequence: number, execution: Promise<void>) {
    state.results.set(inputSequence, execution);
    state.pendingSequences.add(inputSequence);
    void execution.then(
      () => state.pendingSequences.delete(inputSequence),
      () => state.pendingSequences.delete(inputSequence),
    );
    while (state.results.size > INPUT_RESULT_CACHE_SIZE) {
      const oldest = state.results.keys().next().value as number | undefined;
      if (oldest === undefined) break;
      state.results.delete(oldest);
    }
    return execution;
  }

  /** A delayed revocation must also fence an in-flight grant, never its successor. */
  revokeInput(leaseId: string, grant?: ControlMessage<"device_preview_input_revoke">): void {
    const viewer = this.leaseViewers.get(leaseId);
    if (!viewer || viewer.stopped) return;
    if (
      grant &&
      (viewer.streamId !== grant.streamId ||
        viewer.previewId !== grant.previewId ||
        this.previews.get(viewer.previewId)?.grantEpoch !== grant.grantEpoch)
    )
      return;
    const revoked = this.leaseInputs.delete(leaseId);
    viewer.inputAbort.abort();
    this.queueActiveTouchRelease(viewer);
    if (revoked) this.updateCaptureProfile(viewer.targetId, true);
  }

  releaseInput(message: ControlMessage<"device_preview_input_release">): void {
    const viewer = this.leaseViewers.get(message.leaseId);
    const state = this.leaseInputs.get(message.leaseId);
    if (
      !viewer ||
      !state ||
      state.grantEpoch !== message.grantEpoch ||
      message.inputSeq < state.highestSequence
    )
      return;
    // Fence delayed direct events without losing the idempotent button receipts.
    state.highestSequence = message.inputSeq;
    state.queuedMove = undefined;
    viewer.inputAbort.abort();
    this.queueActiveTouchRelease(viewer);
    viewer.inputAbort = new AbortController();
  }

  setQuality(leaseId: string, quality: DevicePreviewQuality): void {
    const viewer = this.leaseViewers.get(leaseId);
    if (viewer) {
      viewer.quality = quality;
      this.updateCaptureProfile(viewer.targetId, true);
    } else
      for (const start of this.pendingStarts.values())
        if (start.leaseId === leaseId) start.quality = quality;
  }

  close(previewId: string): void {
    const record = this.previews.get(previewId);
    if (!record) return;
    for (const start of [...this.pendingStarts.values()]) {
      if (start.previewId === previewId) this.cancelPendingStart(start.streamId);
    }
    this.stopPreviewViewers(previewId, "设备预览已关闭");
    this.releaseTargetIfIdle(record.summary.targetId);
    this.previews.delete(previewId);
    this.revision += 1;
    this.onEvent?.({ type: "removed", epoch: this.epoch, revision: this.revision, previewId });
  }

  async shutdownSimulator(previewId: string): Promise<void> {
    this.assertRunning();
    const record = this.previews.get(previewId);
    if (!record) throw new DevicePreviewOperationError("设备预览不存在");
    const targetId = record.summary.targetId;
    const pending = this.targetShutdowns.get(targetId);
    if (pending) return pending;
    const operation = Promise.resolve()
      .then(async () => {
        // A restored preview may not have performed its first discovery yet.
        if (!this.targets.has(targetId)) await this.discoverTargets(true);
        if (this.previews.get(previewId) !== record)
          throw new DevicePreviewOperationError("设备预览已关闭");
        if (!this.targets.has(targetId)) throw new DevicePreviewOperationError("模拟器没有运行");
        if (record.summary.platform === "android") {
          if (!record.summary.androidBootId)
            throw new DevicePreviewOperationError(
              "请先打开设备预览，确认当前运行的 Android 模拟器",
            );
          if (this.androidBootChanged(record.summary))
            throw new DevicePreviewOperationError(
              "Android 模拟器的启动实例已变更，请重新创建设备预览",
            );
          await this.backend.shutdownTarget(targetId, record.summary.androidBootId);
        } else {
          await this.backend.shutdownTarget(targetId);
        }
        const currentBootId = this.backend.getAndroidBootId?.(targetId);
        if (!currentBootId || currentBootId === record.summary.androidBootId)
          this.targets.delete(targetId);
        // Do not let a concurrent discovery republish the device after the OS confirmed shutdown.
        this.latestDiscovery = {
          generation: ++this.discoveryGeneration,
          promise: Promise.resolve([...this.targets.values()].map(cloneTarget)),
        };
        for (const other of this.previews.values()) {
          if (
            other.summary.targetId === targetId &&
            other.summary.androidBootId === record.summary.androidBootId
          )
            this.close(other.summary.previewId);
        }
      })
      .finally(() => this.targetShutdowns.delete(targetId));
    this.targetShutdowns.set(targetId, operation);
    return operation;
  }

  disconnectTransport(): void {
    this.cancelAllPendingStarts();
    for (const item of this.earlyChannels) this.dropEarly(item);
    for (const record of this.previews.values()) record.grantEpoch = undefined;
    for (const viewer of [...this.viewers.values()]) this.removeViewer(viewer);
  }

  shutdown(): Promise<void> {
    if (this.shutdownTask) return this.shutdownTask;
    this.shuttingDown = true;
    // Publish the shared task before cleanup begins. releaseTarget() is an adapter boundary and may
    // synchronously re-enter shutdown; every caller must still wait for the same complete teardown.
    this.shutdownTask = Promise.resolve().then(() => this.shutdownOnce());
    return this.shutdownTask;
  }

  private async shutdownOnce(): Promise<void> {
    const pendingStarts = [...this.pendingStarts.values()];
    const captures = [...this.captures.values()];
    this.disconnectTransport();
    const inputQueues = [...this.targetInputQueues.values()];
    await Promise.allSettled(inputQueues);
    this.captures.clear();
    for (const capture of captures) {
      this.stopCapture(capture);
    }
    await Promise.allSettled([
      ...this.captureTasks,
      ...pendingStarts.flatMap((start) => (start.promise ? [start.promise] : [])),
    ]);
    await Promise.allSettled([
      ...this.targetAvailabilityProbes.values(),
      ...this.targetShutdowns.values(),
    ]);
    await this.backend.dispose();
  }

  private addViewerToCapture(viewer: Viewer, platform: CaptureGroup["platform"]): void {
    let capture = this.captures.get(viewer.targetId);
    if (!capture) {
      const abort = new AbortController();
      capture = {
        targetId: viewer.targetId,
        platform,
        profile: this.profileFor(viewer),
        androidBootId: this.backend.getAndroidBootId?.(viewer.targetId),
        viewers: new Set(),
        outputs: new Map(),
        abort,
        keyframeRequestInFlight: false,
        keyframeRequestGeneration: 0,
        lastKeyframeRequestAt: Number.NEGATIVE_INFINITY,
        keyframeRequestAttempts: 0,
      };
      this.captures.set(viewer.targetId, capture);
    }
    capture.viewers.add(viewer.streamId);
    const previous = capture.outputs.get(viewer.format);
    if (!previous || previous.encoder.signal.aborted) {
      // One capture/authority per target and at most one subscription per
      // requested format, even across a quick JPEG fallback and reconnect.
      const output = { encoder: new AbortController(), task: Promise.resolve() };
      capture.outputs.set(viewer.format, output);
      const task = this.runCapture(capture, viewer.format, output, previous?.task);
      output.task = task;
      this.captureTasks.add(task);
      void task.finally(() => this.captureTasks.delete(task));
      return;
    }
    if (viewer.format === "jpeg" && capture.latestFrame) {
      this.offerJpegFrame(viewer, capture.latestFrame);
    } else if (
      viewer.format === "h264_annex_b" &&
      capture.h264Configuration &&
      !viewer.waitForDirect
    ) {
      this.requestH264Keyframe(capture);
    }
  }

  private async runCapture(
    capture: CaptureGroup,
    format: DevicePreviewStreamFormat,
    output: { encoder: AbortController },
    previous?: Promise<void>,
  ): Promise<void> {
    try {
      if (previous) await previous;
      while (!capture.abort.signal.aborted && !output.encoder.signal.aborted) {
        const signal = AbortSignal.any([capture.abort.signal, output.encoder.signal]);
        try {
          await this.backend.capture(
            capture.targetId,
            signal,
            (frame) => {
              if (!signal.aborted && frame.format === format) this.onCaptureFrame(capture, frame);
            },
            { ...capture.profile, format },
          );
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        if (!signal.aborted) throw new DevicePreviewOperationError("设备画面采集已停止");
      }
    } catch (error) {
      if (!capture.abort.signal.aborted && !output.encoder.signal.aborted)
        this.failCapture(capture, error, format);
    } finally {
      if (capture.outputs.get(format) === output) capture.outputs.delete(format);
    }
  }

  private stopCapture(capture: CaptureGroup): void {
    clearTimeout(capture.tuning?.timer);
    capture.switching?.abort();
    capture.latestFrame = undefined;
    capture.h264Configuration = undefined;
    this.clearKeyframeRequest(capture);
    capture.abort.abort();
  }

  private onCaptureFrame(
    capture: CaptureGroup,
    frame: DevicePreviewJpegFrame | DevicePreviewH264Packet,
  ): void {
    const bytes = frame.format === "h264_annex_b" ? frame.data : frame.jpeg;
    if (bytes.length === 0 || bytes.length > DEVICE_PREVIEW_FRAME_MAX_BYTES) {
      throw new DevicePreviewOperationError("设备画面超过传输大小限制");
    }
    if (frame.format === "h264_annex_b") {
      if (frame.kind === "configuration") {
        capture.h264Configuration = {
          ...frame,
          data: Buffer.from(frame.data),
        };
      }
    } else {
      capture.latestFrame = frame;
    }
    if (capture.retryAfter !== undefined && this.now() >= capture.retryAfter)
      this.updateCaptureProfile(capture.targetId);
    for (const streamId of capture.viewers) {
      const viewer = this.viewers.get(streamId);
      if (!viewer) continue;
      if (frame.format === "h264_annex_b") {
        // Old preview workers persisted only the emulator port. Bind the boot instance
        // once its live screen is actually received by a viewer of that preview.
        const record = this.previews.get(viewer.previewId);
        if (
          frame.kind === "frame" &&
          capture.androidBootId &&
          record &&
          !record.summary.androidBootId
        ) {
          record.summary = {
            ...record.summary,
            androidBootId: capture.androidBootId,
            supportsShutdown: true,
            updatedAt: this.now(),
          };
          this.emitState(record);
        }
        this.offerH264Packet(viewer, capture, frame);
      } else {
        this.offerJpegFrame(viewer, frame);
      }
    }
    if (frame.format === "h264_annex_b" && frame.kind === "frame" && frame.keyframe) {
      if (capture.switching && capture.h264Configuration) {
        capture.switching.abort();
        capture.switching = undefined;
      }
      this.cancelSatisfiedKeyframeRequest(capture);
    }
  }

  private failCapture(
    capture: CaptureGroup,
    error: unknown,
    format?: DevicePreviewStreamFormat,
  ): void {
    const message = publicError(error);
    serviceLogger.warn(
      { targetId: capture.targetId, error: message },
      "Device preview capture failed",
    );
    for (const streamId of [...capture.viewers]) {
      const viewer = this.viewers.get(streamId);
      if (viewer && (!format || viewer.format === format))
        this.failViewer(viewer, new Error(message));
    }
    this.probeTargetAvailability(capture.targetId);
  }

  private probeTargetAvailability(targetId: string): void {
    if (this.shuttingDown || this.targetAvailabilityProbes.has(targetId)) return;
    const probe = this.discoverTargets(false)
      .then(() => undefined)
      .catch((error: unknown) => {
        if (this.shuttingDown) return;
        serviceLogger.warn(
          { targetId, error: publicError(error) },
          "Could not refresh device availability after capture failure",
        );
      })
      .finally(() => {
        if (this.targetAvailabilityProbes.get(targetId) === probe) {
          this.targetAvailabilityProbes.delete(targetId);
        }
      });
    this.targetAvailabilityProbes.set(targetId, probe);
  }

  private requestH264Keyframe(capture: CaptureGroup): void {
    if (
      capture.abort.signal.aborted ||
      this.captures.get(capture.targetId) !== capture ||
      !this.captureNeedsH264Keyframe(capture) ||
      capture.keyframeRequestInFlight ||
      capture.keyframeRequestTimer ||
      capture.keyframeResponseTimer
    ) {
      return;
    }
    const delay = capture.lastKeyframeRequestAt + H264_KEYFRAME_REQUEST_COOLDOWN_MS - this.now();
    if (delay > 0) {
      capture.keyframeRequestTimer = setTimeout(() => {
        capture.keyframeRequestTimer = undefined;
        this.requestH264Keyframe(capture);
      }, Math.ceil(delay));
      capture.keyframeRequestTimer.unref?.();
      return;
    }

    capture.keyframeRequestInFlight = true;
    capture.keyframeRequestAttempts += 1;
    capture.lastKeyframeRequestAt = this.now();
    const requestGeneration = capture.keyframeRequestGeneration;
    void this.backend.requestKeyframe(capture.targetId).then(
      () => {
        if (!this.isCurrentKeyframeRequest(capture, requestGeneration)) return;
        capture.keyframeRequestInFlight = false;
        if (
          capture.abort.signal.aborted ||
          this.captures.get(capture.targetId) !== capture ||
          !this.captureNeedsH264Keyframe(capture)
        ) {
          this.cancelSatisfiedKeyframeRequest(capture);
          return;
        }
        capture.keyframeResponseTimer = setTimeout(() => {
          capture.keyframeResponseTimer = undefined;
          if (
            !this.isCurrentKeyframeRequest(capture, requestGeneration) ||
            !this.captureNeedsH264Keyframe(capture)
          ) {
            this.cancelSatisfiedKeyframeRequest(capture);
            return;
          }
          if (capture.keyframeRequestAttempts < MAX_H264_KEYFRAME_REQUEST_ATTEMPTS) {
            this.requestH264Keyframe(capture);
            return;
          }
          this.failH264Recovery(capture, new DevicePreviewOperationError("模拟器画面恢复超时"));
        }, H264_KEYFRAME_RESPONSE_TIMEOUT_MS);
        capture.keyframeResponseTimer.unref?.();
      },
      (error: unknown) => {
        if (!this.isCurrentKeyframeRequest(capture, requestGeneration)) return;
        capture.keyframeRequestInFlight = false;
        serviceLogger.warn(
          { targetId: capture.targetId, error: String(error) },
          "Could not resynchronize H.264 device preview",
        );
        this.failH264Recovery(capture, new DevicePreviewOperationError("无法恢复模拟器画面"));
      },
    );
  }

  private isCurrentKeyframeRequest(capture: CaptureGroup, generation: number): boolean {
    return (
      !capture.abort.signal.aborted &&
      this.captures.get(capture.targetId) === capture &&
      capture.keyframeRequestGeneration === generation
    );
  }

  private failH264Recovery(capture: CaptureGroup, error: unknown): void {
    this.clearKeyframeRequest(capture);
    for (const streamId of [...capture.viewers]) {
      const viewer = this.viewers.get(streamId);
      if (!viewer || viewer.format !== "h264_annex_b") continue;
      if (viewer.pendingDirect) this.detachDirectTransport(viewer, viewer.pendingDirect);
      if (!viewer.paused && viewer.needsKeyframe) this.failViewer(viewer, error);
    }
  }

  private captureNeedsH264Keyframe(capture: CaptureGroup): boolean {
    for (const streamId of capture.viewers) {
      const viewer = this.viewers.get(streamId);
      if (
        viewer?.format === "h264_annex_b" &&
        !viewer.waitForDirect &&
        (viewer.pendingDirect || (!viewer.paused && viewer.needsKeyframe))
      ) {
        return true;
      }
    }
    return false;
  }

  private cancelSatisfiedKeyframeRequest(capture: CaptureGroup): void {
    if (this.captureNeedsH264Keyframe(capture)) return;
    this.clearKeyframeRequest(capture);
  }

  private clearKeyframeRequest(capture: CaptureGroup): void {
    if (capture.keyframeRequestTimer) clearTimeout(capture.keyframeRequestTimer);
    if (capture.keyframeResponseTimer) clearTimeout(capture.keyframeResponseTimer);
    capture.keyframeRequestTimer = undefined;
    capture.keyframeResponseTimer = undefined;
    capture.keyframeRequestInFlight = false;
    capture.keyframeRequestAttempts = 0;
    capture.keyframeRequestGeneration += 1;
  }

  private offerJpegFrame(viewer: Viewer, frame: DevicePreviewJpegFrame): void {
    if (viewer.stopped || viewer.format !== "jpeg") return;
    viewer.pendingFrame = frame;
    this.flushViewer(viewer);
  }

  private clearH264Queue(viewer: Viewer): void {
    clearTimeout(viewer.sendTimer);
    viewer.sendTimer = undefined;
    viewer.h264Queue = [];
  }

  private offerH264Packet(
    viewer: Viewer,
    capture: CaptureGroup,
    packet: DevicePreviewH264Packet,
  ): void {
    if (viewer.stopped || viewer.format !== "h264_annex_b") return;
    if (
      viewer.pendingDirect &&
      packet.kind === "frame" &&
      packet.keyframe &&
      capture.h264Configuration
    ) {
      this.resetRoute(viewer);
      viewer.direct = viewer.pendingDirect;
      viewer.pendingDirect = undefined;
      viewer.paused = false;
      viewer.needsKeyframe = true;
    }
    if (packet.kind === "configuration" || viewer.paused) {
      viewer.needsKeyframe = true;
      this.clearH264Queue(viewer);
      return;
    }

    const queuedAt = this.now();
    const queue = viewer.h264Queue;
    // An arriving IDR can replace the entire unsent GOP. A delta can never
    // replace another delta, even when only that one packet ran out of credit.
    const expired = queue[0] && queuedAt - queue[0].queuedAt >= MAX_H264_QUEUE_AGE_MS;
    const overBudget =
      (viewer.sending || viewer.waitForDirect) &&
      !packet.keyframe &&
      queue.reduce((total, item) => total + item.packet.data.length, packet.data.length) >
        MAX_H264_QUEUE_BYTES;
    if (
      !viewer.needsKeyframe &&
      ((packet.keyframe && queue.length) ||
        queue.length >= MAX_H264_QUEUE_PACKETS ||
        expired ||
        overBudget)
    ) {
      if (!packet.keyframe) {
        if (viewer.waitForDirect) {
          this.clearH264Queue(viewer);
          viewer.needsKeyframe = true;
        } else this.applyFlow(viewer, false, true);
        return;
      }
      this.clearH264Queue(viewer);
      viewer.needsKeyframe = true;
    }
    if (viewer.needsKeyframe) {
      if (!packet.keyframe || !capture.h264Configuration) return;
      viewer.keyframeSequence = undefined;
      // Permit one complete configuration/IDR pair even above the soft byte budget.
      viewer.h264Queue.push({ packet: capture.h264Configuration, queuedAt });
      viewer.needsKeyframe = false;
    }
    viewer.h264Queue.push({ packet, queuedAt });
    this.flushViewer(viewer);
  }

  private flushViewer(viewer: Viewer): void {
    if (viewer.stopped || viewer.paused || viewer.waitForDirect) return;
    if (viewer.format === "h264_annex_b") {
      this.flushH264Viewer(viewer);
      return;
    }
    if (viewer.sending || !viewer.pendingFrame) return;
    const delay = viewer.nextJpegFrameAt - this.now();
    if (delay > 0) {
      if (!viewer.sendTimer) {
        viewer.sendTimer = setTimeout(() => {
          viewer.sendTimer = undefined;
          this.flushViewer(viewer);
        }, Math.ceil(delay));
        viewer.sendTimer.unref?.();
      }
      return;
    }

    const direct = viewer.direct;
    if (
      direct?.canSendJpeg &&
      !direct.canSendJpeg(viewer.pendingFrame.jpeg.length, () => {
        if (viewer.direct === direct) this.flushViewer(viewer);
      })
    ) {
      viewer.waitingForCreditAt ??= this.now();
      return;
    }
    if (
      viewer.waitingForCreditAt !== undefined &&
      this.now() - viewer.waitingForCreditAt >= DIRECT_SLOW_CREDIT_MS
    )
      this.noteCongestion(viewer);
    viewer.waitingForCreditAt = undefined;
    const frame = viewer.pendingFrame;
    viewer.pendingFrame = undefined;
    const fps = direct ? this.directFps(viewer) : viewer.maxFps;
    const byteBudget = Math.min(
      MAX_JPEG_BYTES_PER_SECOND,
      (DEFAULT_JPEG_BYTES_PER_SECOND * fps) / DEFAULT_MAX_FPS,
    );
    const byteInterval = direct
      ? 0
      : Math.min(MAX_JPEG_PACING_INTERVAL_MS, (frame.jpeg.byteLength * 1_000) / byteBudget);
    const now = this.now();
    // Preserve the fractional slot across timer rounding (60 Hz = 16⅔ ms),
    // but never try to catch up after waiting for credit or a late capture.
    const base = direct && now - viewer.nextJpegFrameAt < 1 ? viewer.nextJpegFrameAt : now;
    viewer.nextJpegFrameAt = base + Math.max(1_000 / fps, byteInterval);
    void this.sendToViewer(viewer, frame);
  }

  private flushH264Viewer(viewer: Viewer): void {
    const oldest = viewer.h264Queue[0];
    if (!oldest) return;
    const remaining = MAX_H264_QUEUE_AGE_MS - (this.now() - oldest.queuedAt);
    if (remaining <= 0) {
      this.applyFlow(viewer, false, true);
      return;
    }
    if (viewer.sending) {
      if (!viewer.sendTimer) {
        viewer.sendTimer = setTimeout(() => {
          viewer.sendTimer = undefined;
          this.flushViewer(viewer);
        }, remaining);
        viewer.sendTimer.unref();
      }
      return;
    }
    clearTimeout(viewer.sendTimer);
    viewer.sendTimer = undefined;
    viewer.h264Queue.shift();
    void this.sendToViewer(viewer, oldest.packet);
    // Even a single waiting IDR on a now-static screen must expire on time.
    if (viewer.h264Queue.length) this.flushViewer(viewer);
  }

  private async sendToViewer(
    viewer: Viewer,
    frame: DevicePreviewJpegFrame | DevicePreviewH264Packet,
  ): Promise<void> {
    const direct = viewer.direct;
    const transport = direct ?? this.streamTransport;
    const sending = Symbol();
    viewer.sending = sending;
    const sequence = viewer.frameSequence;
    viewer.frameSequence = (sequence + 1) >>> 0;
    try {
      if (frame.format === "jpeg") {
        await transport.sendFrame(viewer.streamId, sequence, frame.jpeg);
      } else {
        if (frame.keyframe) viewer.keyframeSequence = sequence;
        await transport.sendH264Packet(viewer.streamId, sequence, frame);
      }
    } catch (error) {
      if (viewer.sending !== sending || viewer.stopped) return;
      viewer.sending = undefined;
      this.handleSendFailure(viewer, direct, error);
      return;
    }
    if (viewer.sending !== sending || viewer.stopped) return;
    viewer.sending = undefined;
    // Require real successful media delivery, not just a timer on a stalled link.
    if (
      direct &&
      viewer.congestion?.limited &&
      this.now() - viewer.congestion.last >= DIRECT_RECOVERY_MS
    ) {
      viewer.congestion = undefined;
      this.updateCaptureProfile(viewer.targetId);
    }
    this.flushViewer(viewer);
  }

  private handleSendFailure(
    viewer: Viewer,
    direct: DirectPreviewTransport | undefined,
    error: unknown,
  ): void {
    if (!direct) {
      this.failViewer(viewer, error);
      return;
    }
    this.detachDirectTransport(viewer, direct);
    this.flushViewer(viewer);
  }

  private failViewer(viewer: Viewer, error: unknown): void {
    if (viewer.stopped) return;
    this.streamTransport.sendComplete({
      streamId: viewer.streamId,
      leaseId: viewer.leaseId,
      previewId: viewer.previewId,
      success: false,
      error: publicError(error),
    });
    this.removeViewer(viewer);
  }

  private removeViewer(viewer: Viewer): void {
    if (viewer.stopped) return;
    viewer.stopped = true;
    clearTimeout(viewer.waitForDirect);
    if (viewer.inputChannel) this.detachInput(viewer, viewer.inputChannel);
    this.dropEarlyForLease(viewer.leaseId);
    viewer.direct?.close();
    viewer.pendingDirect?.close();
    viewer.direct = undefined;
    viewer.pendingDirect = undefined;
    viewer.inputAbort.abort();
    const touchRelease = this.queueActiveTouchRelease(viewer);
    viewer.pendingFrame = undefined;
    this.resetRoute(viewer);
    this.viewers.delete(viewer.streamId);
    if (this.leaseViewers.get(viewer.leaseId) === viewer) {
      this.leaseViewers.delete(viewer.leaseId);
      this.leaseInputs.delete(viewer.leaseId);
    }

    const capture = this.captures.get(viewer.targetId);
    if (!capture) {
      this.releaseTargetIfIdle(viewer.targetId);
      return;
    }
    capture.viewers.delete(viewer.streamId);
    if (capture.viewers.size > 0) {
      if (![...capture.viewers].some((id) => this.viewers.get(id)?.format === viewer.format)) {
        capture.outputs.get(viewer.format)?.encoder.abort();
        if (viewer.format === "jpeg") capture.latestFrame = undefined;
        else {
          capture.h264Configuration = undefined;
          this.clearKeyframeRequest(capture);
        }
      }
      this.updateCaptureProfile(viewer.targetId);
      this.cancelSatisfiedKeyframeRequest(capture);
      return;
    }
    const stopCapture = (): void => {
      if (this.captures.get(viewer.targetId) !== capture || capture.viewers.size > 0) return;
      this.captures.delete(viewer.targetId);
      this.stopCapture(capture);
      this.releaseTargetIfIdle(viewer.targetId);
    };
    const pendingInput = touchRelease ?? this.targetInputQueues.get(viewer.targetId);
    if (pendingInput) {
      void pendingInput.then(stopCapture, stopCapture);
      return;
    }
    stopCapture();
  }

  private stopPreviewViewers(previewId: string, reason: string, notify = false): void {
    for (const viewer of [...this.viewers.values()]) {
      if (viewer.previewId !== previewId) continue;
      if (notify) {
        this.streamTransport.sendComplete({
          streamId: viewer.streamId,
          leaseId: viewer.leaseId,
          previewId: viewer.previewId,
          success: false,
          error: reason,
        });
      }
      this.removeViewer(viewer);
    }
  }

  private cleanupInputQueue(targetId: string, queue: Promise<void>): void {
    if (this.targetInputQueues.get(targetId) !== queue) return;
    this.targetInputQueues.delete(targetId);
    this.updateCaptureProfile(targetId);
  }

  private queueActiveTouchRelease(viewer: Viewer): Promise<void> | undefined {
    if (this.activeTouches.get(viewer.targetId)?.leaseId !== viewer.leaseId) return undefined;
    this.activeTouches.delete(viewer.targetId);
    const previous = this.targetInputQueues.get(viewer.targetId) ?? Promise.resolve();
    const release = previous
      .catch(() => undefined)
      .then(() => this.releaseInputBestEffort(viewer.targetId));
    this.targetInputQueues.set(viewer.targetId, release);
    void release.then(
      () => this.cleanupInputQueue(viewer.targetId, release),
      () => this.cleanupInputQueue(viewer.targetId, release),
    );
    return release;
  }

  private async releaseInputBestEffort(targetId: string): Promise<void> {
    try {
      await this.backend.releaseInput(targetId);
    } catch (error) {
      serviceLogger.warn(
        { targetId, error: publicError(error) },
        "Device preview active touch release failed",
      );
    }
  }

  private assertPendingStart(start: PendingStreamStart): void {
    this.assertRunning();
    if (start.cancelled || this.pendingStarts.get(start.streamId) !== start) {
      throw new DevicePreviewOperationError("设备画面流启动已取消");
    }
  }

  private cancelPendingStart(streamId: string): void {
    const start = this.pendingStarts.get(streamId);
    if (!start) return;
    start.cancelled = true;
    this.dropEarlyForLease(start.leaseId);
    this.pendingStarts.delete(streamId);
  }

  private cancelAllPendingStarts(): void {
    for (const start of this.pendingStarts.values()) start.cancelled = true;
    this.pendingStarts.clear();
  }

  private releaseTargetIfIdle(targetId: string): void {
    if ([...this.viewers.values()].some((viewer) => viewer.targetId === targetId)) return;
    if (this.pendingTargetReleases.has(targetId)) return;
    const inputQueue = this.targetInputQueues.get(targetId);
    if (inputQueue) {
      this.pendingTargetReleases.add(targetId);
      void inputQueue.then(
        () => this.finishPendingTargetRelease(targetId, inputQueue),
        () => this.finishPendingTargetRelease(targetId, inputQueue),
      );
      return;
    }
    try {
      this.backend.releaseTarget(targetId);
    } catch (error) {
      serviceLogger.warn(
        { targetId, error: publicError(error) },
        "Device preview target resource release failed",
      );
    }
  }

  private finishPendingTargetRelease(targetId: string, inputQueue: Promise<void>): void {
    this.pendingTargetReleases.delete(targetId);
    this.cleanupInputQueue(targetId, inputQueue);
    this.releaseTargetIfIdle(targetId);
  }

  private updateState(record: PreviewRecord, state: DevicePreviewSummary["state"]): void {
    if (record.summary.state === state) return;
    record.summary = { ...record.summary, state, updatedAt: this.now() };
    this.emitState(record);
  }

  private androidBootChanged(summary: DevicePreviewSummary): boolean {
    if (!summary.androidBootId) return false;
    const current = this.backend.getAndroidBootId?.(summary.targetId);
    return current !== undefined && summary.androidBootId !== current;
  }

  private updateTargetMetadata(record: PreviewRecord, target: DevicePreviewTarget): void {
    if (
      record.summary.model === target.model &&
      record.summary.osVersion === target.osVersion &&
      record.summary.interactive === target.interactive
    ) {
      return;
    }
    record.summary = {
      ...record.summary,
      model: target.model,
      osVersion: target.osVersion,
      interactive: target.interactive,
      updatedAt: this.now(),
    };
    this.emitState(record);
  }

  private emitState(record: PreviewRecord): void {
    this.revision += 1;
    this.onEvent?.({
      type: "state",
      epoch: this.epoch,
      revision: this.revision,
      preview: cloneSummary(record.summary),
    });
  }

  private assertRunning(): void {
    if (this.shuttingDown) throw new DevicePreviewOperationError("Proxy 正在停止");
  }

  private assertTargetNotShuttingDown(targetId: string): void {
    if (this.targetShutdowns.has(targetId)) throw new DevicePreviewOperationError("模拟器正在关机");
  }

  private normalizeOptionalName(name: string | undefined): string | undefined {
    try {
      return normalizeOptionalPreviewName(name);
    } catch (error) {
      throw new DevicePreviewOperationError(error instanceof Error ? error.message : String(error));
    }
  }

  private normalizeRequiredName(name: string): string {
    try {
      return normalizeRequiredPreviewName(name);
    } catch (error) {
      throw new DevicePreviewOperationError(error instanceof Error ? error.message : String(error));
    }
  }
}
