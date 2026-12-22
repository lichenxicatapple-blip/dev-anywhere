import type { RemoteDesktopErrorCode, RemoteDesktopInput } from "@dev-anywhere/shared";

// Keep browser input, toolbar chords and paste on the same X11 keysyms.
// Only the native adapter translates Alt for Apple Screen Sharing.
export const desktopModifiers = {
  Meta: 0xffeb, // Super_L (Command)
  Control: 0xffe3,
  Alt: 0xffe9,
  Shift: 0xffe1,
} as const;

type Pointer = Extract<RemoteDesktopInput, { kind: "pointer" }>;
type Dispatch = (
  input: RemoteDesktopInput,
  reliable: boolean,
) => Promise<RemoteDesktopErrorCode | undefined>;

// Coalesce before assigning a wire sequence. Keep the last eight slots of
// the shared 32-request route available for releases under high relay RTT.
export class DesktopInputQueue {
  private buttons = 0;
  private pending = 0;
  private moving = false;
  private scrolling = 0;
  private latest?: Pointer;
  private wheel?: { point: Pointer; steps: number; until: number };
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
    return input.kind === "pointer" && !input.wheel && input.buttons === this.buttons;
  }

  send(input: RemoteDesktopInput): Promise<boolean> {
    if (this.retired || this.recovering) return Promise.resolve(false);
    let release = input.kind === "release" || (input.kind === "key" && !input.down);
    if (input.kind === "pointer") {
      const previous = this.buttons;
      this.buttons = input.buttons;
      release = !!(previous & ~input.buttons);
      if (previous === input.buttons) {
        if (input.wheel) {
          const steps = this.wheel?.point.wheel === input.wheel ? this.wheel.steps : 0;
          this.wheel = {
            point: input,
            steps: Math.min(4, steps + 1),
            until: performance.now() + 180,
          };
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
    if (scroll ? this.scrolling >= 3 : !this.latest || this.moving) return;
    const wait = (scroll ? this.nextWheel : this.nextMove) - now;
    if (wait > 0) {
      this.timer = setTimeout(() => this.pump(), Math.ceil(wait));
      return;
    }
    if (scroll) {
      this.nextWheel = now + 26;
      if (!--scroll.steps) this.wheel = undefined;
      ++this.scrolling;
      void this.submit(scroll.point, false, true).finally(() => {
        --this.scrolling;
        this.pump();
      });
      if (scroll.steps > 0 && this.scrolling < 3) this.pump();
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
