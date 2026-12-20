import type { networkInterfaces } from "node:os";
import { serviceLogger } from "../common/logger.js";
import { networkFingerprint } from "../common/network-address.js";

const TICK_MS = 1_000;
const MISSED_BY_MS = 5_000;
const RECOVERY_WINDOW_MS = 12_000;
const NETWORK_CHANGE_COOLDOWN_MS = 5_000;
const NETWORK_SETTLE_MS = 400;
const NETWORK_RETRIES_MS = [1_000, 3_000];
const NETWORK_ERRORS = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EADDRNOTAVAIL",
]);

// The observer can suggest an earlier deadline. Only RelayConnection owns the socket and dial timer.
export class RelayRecovery {
  private timer?: NodeJS.Timeout;
  private lastTick = 0;
  private addresses?: string;
  private awaitingWakeSample = false;
  private window?: { until: number; retries: number; nextChange: number };

  constructor(
    private readonly now: () => number,
    private readonly interfaces?: typeof networkInterfaces,
  ) {}

  onDial(observe: (woke: boolean) => void): void {
    this.awaitingWakeSample = false;
    if (this.timer) return;
    this.lastTick = this.now();
    const timer = setInterval(() => {
      if (this.timer !== timer) return;
      const woke = this.consumeWake();
      this.lastTick = this.now();
      observe(woke);
    }, TICK_MS);
    timer.unref();
    this.timer = timer;
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.resetNetwork();
  }

  resetNetwork(): void {
    this.awaitingWakeSample = false;
    this.addresses = undefined;
    this.window = undefined;
  }

  private openWindow(now: number) {
    if (!this.window || now >= this.window.until) {
      this.window = { until: now + RECOVERY_WINDOW_MS, retries: 0, nextChange: now };
    }
    return this.window;
  }

  // A late heartbeat, reconnect timer or inbound frame may run before the first tick after sleep.
  // Consume the gap once, even when several old callbacks are ready in the same event-loop turn.
  consumeWake(): boolean {
    const now = this.now();
    const elapsedMs = now - this.lastTick;
    if (!this.timer || elapsedMs <= TICK_MS + MISSED_BY_MS) return false;
    this.lastTick = now;
    this.openWindow(now);
    serviceLogger.info({ elapsedMs }, "Relay clock gap detected");
    return true;
  }

  // Called only in WAITING_RECONNECT. An empty network never blocks the normal jittered retry.
  retryDelay(woke: boolean, error?: unknown): number | undefined {
    const now = this.now();
    const addresses = networkFingerprint(this.interfaces);
    const changed = addresses && this.addresses !== undefined && addresses !== this.addresses;
    if (addresses !== undefined) this.addresses = addresses;
    // The first interface read after sleep can fail. Retain the wake until a known sample
    // or the next dial, whichever comes first, without treating a read error as going offline.
    if (woke || this.awaitingWakeSample) {
      this.awaitingWakeSample = addresses === undefined;
      if (addresses) return 0;
    }

    if (changed) {
      const recovery = this.openWindow(now);
      if (now >= recovery.nextChange) {
        recovery.nextChange = now + NETWORK_CHANGE_COOLDOWN_MS;
        return NETWORK_SETTLE_MS;
      }
    }
    // DHCP can renew the same address, and a VPN can keep its address while DNS is still offline.
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (!this.window || now >= this.window.until || !code || !NETWORK_ERRORS.has(code)) return;
    const delay = NETWORK_RETRIES_MS[this.window.retries];
    if (delay !== undefined) this.window.retries++;
    return delay;
  }
}
