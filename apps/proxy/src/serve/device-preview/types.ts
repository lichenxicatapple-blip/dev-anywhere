import type {
  ControlMessage,
  DevicePreviewCapability,
  DevicePreviewInput,
  DevicePreviewStreamFormat,
  DevicePreviewSummary,
  DevicePreviewTarget,
} from "@dev-anywhere/shared";

type WithoutType<T> = T extends unknown ? Omit<T, "type"> : never;
type DevicePreviewStreamCompletePayload = WithoutType<
  ControlMessage<"device_preview_stream_complete">
>;

export interface DevicePreviewJpegFrame {
  format: "jpeg";
  jpeg: Buffer;
}

export interface DevicePreviewH264Packet {
  format: "h264_annex_b";
  kind: "configuration" | "frame";
  keyframe: boolean;
  durationMs: number;
  data: Buffer;
}

export type DevicePreviewFrame = DevicePreviewJpegFrame | DevicePreviewH264Packet;

/** Domain adapter boundary; Relay transport concerns stay outside device integrations. */
export interface DevicePreviewBackend {
  inspectCapabilities(refreshPath?: boolean): Promise<DevicePreviewCapability>;
  discoverTargets(refresh?: boolean): Promise<DevicePreviewTarget[]>;
  isPreparingTargetTool?(targetId: string): boolean;
  capture(
    targetId: string,
    signal: AbortSignal,
    onFrame: (frame: DevicePreviewFrame) => void | Promise<void>,
  ): Promise<void>;
  setJpegCaptureFrameRate?(targetId: string, fps: number): Promise<void>;
  requestKeyframe(targetId: string): Promise<void>;
  sendInput(targetId: string, input: DevicePreviewInput, signal: AbortSignal): Promise<void>;
  /** Best-effort release for an active or partially completed touch gesture. */
  releaseInput(targetId: string): void | Promise<void>;
  /** Release helper/input resources for an idle target without stopping the simulator itself. */
  releaseTarget(targetId: string): void;
  getAndroidBootId?(targetId: string): string | undefined;
  shutdownTarget(targetId: string, expectedAndroidBootId?: string): Promise<void>;
  dispose(): void | Promise<void>;
}

export interface DevicePreviewStreamTransport {
  sendFrame(streamId: string, frameSequence: number, jpeg: Buffer): void | Promise<void>;
  sendH264Packet(
    streamId: string,
    packetSequence: number,
    packet: Pick<DevicePreviewH264Packet, "kind" | "keyframe" | "durationMs" | "data">,
  ): void | Promise<void>;
  sendComplete(payload: DevicePreviewStreamCompletePayload): void;
}

export type DevicePreviewManagerEvent =
  | {
      type: "state";
      epoch: string;
      revision: number;
      preview: DevicePreviewSummary;
    }
  | {
      type: "removed";
      epoch: string;
      revision: number;
      previewId: string;
    };

export interface DevicePreviewSnapshot {
  epoch: string;
  revision: number;
  previews: DevicePreviewSummary[];
}

export type DevicePreviewStreamStart = WithoutType<ControlMessage<"device_preview_stream_start">>;

interface DevicePreviewStreamStartedBase {
  previewId: string;
  streamId: string;
  leaseId: string;
  format: DevicePreviewStreamFormat;
  preparingTool?: true;
}

export type DevicePreviewStreamStarted = DevicePreviewStreamStartedBase &
  ({ width: number; height: number } | { width?: never; height?: never });

export type DirectPreviewTransport = Pick<
  DevicePreviewStreamTransport,
  "sendFrame" | "sendH264Packet"
> & {
  shouldPaceJpegs?(): boolean;
  close(): void;
};
