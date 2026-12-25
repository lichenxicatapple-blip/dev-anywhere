import { DEVICE_PREVIEW_FRAME_MAX_BYTES, RemoteDesktopDisplaysSchema } from "@dev-anywhere/shared";
import { DesktopError, type DesktopLayout } from "./adapter.js";

export type Header = {
  code?: unknown;
  preciseScroll?: unknown;
  displays?: unknown;
  activeDisplayId?: unknown;
  reason?: unknown;
  type: string;
  consoleUUID?: string;
  bytes: number;
  generator: number;
  generation: number;
  locked: boolean;
  edge: number;
  syncId: number;
  serial: number;
  ok: boolean;
  utf8: boolean;
  keyframe: boolean;
  durationMs: number;
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
};
export function readLayout(header: Header): DesktopLayout | undefined {
  const { displays, activeDisplayId, sourceWidth, sourceHeight } = header;
  const layout = RemoteDesktopDisplaysSchema.safeParse({ displays, activeDisplayId });
  if (
    !layout.success ||
    ![sourceWidth, sourceHeight].every((n) => Number.isInteger(n) && n >= 2 && n <= 65535) ||
    sourceWidth * sourceHeight > 36_000_000
  )
    return;
  const active = layout.data.displays.find((d) => d.id === activeDisplayId);
  if (active && (active.width !== sourceWidth || active.height !== sourceHeight)) return;
  return { ...layout.data, sourceWidth, sourceHeight };
}
export class NativeReader {
  private line = Buffer.alloc(0);
  private header?: Header;
  private body: Buffer = Buffer.alloc(0);
  private offset = 0;
  push(chunk: Buffer, handle: (header: Header, body: Buffer) => void) {
    while (chunk.byteLength) {
      if (!this.header) {
        const i = chunk.indexOf(10);
        const n = i < 0 ? chunk.length : i;
        if (this.line.length + n > 4096) throw new DesktopError("protocol");
        this.line = Buffer.concat([this.line, chunk.subarray(0, n)]);
        if (i < 0) return;
        const header = JSON.parse(this.line.toString()) as Header;
        this.line = Buffer.alloc(0);
        if (
          !Number.isInteger(header.bytes) ||
          header.bytes < 0 ||
          header.bytes > DEVICE_PREVIEW_FRAME_MAX_BYTES
        )
          throw new DesktopError("protocol");
        this.header = header;
        this.body = Buffer.allocUnsafe(header.bytes);
        this.offset = 0;
        chunk = chunk.subarray(i + 1);
      }
      const n = chunk.copy(this.body, this.offset);
      this.offset += n;
      chunk = chunk.subarray(n);
      if (this.offset === this.body.length) {
        const header = this.header;
        this.header = undefined;
        handle(header, this.body);
      }
    }
  }
}
