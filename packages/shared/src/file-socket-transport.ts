// Structural subset of ws. The file lane uses the same write and probe rules
// in both processes without adding a Node WebSocket dependency to the browser.
interface FileSocket {
  readonly bufferedAmount: number;
  readonly readyState: number;
  ping(payload: string, mask: boolean, callback: (error?: Error) => void): void;
  send(
    data: string | Uint8Array,
    options: { binary: boolean; compress: false },
    callback: (error?: Error) => void,
  ): void;
  on(event: "pong", callback: (payload: Buffer) => void): void;
  off(event: "pong", callback: (payload: Buffer) => void): void;
}

interface Options {
  side: "proxy" | "relay";
  failed: (reason: "send" | "ping" | "write-stalled" | "pong-timeout", code?: string) => void;
  answered: (rttMs: number) => void;
  dropped: (kind: "control" | "binary", count: number) => void;
}

interface Probe {
  payload: string;
  started: number;
  lastProgress: number;
  buffered: number;
  written: boolean;
  timer?: NodeJS.Timeout;
}

// Until this many additional bytes have reached the Proxy, no upload ACK is due.
export const RELAY_UPLOAD_ACK_BYTES = 256 * 1024;

const MAX_PROBE_MS = 30_000;
const WRITE_STALL_MS = 10_000;
const WAKE_GAP_MS = 5_000;

// Never put a URL from a handshake error or arbitrary peer text into the log.
export function fileSocketErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,48}$/.test(code) ? code : undefined;
}

/** Owns exactly one file socket. Disposing it also fences delayed write callbacks. */
export class FileSocketTransport {
  private disposed = false;
  private pending?: Probe;
  private lastRttMs?: number;
  private dropCount = 0;
  private nextDropLog = 0;

  constructor(
    private readonly socket: FileSocket,
    private readonly options: Options,
  ) {
    socket.on("pong", this.pong);
  }

  diagnostics() {
    return {
      bufferedAmount: this.socket.bufferedAmount,
      lastRttMs: this.lastRttMs,
      droppedFrames: this.dropCount,
    };
  }

  drop(kind: "control" | "binary"): void {
    this.dropCount++;
    const now = Date.now();
    if (now < this.nextDropLog) return;
    this.nextDropLog = now + 30_000;
    this.options.dropped(kind, this.dropCount);
  }

  send(data: string | Uint8Array, written?: (ok: boolean) => void): void {
    if (this.disposed) return written?.(false);
    if (this.socket.readyState !== 1) {
      this.options.failed("send");
      return written?.(false);
    }
    try {
      this.socket.send(data, { binary: typeof data !== "string", compress: false }, (error) => {
        if (error && !this.disposed) this.options.failed("send", fileSocketErrorCode(error));
        written?.(!error && !this.disposed);
      });
    } catch (error) {
      this.options.failed("send", fileSocketErrorCode(error));
      written?.(false);
    }
  }

  // Only progress tied to a transfer (e.g. a cumulative ACK) buys more time.
  // It never completes a challenge or refreshes the application's deadline.
  progress(): void {
    if (this.pending) this.pending.lastProgress = Date.now();
  }

  probe(): void {
    if (this.disposed || this.pending) return;
    const now = Date.now();
    const client = this.options.side === "proxy";
    const probe: Probe = {
      payload: `files-${this.options.side}-${crypto.randomUUID()}`,
      started: now,
      lastProgress: now,
      buffered: this.socket.bufferedAmount,
      written: false,
    };
    this.pending = probe;
    this.watch(probe);
    try {
      this.socket.ping(probe.payload, client, (error) => {
        if (this.pending !== probe) return;
        if (error) return this.options.failed("ping", fileSocketErrorCode(error));
        // ping can sit behind file bytes. Start the short RTT budget only now.
        probe.written = true;
        probe.lastProgress = Date.now();
        probe.buffered = this.socket.bufferedAmount;
        this.watch(probe);
      });
    } catch (error) {
      if (this.pending === probe) this.options.failed("ping", fileSocketErrorCode(error));
    }
  }

  private watch(probe: Probe): void {
    clearTimeout(probe.timer);
    const now = Date.now();
    const timeout = probe.written
      ? this.options.side === "proxy"
        ? 5_000
        : 3_000
      : WRITE_STALL_MS;
    const deadline = Math.min(probe.started + MAX_PROBE_MS, probe.lastProgress + timeout);
    const due = Math.min(deadline, now + 1_000);
    probe.timer = setTimeout(() => {
      if (this.pending !== probe) return;
      const at = Date.now();
      if (at - due > WAKE_GAP_MS || at < now) {
        // A pre-sleep deadline says nothing about the resumed connection.
        this.pending = undefined;
        this.probe();
        return;
      }
      const buffered = this.socket.bufferedAmount;
      if (buffered < probe.buffered) probe.lastProgress = at;
      probe.buffered = buffered;
      if (at - probe.started >= MAX_PROBE_MS || at - probe.lastProgress >= timeout) {
        this.options.failed(probe.written ? "pong-timeout" : "write-stalled");
        return;
      }
      this.watch(probe);
    }, due - now).unref();
  }

  private readonly pong = (payload: Buffer) => {
    const probe = this.pending;
    if (!probe || payload.toString() !== probe.payload) return;
    clearTimeout(probe.timer);
    this.pending = undefined;
    this.lastRttMs = Date.now() - probe.started;
    this.options.answered(this.lastRttMs);
  };

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.pending?.timer);
    this.pending = undefined;
    this.socket.off("pong", this.pong);
  }
}
