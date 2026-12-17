import {
  DEVICE_PREVIEW_FRAME_MAX_BYTES,
  DEVICE_PREVIEW_HTTP_FRAME_HEADER_BYTES,
  encodeDevicePreviewHttpFrame,
} from "@dev-anywhere/shared";

const MAX_FRAMES = 4;
const MAX_WINDOW_BYTES = 512 * 1024;
const MIN_WINDOW_BYTES = 128 * 1024;
const ACK_TIMEOUT_MS = 3_000;

/** One window per media socket. Only metadata survives each IPC write. The
 * manager holds the latest waiting JPEG and caps the total number of viewers. */
export class DirectPreviewJpegWindow {
  private readonly outstanding: { sequence: number; bytes: number; sentAt: number }[] = [];
  private wake?: () => void;
  private deadline?: NodeJS.Timeout;
  private closed = false;
  private frameLimit = MAX_FRAMES;
  private byteLimit = MAX_WINDOW_BYTES;
  private lastAckAt?: number;
  private bytesPerMs?: number;
  private sentBytes = 0;
  private receivedBytes = 0;

  constructor(
    private readonly write: (bytes: Uint8Array) => Promise<void>,
    private readonly disconnect: () => void,
  ) {}

  canSend(length: number, onCredit?: () => void): boolean {
    if (this.closed) return false;
    const bytes = this.outstanding.reduce((total, frame) => total + frame.bytes, 0);
    const next = DEVICE_PREVIEW_HTTP_FRAME_HEADER_BYTES + length;
    // Let two ordinary frames teach us the new rate after a change of scene,
    // even if the last scene was tiny. A very large JPEG still travels alone.
    const limit = Math.min(MAX_WINDOW_BYTES, Math.max(this.byteLimit, 2 * next));
    const ready = !bytes || (this.outstanding.length < this.frameLimit && bytes + next <= limit);
    if (ready || onCredit) this.wake = ready ? undefined : onCredit;
    return ready;
  }

  async send(sequence: number, jpeg: Buffer): Promise<void> {
    if (jpeg.byteLength > DEVICE_PREVIEW_FRAME_MAX_BYTES || !this.canSend(jpeg.byteLength)) {
      throw new Error("无法直传当前设备画面");
    }
    const record = encodeDevicePreviewHttpFrame(sequence, jpeg);
    this.sentBytes += record.byteLength;
    this.outstanding.push({ sequence, bytes: record.byteLength, sentAt: performance.now() });
    if (!this.deadline) this.armDeadline();
    await this.write(record);
  }

  acknowledge(sequence: number): boolean {
    const index = this.outstanding.findIndex((frame) => frame.sequence === sequence);
    if (index < 0) return false;
    const painted = this.outstanding.splice(0, index + 1);
    const now = performance.now();
    // Use consecutive paint ACKs under load, excluding idle gaps. Estimate the
    // bandwidth-delay product plus one frame, bounded even on a burst of ACKs.
    if (this.lastAckAt !== undefined && this.lastAckAt >= painted[0]!.sentAt) {
      const bytes = painted.reduce((total, frame) => total + frame.bytes, 0);
      const rate = bytes / Math.max(1, now - this.lastAckAt);
      this.bytesPerMs = this.bytesPerMs === undefined ? rate : 0.75 * this.bytesPerMs + 0.25 * rate;
      const mean = bytes / painted.length;
      const target = this.bytesPerMs * (now - painted[index]!.sentAt) + mean;
      this.frameLimit = Math.min(MAX_FRAMES, Math.max(2, Math.ceil(target / mean)));
      this.byteLimit = Math.min(
        MAX_WINDOW_BYTES,
        Math.max(MIN_WINDOW_BYTES, this.frameLimit * mean),
      );
    }
    this.lastAckAt = now;
    clearTimeout(this.deadline);
    this.deadline = undefined;
    if (this.outstanding.length) this.armDeadline();
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
    return true;
  }

  // Partial reception can keep a large frame alive, but only a paint frees credit.
  noteProgress(receivedBytes: number): void {
    if (receivedBytes <= this.receivedBytes || receivedBytes > this.sentBytes) return;
    this.receivedBytes = receivedBytes;
    this.deadline?.refresh();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.deadline);
    this.deadline = undefined;
    this.outstanding.length = 0;
    this.wake = undefined;
  }

  private armDeadline(): void {
    this.deadline = setTimeout(() => {
      this.close();
      this.disconnect();
    }, ACK_TIMEOUT_MS);
    this.deadline.unref();
  }
}
