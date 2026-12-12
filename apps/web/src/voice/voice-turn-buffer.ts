interface VoiceTurnBufferSnapshot {
  draft: string;
  partial: string;
  hasDraft: boolean;
}

type VoiceTurnTimer = ReturnType<typeof setTimeout>;
type VoiceTurnSetTimeout = (handler: () => void, timeoutMs: number) => VoiceTurnTimer;
type VoiceTurnClearTimeout = (timer: VoiceTurnTimer) => void;

interface VoiceTurnBufferOptions {
  idleTimeoutMs: number;
  onTurnReady: (text: string) => void;
  setTimeoutFn?: VoiceTurnSetTimeout;
  clearTimeoutFn?: VoiceTurnClearTimeout;
}

export class VoiceTurnBuffer {
  private readonly idleTimeoutMs: number;
  private readonly onTurnReady: (text: string) => void;
  private readonly setTimeoutFn: VoiceTurnSetTimeout;
  private readonly clearTimeoutFn: VoiceTurnClearTimeout;
  private finalSegments: string[] = [];
  private partialText = "";
  private idleTimer: VoiceTurnTimer | null = null;
  private recognizing = false;
  private checkingSpeaker = false;
  private lastVoiceFrameAt = 0;

  constructor(options: VoiceTurnBufferOptions) {
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.onTurnReady = options.onTurnReady;
    this.setTimeoutFn =
      options.setTimeoutFn ?? ((handler, timeoutMs) => setTimeout(handler, timeoutMs));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((timer) => clearTimeout(timer));
  }

  noteVoiceFrame(): void {
    if (this.idleTimer !== null) this.lastVoiceFrameAt = Date.now();
  }

  setCheckingSpeaker(checking: boolean): void {
    if (checking === this.checkingSpeaker) return;
    this.checkingSpeaker = checking;
    if (checking) this.clearIdleTimer();
    else if (this.finalSegments.length) this.restartIdleTimer();
  }

  startRecognition(): void {
    this.recognizing = true;
    this.clearIdleTimer();
  }

  finishRecognition(): void {
    // Lock in a partial-only result before the next attempt can overwrite it.
    if (this.partialText) this.finalSegments.push(this.partialText);
    this.partialText = "";
    this.recognizing = false;
    if (this.finalSegments.length) this.restartIdleTimer();
  }

  appendPartial(text: string): void {
    const trimmed = text.trim();
    this.partialText = trimmed;
    if (trimmed) {
      this.restartIdleTimer();
      return;
    }
    if (this.finalSegments.length === 0) {
      this.clearIdleTimer();
    }
  }

  appendFinal(text: string): void {
    const trimmed = text.trim();
    this.partialText = "";
    if (!trimmed) {
      this.clearIdleTimer();
      return;
    }
    this.finalSegments.push(trimmed);
    this.restartIdleTimer();
  }

  cancel(): void {
    this.checkingSpeaker = false;
    this.recognizing = false;
    this.finalSegments = [];
    this.partialText = "";
    this.clearIdleTimer();
  }

  flushNow(): boolean {
    this.recognizing = false;
    this.clearIdleTimer();
    return this.emitIfReady();
  }

  dispose(): void {
    this.cancel();
  }

  getSnapshot(): VoiceTurnBufferSnapshot {
    return {
      draft: this.finalSegments.join("\n"),
      partial: this.partialText,
      hasDraft: this.finalSegments.length > 0,
    };
  }

  private restartIdleTimer(): void {
    this.clearIdleTimer();
    if (this.recognizing || this.checkingSpeaker) return;
    this.lastVoiceFrameAt = 0;
    this.idleTimer = this.setTimeoutFn(() => {
      // VAD needs 200 ms to confirm speech. Do not submit between the first
      // voiced frame of a continuation and its speech-start event.
      const remaining = this.lastVoiceFrameAt + 250 - Date.now();
      if (this.lastVoiceFrameAt && remaining > 0) {
        this.idleTimer = this.setTimeoutFn(() => this.emitIfReady(), remaining);
        return;
      }
      this.emitIfReady();
    }, this.idleTimeoutMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === null) return;
    this.clearTimeoutFn(this.idleTimer);
    this.idleTimer = null;
  }

  private emitIfReady(): boolean {
    this.clearIdleTimer();
    const segments = [...this.finalSegments];
    if (this.partialText) segments.push(this.partialText);
    const text = segments.join("\n").trim();
    this.finalSegments = [];
    this.partialText = "";
    if (!text) return false;
    this.onTurnReady(text);
    return true;
  }
}
