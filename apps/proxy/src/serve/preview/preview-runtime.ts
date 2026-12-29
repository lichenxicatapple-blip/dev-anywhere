import { dirname } from "node:path";
import { PROXY_ID_PATH } from "../../common/paths.js";
import { InvalidIdentity, loadIdentity } from "../../common/device-identity.js";
import { requestProxyTicket } from "../../common/device-auth.js";
import type { Socket } from "node:net";
import {
  ControlErrorCode,
  type ControlMessage,
  encodeDevicePreviewH264HttpPacket,
  serializeControl,
  type DevicePreviewSummary,
} from "@dev-anywhere/shared";
import { writePreviewWorkerMessage } from "../../ipc/preview-worker-protocol.js";
import type {
  PreviewWorkerRelay,
  PreviewMediaFeedback,
  PreviewWorkerMessage,
  PreviewControlRequest,
} from "../../ipc/preview-worker-protocol.js";
import { PreviewManager } from "./preview-manager.js";
import { LEGACY_PREVIEW_ERROR, RelayPreviewConnection } from "./relay-preview-connection.js";
import { DirectPreviewJpegWindow } from "../device-preview/direct-preview-jpeg-window.js";
import {
  DevicePreviewManager,
  DevicePreviewOperationError,
} from "../device-preview/device-preview-manager.js";
import { DefaultDevicePreviewBackend } from "../device-preview/default-device-preview-backend.js";
import { DevicePreviewStreamConnection } from "../device-preview/device-preview-stream-connection.js";
import type { DevicePreviewBackend, DirectPreviewTransport } from "../device-preview/types.js";
import { PreviewControlRouter } from "./preview-control-router.js";

type WebOptions = ConstructorParameters<typeof PreviewManager>[0];

/** Owns resources, not the Serve connection. Detaching must never close a web tunnel. */
export class PreviewRuntime {
  private localWeb?: PreviewManager;
  private readonly createWeb: () => PreviewManager;
  readonly device: DevicePreviewManager;
  private readonly router: PreviewControlRouter;
  private stream?: DevicePreviewStreamConnection;
  private readonly webRelay = new RelayPreviewConnection();
  private relay?: PreviewWorkerRelay;

  constructor(
    private readonly options: {
      web: Omit<WebOptions, "onEvent" | "relay" | "legacy">;
      identityDir?: string;
      backend?: DevicePreviewBackend;
      send: (message: string) => void;
      webHandoff?: {
        readonly active: boolean;
        forward(request: PreviewControlRequest): Promise<string | undefined>;
      };
      persistRestoredDevices?: (summaries: DevicePreviewSummary[]) => void;
    },
  ) {
    const send = options.send;
    this.createWeb = () =>
      new PreviewManager({
        ...options.web,
        relay: this.webRelay,
        legacy: options.webHandoff,
        onEvent: (event) =>
          send(
            serializeControl(
              event.type === "state"
                ? {
                    type: "preview_state_event",
                    epoch: event.epoch,
                    revision: event.revision,
                    preview: event.preview,
                  }
                : {
                    type: "preview_removed_event",
                    epoch: event.epoch,
                    revision: event.revision,
                    previewId: event.previewId,
                  },
            ),
          ),
      });
    this.device = new DevicePreviewManager({
      backend: options.backend ?? new DefaultDevicePreviewBackend(),
      streamTransport: {
        sendFrame: (id, seq, frame) =>
          this.stream
            ? this.stream.sendFrame(id, seq, frame)
            : Promise.reject(new Error("设备画面连接不可用")),
        sendH264Packet: (id, seq, packet) =>
          this.stream
            ? this.stream.sendH264Packet(id, seq, packet)
            : Promise.reject(new Error("设备画面连接不可用")),
        directStarted: (streamId, leaseId, peerId, sequence) =>
          send(
            serializeControl({
              type: "device_preview_direct_started",
              streamId,
              leaseId,
              peerId,
              sequence,
            }),
          ),
        sendComplete: (payload) =>
          send(serializeControl({ type: "device_preview_stream_complete", ...payload })),
      },
      onEvent: (event) => {
        options.persistRestoredDevices?.(this.device.list().previews);
        send(
          serializeControl(
            event.type === "state"
              ? {
                  type: "device_preview_state_event",
                  epoch: event.epoch,
                  revision: event.revision,
                  preview: event.preview,
                }
              : {
                  type: "device_preview_removed_event",
                  epoch: event.epoch,
                  revision: event.revision,
                  previewId: event.previewId,
                },
          ),
        );
      },
    });
    this.router = new PreviewControlRouter({
      relaySend: send,
      previewManager: () => this.web,
      devicePreviewManager: this.device,
    });
  }

