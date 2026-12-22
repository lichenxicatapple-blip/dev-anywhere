import type { RemoteDesktopErrorCode, RemoteDesktopInput } from "@dev-anywhere/shared";

// Keep browser input, toolbar chords and paste on the same X11 keysyms.
// Only the native adapter translates Alt for Apple Screen Sharing.
export const desktopModifiers = {
  Meta: 0xffeb, // Super_L (Command)
  Control: 0xffe3,
  Alt: 0xffe9,
  Shift: 0xffe1,
} as const;

const WHEEL_STEP_PX = 24;
const WHEEL_LINE_PX = 32;
const WHEEL_PAGE_PX = 400;
const WHEEL_IDLE_MS = 180;
const WHEEL_MIN_START_PX = 4;
const WHEEL_MAX_PACKET = 24;
const WHEEL_MAX_QUEUED = 48;

function normalizeWheelDelta(delta: number, mode: number) {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  if (mode === 1) return delta * WHEEL_LINE_PX;
  if (mode === 2) return delta * WHEEL_PAGE_PX;
  return delta;
}

function clampWheel(value: number, limit: number) {
  return Math.max(-limit, Math.min(limit, value));
}

// Preserve sub-step trackpad remainders while converting full mouse notches
// and fast flicks into proportional RFB wheel ticks without dropping events.
export class DesktopWheelAccumulator {
  private accX = 0;
  private accY = 0;
  private dirX = 0;
  private dirY = 0;
  private lastAt = -Infinity;

  reset() {
    this.accX = 0;
    this.accY = 0;
    this.dirX = 0;
    this.dirY = 0;
    this.lastAt = -Infinity;
  }

  private consumeAxis(acc: number, dir: number, delta: number, fresh: boolean) {
    if (!delta) return { steps: 0, rest: acc, dir };
    const nextDir = Math.sign(delta);
    const startFresh = fresh || (dir !== 0 && nextDir !== dir);
    let next = startFresh ? delta : acc + delta;
    let steps = Math.trunc(next / WHEEL_STEP_PX);
    if (steps !== 0) {
      next -= steps * WHEEL_STEP_PX;
      steps = clampWheel(steps, WHEEL_MAX_PACKET);
      return { steps, rest: next, dir: nextDir };
    }
    if (startFresh && Math.abs(delta) >= WHEEL_MIN_START_PX) {
      return { steps: nextDir, rest: 0, dir: nextDir };
    }
    return { steps: 0, rest: next, dir: nextDir };
  }

  consume(
    deltaX: number,
    deltaY: number,
    deltaMode: number,
    now = performance.now(),
  ): { wheel?: number; wheelX?: number } {
    const dx = normalizeWheelDelta(deltaX, deltaMode);
    const dy = normalizeWheelDelta(deltaY, deltaMode);
    if (!dx && !dy) return {};
    const fresh = now - this.lastAt > WHEEL_IDLE_MS;
    this.lastAt = now;
    if (fresh) {
      this.accX = 0;
      this.accY = 0;
      this.dirX = 0;
      this.dirY = 0;
    }
    const y = this.consumeAxis(this.accY, this.dirY, dy, fresh);
    const x = this.consumeAxis(this.accX, this.dirX, dx, fresh);
    this.accY = y.rest;
    this.dirY = y.dir;
    this.accX = x.rest;
    this.dirX = x.dir;
    return {
      ...(y.steps ? { wheel: y.steps } : {}),
      ...(x.steps ? { wheelX: x.steps } : {}),
    };
  }
}

type Pointer = Extract<RemoteDesktopInput, { kind: "pointer" }>;
type Dispatch = (
  input: RemoteDesktopInput,
  reliable: boolean,
) => Promise<RemoteDesktopErrorCode | undefined>;

function mergeAxis(queued: number, incoming: number | undefined) {
  if (!incoming) return queued;
  if (queued && Math.sign(queued) !== Math.sign(incoming)) {
    return clampWheel(incoming, WHEEL_MAX_QUEUED);
  }
  return clampWheel(queued + incoming, WHEEL_MAX_QUEUED);
}

