import {
  DESKTOP_SCROLL_LIMIT,
  type RemoteDesktopErrorCode,
  type RemoteDesktopInput,
} from "@dev-anywhere/shared";

// Keep browser input, toolbar chords and paste on the same X11 keysyms.
// Only the native adapter translates Alt for Apple Screen Sharing.
export const desktopModifiers = {
  Meta: 0xffeb, // Super_L (Command)
  Control: 0xffe3,
  Alt: 0xffe9,
  Shift: 0xffe1,
} as const;

const PIXELS_PER_STEP = 14;
const WHEEL_IDLE_MS = 180;
const WHEEL_MAX_PACKET = 24;
const WHEEL_TTL_MS = 200;
const SLOW_NOTCH_MS = 50;
const NORMAL_PENDING_LIMIT = 24;
const NORMAL_RATE_LIMIT = 104;

type Pointer = Extract<RemoteDesktopInput, { kind: "pointer" }>;
type Point = Pick<Pointer, "x" | "y" | "buttons">;

// Only the lease queue can emit wire scroll packets, before a sequence is
// assigned, on both the direct and relay paths.
export type WheelSample = {
  dx: number;
  dy: number;
  mode?: number;
  modifiers?: number;
  start?: boolean;
};
type WheelIntent = { kind: "wheel" } & Point & WheelSample;
export type DesktopInputIntent = Exclude<RemoteDesktopInput, { kind: "scroll" }> | WheelIntent;
type Dispatch = (
  input: RemoteDesktopInput,
  reliable: boolean,
  canRelay?: () => boolean,
) => Promise<RemoteDesktopErrorCode | undefined>;

class WheelAxis {
  private rest = 0;
  private dir = 0;
  private lastAt = -Infinity;

  consume(delta: number, mode: number, now: number, precise: boolean) {
    if (!Number.isFinite(delta) || !delta) return 0;
    const gap = now - this.lastAt;
    const dir = Math.sign(delta);
    const fresh = gap > WHEEL_IDLE_MS || dir !== this.dir;
    if (fresh) this.rest = 0;
    this.lastAt = now;
    this.dir = dir;

    // Resolve line/page deltas once. Only the RFB pointer fallback needs notch rounding.
    if (precise || mode === 1 || mode === 2) {
      const distance = delta * (mode === 1 ? 32 : mode === 2 ? 400 : 1) + this.rest;
      if (!Number.isFinite(distance)) return 0;
      const step = precise ? 1 : 24;
      const count = Math.trunc(distance / step);
      this.rest = distance - count * step;
      if (!precise && !count && fresh && Math.abs(distance) >= 4) {
        this.rest = 0;
        return dir;
      }
      return count;
    }

    // Preserve individual slow 10–13px notches without amplifying every
    // sample of a high-frequency gesture. Round ties away from zero.
    if (
      !fresh &&
      gap >= SLOW_NOTCH_MS &&
      Math.abs(delta) >= 10 &&
      Math.abs(delta) < PIXELS_PER_STEP
    )
      return dir;
    const distance = this.rest + delta;
    const count = Math.sign(distance) * Math.round(Math.abs(distance) / PIXELS_PER_STEP);
    this.rest = distance - count * PIXELS_PER_STEP;
    return count;
  }
}

export class DesktopWheelAccumulator {
  private x = new WheelAxis();
  private y = new WheelAxis();
  private mode = 0;

  constructor(private readonly precise = false) {}

  reset() {
    this.x = new WheelAxis();
    this.y = new WheelAxis();
  }

  consume(dx: number, dy: number, mode: number, now = performance.now()) {
    if (mode !== this.mode) this.reset();
    this.mode = mode;
    const wheel = this.y.consume(dy, mode, now, this.precise);
    const wheelX = this.x.consume(dx, mode, now, this.precise);
    return { ...(wheel ? { wheel } : {}), ...(wheelX ? { wheelX } : {}) };
  }
}

// Store one deadline per sample, not per pixel. Displacing or splitting a
// pending sample never extends its lifetime, and each axis reverses alone.
class WheelTail {
  private readonly samples: { count: number; until: number }[] = [];
  private total = 0;
  private sign = 0;

  add(units: number, direction: number, until: number, cap: number) {
    if (Number.isFinite(direction) && direction && Math.sign(direction) !== this.sign) {
      this.samples.length = this.total = 0;
      this.sign = Math.sign(direction);
    }
    if (!units) return;
    const count = Math.min(cap, Math.abs(units));
    const excess = this.total + count - cap;
    if (excess > 0) this.take(excess);
    this.samples.push({ count, until });
    this.total += count;
  }