  get web(): PreviewManager {
    return (this.localWeb ??= this.createWeb());
  }

  attachDirectMedia(
    socket: Socket,
    request: Extract<PreviewWorkerMessage, { type: "serve_preview_media" }>,
  ): ((message: PreviewMediaFeedback) => void) | undefined {
    if (
      !this.relay?.supportsDirectPreview ||
      request.connectionId !== this.relay.connectionId ||
      request.scope.proxyId !== this.relay.proxyId
    ) {
      socket.destroy();
      return;
    }
    const write = (record: Uint8Array) =>
      new Promise<void>((resolve, reject) => {
        socket.write(record, (error) => (error ? reject(error) : resolve()));
      });
    const keyframes: number[] = [];
    let firstKeyframeTimer: NodeJS.Timeout | undefined;
    let acknowledged = false;
    let sentVideoBytes = 0;
    let receivedVideoBytes = 0;
    let firstKeyframeEnd = 0;
    socket.once("close", () => clearTimeout(firstKeyframeTimer));
    const jpegWindow = new DirectPreviewJpegWindow(write, () => socket.destroy());
    const transport: DirectPreviewTransport = {
      canSendJpeg: (length, onCredit) => jpegWindow.canSend(length, onCredit),
      sendFrame: (_id, seq, jpeg) => jpegWindow.send(seq, jpeg),
      sendH264Packet: (_id, seq, packet) => {
        const bytes = encodeDevicePreviewH264HttpPacket({
          packetSequence: seq,
          configuration: packet.kind === "configuration",
          keyframe: packet.keyframe,
          durationMs: packet.durationMs,
          annexB: packet.data,
        });
        sentVideoBytes += bytes.byteLength;
        if (packet.keyframe && !acknowledged) {
          keyframes.push(seq);
          if (keyframes.length > 16) keyframes.shift();
          if (!firstKeyframeTimer) {
            firstKeyframeEnd = sentVideoBytes;
            firstKeyframeTimer = setTimeout(() => socket.destroy(), 3000).unref();
          }
        }
        return write(bytes);
      },
      close: () => {
        jpegWindow.close();
        socket.destroy();
      },
    };
    const detach = this.device.attachDirectTransport(
      request.leaseId,
      request.clientId,
      request.scope,
      transport,
      request.peerId,
    );
    if (!detach) {
      socket.destroy();
      return;
    }
    socket.once("close", detach);
    return (message) => {
      if (message.type === "serve_preview_media_ack") {
        if (jpegWindow.acknowledge(message.sequence) || keyframes.includes(message.sequence)) {
          if (acknowledged) return;
          acknowledged = true;
          clearTimeout(firstKeyframeTimer);
          this.device.confirmDirect(request.leaseId, transport, message.sequence);
        }
      } else if (message.type === "serve_preview_media_progress") {
        jpegWindow.noteProgress(message.receivedBytes);
        if (message.receivedBytes > receivedVideoBytes && message.receivedBytes <= sentVideoBytes) {
          // Partial receipt can extend a large IDR. Later P-frame bytes
          // cannot stand in for an accepted first keyframe.
          if (!acknowledged && receivedVideoBytes < firstKeyframeEnd) firstKeyframeTimer?.refresh();
          receivedVideoBytes = message.receivedBytes;
        }
      } else this.device.requestDirectKeyframe(request.leaseId, transport, message.sequence);
    };
  }

  attachDirectInput(
    socket: Socket,
    request: Extract<PreviewWorkerMessage, { type: "serve_preview_input" }>,
  ):
    | ((message: Extract<PreviewWorkerMessage, { type: "serve_preview_input_event" }>) => void)
    | undefined {
    if (
      !this.relay?.supportsDirectPreview ||
      request.connectionId !== this.relay.connectionId ||
      request.scope.proxyId !== this.relay.proxyId
    ) {
      socket.destroy();
      return;
    }
    const channel = { close: () => socket.destroy() };
    const { leaseId, clientId, scope, peerId } = request;
    const detach = this.device.attachInputChannel(leaseId, clientId, scope, peerId, channel);
    if (!detach) {
      socket.destroy();
      return;
    }
    socket.once("close", detach);
    const reply = (ack: ControlMessage<"device_preview_input_ack">) => {
      if (socket.destroyed) return;
      if (!socket.writable || socket.writableNeedDrain) return channel.close();
      writePreviewWorkerMessage(socket, { type: "preview_worker_input_ack", ack });
    };
    return ({ event: { grantEpoch, inputSeq, input } }) => {
      if (socket.destroyed) return;
      const base = {
        type: "device_preview_input_ack" as const,
        leaseId,
        scope,
        grantEpoch,
        inputSeq,
      };
      void this.device.sendInput(leaseId, grantEpoch, inputSeq, input, channel).then(
        () => reply({ ...base, success: true }),
        (error: unknown) =>
          reply({
            ...base,
            success: false,
            errorCode:
              error instanceof DevicePreviewOperationError
                ? error.errorCode
                : ControlErrorCode.UNKNOWN,
            error:
              error instanceof Error && error.message
                ? error.message.slice(0, 1024)
                : "模拟器操作失败",
          }),
      );
    };
  }