// Coalesce before assigning a wire sequence. Keep the last eight slots of
// the shared 32-request route available for releases under high relay RTT.
export class DesktopInputQueue {
  private buttons = 0;
  private pending = 0;
  private moving = false;
  private scrolling = 0;
  private latest?: Pointer;
  private wheel?: { point: Pointer; wheel: number; wheelX: number; until: number };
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
    private readonly multiWheel = false,
  ) {}

  private clearMotion() {
    clearTimeout(this.timer);
    this.timer = this.latest = this.wheel = undefined;
  }

  close() {
    this.retired = true;
    this.clearMotion();
  }

  isMove(input: RemoteDesktopInput) {
    return (
      input.kind === "pointer" && !input.wheel && !input.wheelX && input.buttons === this.buttons
    );
  }

  send(input: RemoteDesktopInput): Promise<boolean> {
    if (this.retired || this.recovering) return Promise.resolve(false);
    let release = input.kind === "release" || (input.kind === "key" && !input.down);
    if (input.kind === "pointer") {
      const previous = this.buttons;
      this.buttons = input.buttons;
      release = !!(previous & ~input.buttons);
      if (previous === input.buttons) {
        if (input.wheel || input.wheelX) {
          const base: Pointer = {
            kind: "pointer",
            x: input.x,
            y: input.y,
            buttons: input.buttons,
          };
          if (this.multiWheel) {
            this.wheel = {
              point: base,
              wheel: mergeAxis(this.wheel?.wheel ?? 0, input.wheel),
              wheelX: mergeAxis(this.wheel?.wheelX ?? 0, input.wheelX),
              until: performance.now() + 180,
            };
          } else {
            if (!input.wheel) return Promise.resolve(true);
            const sign = Math.sign(input.wheel);
            const add = Math.min(4, Math.abs(input.wheel));
            const prev =
              this.wheel && Math.sign(this.wheel.wheel) === sign ? Math.abs(this.wheel.wheel) : 0;
            this.wheel = {
              point: base,
              wheel: sign * Math.min(4, prev + add),
              wheelX: 0,
              until: performance.now() + 180,
            };
          }
          this.latest = undefined;
        } else {
          this.latest = input;
        }
        this.pump();
        return Promise.resolve(true);
      }
    }
    this.clearMotion();
    if (input.kind === "release") {
      this.buttons = 0;
      ++this.revision;
    }
    return this.submit(input, release, false);
  }

  private pump() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.retired || this.recovering || this.pending >= 24) return;
    const now = performance.now();
    if (this.wheel && now >= this.wheel.until) this.wheel = undefined;
    const scroll = this.wheel;
    const maxScrolling = this.multiWheel ? 4 : 3;
    if (scroll ? this.scrolling >= maxScrolling : !this.latest || this.moving) return;
    const wait = (scroll ? this.nextWheel : this.nextMove) - now;
    if (wait > 0) {
      this.timer = setTimeout(() => this.pump(), Math.ceil(wait));
      return;
    }
    if (scroll) {
      let packet: Pointer;
      if (this.multiWheel) {
        this.nextWheel = now + 16;
        const sendY = clampWheel(scroll.wheel, WHEEL_MAX_PACKET);
        const sendX = clampWheel(scroll.wheelX, WHEEL_MAX_PACKET);
        scroll.wheel -= sendY;
        scroll.wheelX -= sendX;
        if (!scroll.wheel && !scroll.wheelX) this.wheel = undefined;
        packet = {
          ...scroll.point,
          ...(sendY ? { wheel: sendY } : {}),
          ...(sendX ? { wheelX: sendX } : {}),
        };
      } else {
        this.nextWheel = now + 26;
        const step = Math.sign(scroll.wheel);
        scroll.wheel -= step;
        if (!scroll.wheel) this.wheel = undefined;
        packet = { ...scroll.point, wheel: step };
      }
      ++this.scrolling;
      void this.submit(packet, false, true).finally(() => {
        --this.scrolling;
        this.pump();
      });
      if (this.wheel && this.scrolling < maxScrolling) this.pump();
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

  private async submit(input: RemoteDesktopInput, release: boolean, motion: boolean) {
    const revision = this.revision;
    const now = performance.now();
    while (this.recent.length && now - this.recent[0] >= 1000) this.recent.shift();
    let error: RemoteDesktopErrorCode | undefined;
    if (this.pending >= (release ? 31 : 24) || this.recent.length >= (release ? 118 : 104)) {
      error = "rate_limited";
    } else {
      ++this.pending;
      this.recent.push(now);
      try {
        error = await this.dispatch(input, false);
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