  deadline(now: number) {
    while (this.samples.length && this.samples[0]!.until <= now)
      this.total -= this.samples.shift()!.count;
    return this.samples[0]?.until ?? Infinity;
  }

  take(limit: number) {
    const count = Math.min(this.total, limit);
    let remaining = count;
    while (remaining > 0) {
      const sample = this.samples[0]!;
      const part = Math.min(sample.count, remaining);
      remaining -= part;
      sample.count -= part;
      if (!sample.count) this.samples.shift();
    }
    this.total -= count;
    return count ? this.sign * count : 0;
  }
}

function movedAway(a: Point, b: Point) {
  return Math.abs(a.x - b.x) > 0.05 || Math.abs(a.y - b.y) > 0.05;
}

// Coalesce before assigning a wire sequence. Keep the last eight slots of
// the shared 32-request route available for releases under high relay RTT.
export class DesktopInputQueue {
  private buttons = 0;
  private pending = 0;
  private moving = false;
  private scrolling = 0;
  private latest?: Pointer;
  private lastSent?: Point;
  private wheel?: {
    anchor: Point;
    point: Point;
    modifiers: number;
    mode: number;
    accumulator: DesktopWheelAccumulator;
    precise: boolean;
    x: WheelTail;
    y: WheelTail;
  };
  private nextMove = 0;
  private nextWheel = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private retired = false;
  private recovering = false;
  private revision = 0;
  private recent: number[] = [];

  constructor(
    private readonly dispatch: Dispatch,
    private readonly failed: (code: RemoteDesktopErrorCode) => void,
    private readonly wheelMode: "batch" | "pixel" = "batch",
  ) {}

  private clearMotion() {
    clearTimeout(this.timer);
    this.timer = this.latest = this.wheel = undefined;
  }

  close() {
    this.retired = true;
    this.clearMotion();
  }

  isMove(input: DesktopInputIntent) {
    return (
      input.kind === "pointer" && !input.wheel && !input.wheelX && input.buttons === this.buttons
    );
  }

  send(input: DesktopInputIntent): Promise<boolean> {
    if (this.retired || this.recovering) return Promise.resolve(false);
    if (input.kind === "pointer" || input.kind === "wheel") {
      const { x, y, buttons } = input;
      const previous = this.buttons;
      const changed = previous !== buttons;
      const released = !!(previous & ~buttons);
      if (changed || (this.wheel && movedAway(this.wheel.anchor, input))) this.clearMotion();
      // A mouse-up at a new position isn't a drag event on macOS. Send
      // the endpoint in sequence with the old mask, using only normal slots.
      const last = this.lastSent;
      if (released && last?.buttons === previous && (last.x !== x || last.y !== y)) {
        void this.submit({ kind: "pointer", x, y, buttons: previous }, false, true);
      }
      this.buttons = buttons;
      // Never expire, merge or replay a button transition as part of a scroll.
      const edge = changed
        ? this.submit({ kind: "pointer", x, y, buttons }, released, false)
        : undefined;
      if (input.kind === "wheel" || input.wheel || input.wheelX) {
        this.enqueueWheel(input);
      } else if (!changed) {
        this.latest = input;
      }
      this.pump();
      return edge ?? Promise.resolve(true);
    }
    this.clearMotion();
    if (input.kind === "release") {
      this.buttons = 0;
      this.lastSent = undefined;
      ++this.revision;
    }
    return this.submit(
      input,
      input.kind === "release" || (input.kind === "key" && !input.down),
      false,
    );
  }

  private enqueueWheel(input: Pointer | WheelIntent) {
    const { x, y, buttons } = input;
    const point = { x, y, buttons };
    const sample = input.kind === "wheel" ? input : undefined;
    const precise = !!sample && this.wheelMode === "pixel";
    const modifiers = sample?.modifiers ?? 0;
    const mode = sample?.mode ?? 0;
    if (
      !this.wheel ||
      sample?.start ||
      precise !== this.wheel.precise ||
      modifiers !== this.wheel.modifiers ||
      mode !== this.wheel.mode
    ) {
      this.wheel = {
        anchor: point,
        point,
        modifiers,
        mode,
        precise,
        accumulator: new DesktopWheelAccumulator(precise),
        x: new WheelTail(),
        y: new WheelTail(),
      };
    }
    const w = this.wheel;
    const now = performance.now();
    const { wheel = 0, wheelX = 0 } =
      input.kind === "wheel" ? w.accumulator.consume(input.dx, input.dy, mode, now) : input;
    const until = now + WHEEL_TTL_MS;
    const cap = 3 * (precise ? DESKTOP_SCROLL_LIMIT : WHEEL_MAX_PACKET);
    w.y.add(wheel, sample?.dy ?? wheel, until, cap);
    w.x.add(wheelX, sample?.dx ?? wheelX, until, cap);
    if (wheel || wheelX) {
      w.point = point;
      this.latest = undefined;
    }
  }

