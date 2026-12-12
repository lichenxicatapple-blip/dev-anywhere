export interface SpeechAudioStream {
  send(chunk: Uint8Array): void;
  finish(): void;
  abort(): void;
}

type SpeechInputPipelineState =
  | "armed"
  | "opening"
  | "streaming"
  | "finishing"
  | "complete"
  | "cancelled";

interface SpeechInputPipelineOptions {
  preRollBytes: number;
  openStream: () => Promise<SpeechAudioStream>;
  onError: (error: unknown) => void;
}

interface SpeechInputPipelineSnapshot {
  state: SpeechInputPipelineState;
  preRollBytes: number;
  pendingBytes: number;
  speechEnded: boolean;
}

export class SpeechInputPipeline {
  private readonly options: SpeechInputPipelineOptions;
  private state: SpeechInputPipelineState = "armed";
  private preRoll: Uint8Array[] = [];
  private preRollBytes = 0;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private stream: SpeechAudioStream | null = null;
  private speechEnded = false;
  // The transport accepts a single attempt. Keep recording while it drains the previous one.
  private continuation: "speaking" | "ended" | null = null;

  constructor(options: SpeechInputPipelineOptions) {
    this.options = options;
  }

  pushFrame(frame: Uint8Array): void {
    if (this.state === "armed" || this.state === "complete") {
      if (this.continuation) this.appendPending(frame);
      else this.appendPreRoll(frame);
      return;
    }
    if (this.state === "opening") {
      this.appendPending(frame);
      return;
    }
    if (this.state === "streaming") {
      this.stream?.send(frame);
    }
  }

  speechStarted(): void {
    if (this.state === "opening") {
      // No stop was sent yet, so the buffered speech still belongs to this stream.
      this.speechEnded = false;
      return;
    }
    if (this.state === "complete") {
      this.continuation = "speaking";
      return;
    }
    if (this.state !== "armed") return;
    this.state = "opening";
    this.pending = this.preRoll.concat(this.pending);
    this.pendingBytes += this.preRollBytes;
    this.preRoll = [];
    this.preRollBytes = 0;

    void this.options
      .openStream()
      .then((stream) => {
        if (this.state === "cancelled") {
          stream.abort();
          return;
        }
        if (this.state !== "opening") {
          stream.abort();
          return;
        }
        this.stream = stream;
        for (const frame of this.pending) stream.send(frame);
        this.pending = [];
        this.pendingBytes = 0;
        if (this.speechEnded) {
          this.state = "finishing";
          stream.finish();
          this.state = "complete";
          return;
        }
        this.state = "streaming";
      })
      .catch((error: unknown) => {
        if (this.state === "cancelled") return;
        this.state = "complete";
        this.pending = [];
        this.pendingBytes = 0;
        this.options.onError(error);
      });
  }

  speechFinished(): void {
    if (this.continuation) this.continuation = "ended";
    if (this.state === "armed" || this.state === "complete" || this.state === "cancelled") return;
    this.speechEnded = true;
    if (this.state === "streaming") {
      this.state = "finishing";
      this.stream?.finish();
      this.state = "complete";
    }
  }

  cancel(): void {
    if (this.state === "cancelled") return;
    const shouldAbortStream = this.state !== "complete";
    this.state = "cancelled";
    this.continuation = null;
    this.preRoll = [];
    this.preRollBytes = 0;
    this.pending = [];
    this.pendingBytes = 0;
    if (shouldAbortStream) this.stream?.abort();
    this.stream = null;
  }

  rearm(): boolean {
    if (this.state !== "complete") return false;
    this.state = "armed";
    this.stream = null;
    this.speechEnded = false;
    const continuation = this.continuation;
    this.continuation = null;
    if (continuation) {
      this.speechStarted();
      if (continuation === "ended") this.speechFinished();
    }
    return true;
  }

  snapshot(): SpeechInputPipelineSnapshot {
    return {
      state: this.state,
      preRollBytes: this.preRollBytes,
      pendingBytes: this.pendingBytes,
      speechEnded: this.speechEnded,
    };
  }

  private appendPreRoll(frame: Uint8Array): void {
    const copy = frame.slice();
    this.preRoll.push(copy);
    this.preRollBytes += copy.byteLength;
    while (this.preRollBytes > this.options.preRollBytes && this.preRoll.length > 1) {
      const removed = this.preRoll.shift();
      this.preRollBytes -= removed?.byteLength ?? 0;
    }
  }

  private appendPending(frame: Uint8Array): void {
    const copy = frame.slice();
    this.pending.push(copy);
    this.pendingBytes += copy.byteLength;
  }
}
