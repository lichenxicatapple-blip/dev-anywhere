import type { Socket } from "node:net";
import {
  encodeDevicePreviewH264HttpPacket,
  serializeControl,
  type DevicePreviewSummary,
} from "@dev-anywhere/shared";
import type {
  PreviewWorkerRelay,
  PreviewWorkerMessage,
  PreviewControlRequest,
} from "../../ipc/preview-worker-protocol.js";
import { PreviewManager } from "./preview-manager.js";
import { DirectPreviewJpegWindow } from "../device-preview/direct-preview-jpeg-window.js";
import { DevicePreviewManager } from "../device-preview/device-preview-manager.js";
import { DefaultDevicePreviewBackend } from "../device-preview/default-device-preview-backend.js";
import { DevicePreviewStreamConnection } from "../device-preview/device-preview-stream-connection.js";
import type { DevicePreviewBackend } from "../device-preview/types.js";
import { PreviewControlRouter } from "./preview-control-router.js";

type WebOptions = ConstructorParameters<typeof PreviewManager>[0];

/** Owns resources, not the Serve connection. Detaching must never close a web tunnel. */
export class PreviewRuntime {
  private localWeb?: PreviewManager;
  private readonly createWeb: () => PreviewManager;
  readonly device: DevicePreviewManager;
  private readonly router: PreviewControlRouter;
  private stream?: DevicePreviewStreamConnection;
  private relay?: PreviewWorkerRelay;

  constructor(
    private readonly options: {
      web: Omit<WebOptions, "onEvent">;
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
  ): ((sequence: number) => void) | undefined {
    if (!this.relay?.supportsDirectPreview || request.connectionId !== this.relay.connectionId) {
      socket.destroy();
      return;
    }
    const write = (record: Uint8Array) =>
      new Promise<void>((resolve, reject) => {
        socket.write(record, (error) => (error ? reject(error) : resolve()));
      });
    const jpegWindow = new DirectPreviewJpegWindow(write, () => socket.destroy());
    const detach = this.device.attachDirectTransport(
      request.leaseId,
      request.clientId,
      request.scope,
      {
        shouldPaceJpegs: () => jpegWindow.shouldPaceJpegs(),
        sendFrame: (_id, seq, jpeg) => jpegWindow.send(seq, jpeg),
        sendH264Packet: (_id, seq, packet) =>
          write(
            encodeDevicePreviewH264HttpPacket({
              packetSequence: seq,
              configuration: packet.kind === "configuration",
              keyframe: packet.keyframe,
              durationMs: packet.durationMs,
              annexB: packet.data,
            }),
          ),
        close: () => {
          jpegWindow.close();
          socket.destroy();
        },
      },
    );
    if (!detach) {
      socket.destroy();
      return;
    }
    socket.once("close", detach);
    return (sequence) => jpegWindow.acknowledge(sequence);
  }

  configure(relay: PreviewWorkerRelay): void {
    const previous = this.relay;
    const replaceStream =
      !previous ||
      previous.relayUrl !== relay.relayUrl ||
      previous.proxyId !== relay.proxyId ||
      previous.token !== relay.token ||
      Boolean(previous.supportsDirectPreview) !== Boolean(relay.supportsDirectPreview);
    if (!replaceStream && previous.connectionId === relay.connectionId) return;
    this.disconnect();
    if (replaceStream) {
      this.stream?.close();
      this.stream = new DevicePreviewStreamConnection({
        ...relay,
        onFlow: (streamId, paused, resyncRequired) =>
          this.device.setFlowPaused(streamId, paused, resyncRequired),
      });
    }
    this.relay = { ...relay };
    if (relay.connectionId) this.stream?.register(relay.connectionId);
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
            const result = await legacy.forward(message);
            if (!isCurrent() || generation !== receivedGeneration) return;
            if (result !== undefined) {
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
    this.stream?.close();
    await Promise.all([this.localWeb?.shutdown(), this.device.shutdown()]);
  }
}
