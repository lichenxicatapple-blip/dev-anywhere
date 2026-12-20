import { FileSocketTransport } from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import { WebSocket } from "ws";

const IDLE_PROBE_MS = 5_000;

/** One generation of /proxy-files. Only work owed by the Proxy arms the watchdog. */
export class FileSocket {
  readonly transport: FileSocketTransport;
  private readonly waiting = new Set<string>();
  private timer?: NodeJS.Timeout;
  private lastProgress = 0;
  private lastProbe = -Infinity;
  private retired = false;

  constructor(
    readonly socket: WebSocket,
    readonly generation: number,
    private readonly proxyId: string,
    private readonly logger: Logger,
    failed: (reason: string, code?: string) => void,
  ) {
    this.transport = new FileSocketTransport(socket, {
      side: "relay",
      failed,
      answered: (rttMs) => {
        this.lastProgress = Date.now();
        logger.debug(
          { proxyId, generation, rttMs, bufferedAmount: socket.bufferedAmount },
          "File channel pong",
        );
      },
      dropped: (kind, count) =>
        logger.warn({ proxyId, generation, kind, count }, "Invalid file channel frames dropped"),
    });
  }

  get open(): boolean {
    return !this.retired && this.socket.readyState === WebSocket.OPEN;
  }

  progress(): void {
    this.lastProgress = Date.now();
    this.transport.progress();
  }

  expectReply(id: string): void {
    if (this.retired) return;
    this.waiting.add(id);
    if (!this.timer) this.watch(IDLE_PROBE_MS);
  }

  stopWaiting(id: string): void {
    this.waiting.delete(id);
    if (!this.waiting.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private watch(delay: number): void {
    this.timer = setTimeout(() => {
      const remaining = this.lastProgress + IDLE_PROBE_MS - Date.now();
      if (remaining <= 0) this.probe("upstream-idle");
      if (this.waiting.size)
        this.watch(remaining > 0 ? Math.min(remaining, IDLE_PROBE_MS) : IDLE_PROBE_MS);
    }, delay).unref();
  }

  probe(reason: "replacement-request" | "upstream-idle"): void {
    const now = Date.now();
    if (this.retired || now - this.lastProbe < 1_000) return;
    this.lastProbe = now;
    this.logger.info(
      {
        proxyId: this.proxyId,
        generation: this.generation,
        reason,
        waiting: this.waiting.size,
        bufferedAmount: this.socket.bufferedAmount,
      },
      "Checking file channel",
    );
    this.transport.probe();
  }

  dispose(): void {
    this.retired = true;
    clearTimeout(this.timer);
    this.waiting.clear();
    this.transport.dispose();
  }
}
