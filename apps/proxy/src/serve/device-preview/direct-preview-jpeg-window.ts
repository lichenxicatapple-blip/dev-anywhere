import {
  DEVICE_PREVIEW_HTTP_FRAME_HEADER_BYTES,
  encodeDevicePreviewHttpFrame,
} from "@dev-anywhere/shared";

const MAX_IN_FLIGHT_FRAMES = 6;
const MAX_IN_FLIGHT_BYTES = 64 * 1024;
const MAX_FRAME_BYTES = 256 * 1024;
const ACK_TIMEOUT_MS = 3_000;
const SHORT_CREDIT_WAIT_MS = 16;
const LONG_CREDIT_WAIT_MS = 32;
const REPEATED_WAIT_INTERVAL_MS = 500;
const BYTE_PACING_DURATION_MS = 2_000;

/** The manager retains the latest capture while send() waits for display credit.
 * Frames that would individually occupy too much SCTP buffering go through Relay. */
export class DirectPreviewJpegWindow {
  private readonly outstanding: { sequence: number; bytes: number }[] = [];
  private resume?: () => void;
  private deadline?: NodeJS.Timeout;
  private closed = false;
  private lastCreditWaitAt = -Infinity;
  private paceUntil = 0;

  constructor(
    private readonly write: (bytes: Uint8Array) => Promise<void>,
    private readonly disconnect: () => void,
  ) {}

  shouldPaceJpegs(): boolean {
    return performance.now() < this.paceUntil;
  }

  async send(sequence: number, jpeg: Buffer): Promise<void> {
    if (this.closed || jpeg.byteLength > MAX_FRAME_BYTES) throw new Error("无法直传当前设备画面");
    const bytes = DEVICE_PREVIEW_HTTP_FRAME_HEADER_BYTES + jpeg.byteLength;
    // A larger single JPEG can proceed alone. Every multi-image flight must fit
    // the entire next record before writing any part of it to IPC.
    while (this.outstanding.length > 0 && this.inFlightBytes + bytes > MAX_IN_FLIGHT_BYTES) {
      await this.waitForCredit();
      if (this.closed) return;
    }
    this.outstanding.push({ sequence, bytes });
    if (!this.deadline) this.armDeadline();
    await this.write(encodeDevicePreviewHttpFrame(sequence, jpeg));
    if (
      !this.closed &&
      (this.outstanding.length >= MAX_IN_FLIGHT_FRAMES || this.inFlightBytes >= MAX_IN_FLIGHT_BYTES)
    ) {
      await this.waitForCredit();
    }
  }

  acknowledge(sequence: number): void {
    const index = this.outstanding.findIndex((frame) => frame.sequence === sequence);
    if (index < 0) return;
    this.outstanding.splice(0, index + 1);
    clearTimeout(this.deadline);
    this.deadline = undefined;
    if (this.outstanding.length) this.armDeadline();
    this.resume?.();
    this.resume = undefined;
  }

  close(): void {
    this.closed = true;
    this.paceUntil = 0;
    clearTimeout(this.deadline);
    this.deadline = undefined;
    this.outstanding.length = 0;
    this.resume?.();
    this.resume = undefined;
  }

  private get inFlightBytes(): number {
    return this.outstanding.reduce((total, frame) => total + frame.bytes, 0);
  }

  private waitForCredit(): Promise<void> {
    // The manager serializes writes per viewer and keeps the latest pending JPEG.
    const start = performance.now();
    return new Promise((resolve) => {
      this.resume = () => {
        const now = performance.now();
        const waited = now - start;
        if (!this.closed && waited >= SHORT_CREDIT_WAIT_MS) {
          // Smooth bursts after a long or repeated display-credit stall. Expiry lets
          // a recovered path return to its full requested frame rate.
          if (
            waited >= LONG_CREDIT_WAIT_MS ||
            now - this.lastCreditWaitAt <= REPEATED_WAIT_INTERVAL_MS
          ) {
            this.paceUntil = now + BYTE_PACING_DURATION_MS;
          }
          this.lastCreditWaitAt = now;
        }
        resolve();
      };
    });
  }

  private armDeadline(): void {
    this.deadline = setTimeout(() => {
      this.close();
      this.disconnect();
    }, ACK_TIMEOUT_MS);
    this.deadline.unref();
  }
}