  configure(relay: PreviewWorkerRelay): void {
    const previous = this.relay;
    const replaceStream =
      !previous ||
      previous.relayUrl !== relay.relayUrl ||
      previous.proxyId !== relay.proxyId ||
      previous.deviceAuth !== relay.deviceAuth ||
      Boolean(previous.supportsDirectPreview) !== Boolean(relay.supportsDirectPreview);
    if (!replaceStream && previous.connectionId === relay.connectionId) return;
    this.disconnect();
    const getTicket = relay.deviceAuth
      ? async (signal: AbortSignal, connectionId: string) => {
          const identity = loadIdentity(
            this.options.identityDir ?? dirname(PROXY_ID_PATH),
            relay.relayUrl,
          );
          if (!identity || identity.proxyId !== relay.proxyId)
            throw new InvalidIdentity("Missing preview device identity");
          return requestProxyTicket(identity, signal, connectionId);
        }
      : undefined;
    if (replaceStream) {
      this.stream?.close();
      this.stream = new DevicePreviewStreamConnection({
        ...relay,
        getTicket,
        onFlow: (streamId, paused, resyncRequired) =>
          this.device.setFlowPaused(streamId, paused, resyncRequired),
      });
    }
    this.relay = { ...relay };
    if (relay.connectionId) {
      this.stream?.register(relay.connectionId);
      this.webRelay.register({ ...relay, connectionId: relay.connectionId, getTicket });
    }
  }

  /** Queue admission and replies belong to one attachment/configuration; resource events do not.
   * Once a handler starts, it finishes normally and keeps its result in the shared journal. */
  bindConnection(
    isCurrent: () => boolean,
    reply: (message: string) => void,
  ): {
    configure(relay: PreviewWorkerRelay): void;
    handle(message: PreviewControlRequest): Promise<void>;
  } {
    let generation = 0;
    let router: PreviewControlRouter | undefined;
    return {
      configure: (relay) => {
        if (!isCurrent()) return;
        const configuredGeneration = ++generation;
        this.configure(relay);
        router = this.router.bindReply((message) => {
          if (isCurrent() && generation === configuredGeneration) reply(message);
        });
      },
      handle: (message) => {
        const receivedGeneration = generation;
        const receivedRouter = router;
        return Promise.resolve().then(async () => {
          if (!isCurrent() || generation !== receivedGeneration || !receivedRouter) return;
          const legacy = this.options.webHandoff;
          if (legacy?.active && message.type.startsWith("preview_")) {
            if (message.type === "preview_create_request" && message.tunnelProvider === "relay") {
              reply(
                serializeControl({
                  type: "preview_create_response",
                  requestId: message.requestId,
                  scope: message.scope,
                  operationId: message.operationId,
                  accepted: false,
                  error: LEGACY_PREVIEW_ERROR,
                  errorCode: ControlErrorCode.PROCESS_START_FAILED,
                }),
              );
              return;
            }
            const result = await legacy.forward(message);
            if (!isCurrent() || generation !== receivedGeneration) return;
            if (result !== undefined) {
              if (message.type === "preview_capability_request") {
                const response = JSON.parse(result);
                if (response.capability)
                  response.capability.relay = { available: false, error: LEGACY_PREVIEW_ERROR };
                reply(JSON.stringify(response));
                return;
              }
              reply(result);
              return;
            }
          }
          await receivedRouter.handle(message);
        });
      },
    };
  }

  disconnect(): void {
    this.webRelay.disconnect();
    this.stream?.disconnectMain();
    this.device.disconnectTransport();
    if (this.relay) this.relay = { ...this.relay, connectionId: null };
  }

  get empty(): boolean {
    return (
      !this.options.webHandoff?.active &&
      this.web.list().previews.length === 0 &&
      this.device.list().previews.length === 0
    );
  }

  async shutdown(): Promise<void> {
    this.webRelay.disconnect();
    this.stream?.close();
    await Promise.all([this.localWeb?.shutdown(), this.device.shutdown()]);
  }
}
