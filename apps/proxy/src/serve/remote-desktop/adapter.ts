import type {
  RemoteDesktopErrorCode,
  RemoteDesktopEvent,
  RemoteDesktopInput,
  RemoteDesktopResult,
} from "@dev-anywhere/shared";

export type DesktopPacket = {
  configuration: boolean;
  keyframe: boolean;
  durationMs: number;
  annexB: Uint8Array;
};
export type DesktopProbe = Extract<RemoteDesktopResult, { kind: "probe" }>;
export type DesktopCredentials = { username: string; password: string };
export type DesktopCallbacks = {
  packet: (packet: DesktopPacket) => void;
  event: (event: Extract<RemoteDesktopEvent, { kind: "size" | "clipboard" | "closed" }>) => void;
};
export interface DesktopCapture {
  capture(hd: boolean): void;
  pause(): void;
  resync(): void;
  input(input: RemoteDesktopInput): Promise<boolean>;
  close(): void;
}
// Sharing requires a non-disruptive proof for the same account. Resuming
// requires a positive lock-state signal. Adapters opt in independently.
export interface RemoteDesktopAdapter {
  readonly resumable: boolean;
  probe(): Promise<DesktopProbe>;
  open(
    credentials: DesktopCredentials,
    callbacks: DesktopCallbacks,
    signal: AbortSignal,
  ): Promise<DesktopCapture>;
  verifyViewer?(credentials: DesktopCredentials, signal: AbortSignal): Promise<boolean>;
  dispose(): void;
}
export class DesktopError extends Error {
  constructor(readonly code: RemoteDesktopErrorCode) {
    super(code);
  }
}