  private pruneRateWindow(now: number) {
    while (this.recent.length && now - this.recent[0]! >= 1000) this.recent.shift();
  }

  private pump() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.retired || this.recovering || this.pending >= NORMAL_PENDING_LIMIT) return;
    const now = performance.now();
    const w = this.wheel;
    const until = w ? Math.min(w.x.deadline(now), w.y.deadline(now)) : Infinity;
    const scroll = until !== Infinity;
    const maxScrolling = 8;
    if (scroll ? this.scrolling >= maxScrolling : !this.latest || this.moving) return;
    this.pruneRateWindow(now);
    const nextSlot = this.recent.length >= NORMAL_RATE_LIMIT ? this.recent[0]! + 1000 : now;
    const wait = Math.max(nextSlot, scroll ? this.nextWheel : this.nextMove) - now;
    if (wait > 0) {
      this.timer = setTimeout(() => this.pump(), Math.ceil(wait));
      return;
    }
    if (w && scroll) {
      this.nextWheel = now + 16;
      const limit = w.precise ? DESKTOP_SCROLL_LIMIT : WHEEL_MAX_PACKET;
      const wheel = w.y.take(limit);
      const wheelX = w.x.take(limit);
      const packet: RemoteDesktopInput = w.precise
        ? {
            kind: "scroll",
            ...w.point,
            dx: wheelX,
            dy: wheel,
          }
        : {
            kind: "pointer",
            ...w.point,
            ...(wheel ? { wheel } : {}),
            ...(wheelX ? { wheelX } : {}),
          };
      ++this.scrolling;
      // Already sequenced input keeps its original target and order on a
      // prompt fallback. Never start a second lifetime at the route switch.
      const canRelay = () => !this.retired && !this.recovering && performance.now() < until;
      void this.submit(packet, false, true, canRelay).finally(() => {
        --this.scrolling;
        this.pump();
      });
      if (this.scrolling < maxScrolling) this.pump();
    } else if (this.latest) {
      const point = this.latest;
      this.latest = undefined;
      this.nextMove = now + 16;
      this.moving = true;
      void this.submit(point, false, true).finally(() => {
        this.moving = false;
        this.pump();
      });
    }
  }

  private async submit(
    input: RemoteDesktopInput,
    release: boolean,
    motion: boolean,
    canRelay?: () => boolean,
  ) {
    const revision = this.revision;
    const now = performance.now();
    this.pruneRateWindow(now);
    let error: RemoteDesktopErrorCode | undefined;
    if (
      this.pending >= (release ? 31 : NORMAL_PENDING_LIMIT) ||
      this.recent.length >= (release ? 118 : NORMAL_RATE_LIMIT)
    ) {
      error = "rate_limited";
    } else {
      ++this.pending;
      this.recent.push(now);
      if (input.kind === "pointer" || input.kind === "scroll") this.lastSent = input;
      try {
        error = canRelay
          ? await this.dispatch(input, false, canRelay)
          : await this.dispatch(input, false);
      } catch {
        error = "input_failed";
      } finally {
        --this.pending;
      }
    }
    if (this.retired) return false;
    if (!this.recovering && revision === this.revision && error) {
      if (release) {
        this.recovering = true;
        this.buttons = 0;
        this.lastSent = undefined;
        this.clearMotion();
      }
      if (!motion && input.kind !== "release") this.failed(error);
    }
    // Wait for every older ACK (including direct -> WS fallback) before
    // sending one reliable all-up. Never jump the queue with a higher seq.
    if (this.recovering && !this.pending) {
      await this.dispatch({ kind: "release" }, true).catch(() => {});
      this.recovering = false;
    } else if (!motion) this.pump();
    return !this.retired && revision === this.revision && !error;
  }
}
