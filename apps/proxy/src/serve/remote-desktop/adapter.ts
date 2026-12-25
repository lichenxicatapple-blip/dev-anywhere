import type {
  RemoteDesktopAuthMethod,
  RemoteDesktopPlatform,
  RemoteDesktopErrorCode,
  RemoteDesktopEvent,
  RemoteDesktopDisplays,
  RemoteDesktopInput,
  RemoteDesktopResult,
  RemoteDesktopUnicodeInput,
} from "@dev-anywhere/shared";

export type DesktopPacket = {
  configuration: boolean;
  keyframe: boolean;
  durationMs: number;
  annexB: Uint8Array;
};
export type DesktopProbe = Extract<RemoteDesktopResult, { kind: "probe" }>;
export type DesktopCredentials = {
  method: RemoteDesktopAuthMethod;
  username: string;
  password: string;
};
export type DesktopHeight = 720 | 1080 | 1440;
export type DesktopRate = {
  bitrate: number;
  fps: number;
  refineBitrate: number;
  blocked?: boolean;
};
export type DesktopLayout = RemoteDesktopDisplays & { sourceWidth: number; sourceHeight: number };
export type DesktopCallbacks = {
  packet: (packet: DesktopPacket) => void;
  event: (
    event:
      | Extract<RemoteDesktopEvent, { kind: "clipboard" | "closed" }>
      | Omit<Extract<RemoteDesktopEvent, { kind: "size" }>, "displayGeneration" | "activeDisplayId">
      | { kind: "lock"; locked: boolean }
      | { kind: "displays"; layout: DesktopLayout }
      | { kind: "unicode_input"; unicodeInput: RemoteDesktopUnicodeInput }
      | { kind: "clipboard_text"; syncId: number; text: string },
  ) => void;
};
export interface DesktopCapture {
  readonly preciseScroll?: boolean;
  readonly locked?: boolean;
  readonly layout?: DesktopLayout;
  selectDisplay?(displayId: string): Promise<boolean>;
  readonly utf8?: boolean;
  readonly unicodeInput?: RemoteDesktopUnicodeInput;
  requestUnicodeAccess?(): Promise<boolean>;
  typeUnicode?(text: string, valid: () => boolean): Promise<boolean>;
  capture(settings: DesktopRate & { maxHeight: DesktopHeight }): void;
  tune?(rate: DesktopRate): void;
  clipboardSync?(syncId: number | null): Promise<boolean>;
  pause(): void;
  resync(): void;
  input(input: RemoteDesktopInput): Promise<boolean>;
  close(): void;
}
// Sharing requires a non-disruptive proof for the same account. Resuming
// requires a positive lock-state signal. Adapters opt in independently.
export interface RemoteDesktopAdapter {
  readonly platform: RemoteDesktopPlatform;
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
