import type { VoiceSpeechFrame } from "./speech-capture";
import { profileForSession } from "./speaker-profile";

export const SPEAKER_PHRASE = "你好，接下来请听我的声音，和我一起完成今天的工作。";
export type SpeakerState =
  | "off"
  | "loading"
  | "initializing"
  | "retrying"
  | "failed"
  | "enrolling"
  | "too-short"
  | "locked"
  | "unmatched";

type Options = {
  url: string;
  state: (state: SpeakerState) => void;
  cue: (success: boolean) => Promise<void>;
  checking: (active: boolean) => void;
  final: (text: string) => void;
  interrupted: () => void;
  failed: () => void;
};
const PRE_ROLL = 16;
const MAX_FRAMES = 500;
function concat(frames: VoiceSpeechFrame[]) {
  const bytes = new Uint8Array(frames.reduce((n, f) => n + f.pcm.byteLength, 0));
  let offset = 0;
  for (const { pcm } of frames) {
    bytes.set(pcm, offset);
    offset += pcm.byteLength;
  }
  return bytes;
}

// One realtime session per active pilot. Only VAD-confirmed speech and its
// short pre-roll leave the browser. A registration never becomes a chat turn.
export class SpeakerLock {
  private readonly profile = profileForSession();
  private sample?: Uint8Array;
  private saved = false;
  private ws?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private resultTimer?: ReturnType<typeof setTimeout>;
  private retry = 0;
  private active = false;
  private connected = false;
  private listening = false;
  private disposed = false;
  private speaking = false;
  private frames: VoiceSpeechFrame[] = [];
  private awaiting = false;
  private answered = false;
  private pending = 0;
  private generation = 0;
  constructor(private readonly options: Options) {}
  async load() {
    const sample = await this.profile.load();
    if (this.disposed) return;
    this.sample = sample;
    this.saved = Boolean(sample);
  }
  get hasSample() {
    return Boolean(this.sample);
  }
  get ready() {
    return this.connected;
  }
  resume() {
    if (this.disposed) return;
    this.active = true;
    this.retry = 0;
    if (!this.sample) {
      this.listening = true;
      this.options.state("enrolling");
      return;
    }
    if (this.connected) {
      this.listening = true;
      this.options.state("locked");
      return;
    }
    this.connect();
  }
  pause() {
    this.active = false;
    this.listening = false;
    this.frames = [];
    this.generation++;
    clearTimeout(this.resultTimer);
    this.options.checking(false);
    // Do not allow a late result from an interrupted turn to enter an approval.
    if (this.pending || this.speaking || !this.connected) this.disconnect();
    this.speaking = false;
    this.awaiting = false;
    this.pending = 0;
  }
  suspend() {
    this.pause();
    this.disconnect();
  }
  dispose() {
    this.disposed = true;
    this.pause();
    this.disconnect();
    this.sample?.fill(0);
    this.sample = undefined;
  }
  private disconnect() {
    clearTimeout(this.timer);
    this.connected = false;
    const ws = this.ws;
    this.ws = undefined;
    ws?.close();
  }
  private failed(permanent = false) {
    // Discard an incomplete command before releasing the submission timer.
    if (this.active && (this.speaking || this.pending)) this.options.interrupted();
    this.generation++;
    this.disconnect();
    this.frames = [];
    this.speaking = false;
    this.listening = false;
    clearTimeout(this.resultTimer);
    this.awaiting = false;
    this.pending = 0;
    if (!this.active) return;
    this.options.checking(false);
    if (!permanent && this.retry < 2) {
      this.options.state("retrying");
      this.timer = setTimeout(() => this.connect(), 1000 * ++this.retry);
      return;
    }
    this.options.state("failed");
    this.options.failed();
  }
  private connect() {
    if (!this.active || this.ws || !this.sample) return;
    this.options.state(this.retry ? "retrying" : "initializing");
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.options.url);
    } catch {
      this.failed();
      return;
    }
    this.ws = ws;
    this.timer = setTimeout(() => this.failed(), 30000);
    ws.onopen = () => {
      if (this.ws === ws && this.sample) ws.send(this.sample.slice().buffer);
    };
    ws.onclose = ws.onerror = () => {
      if (this.ws === ws) this.failed();
    };
    ws.onmessage = ({ data }) => {
      if (this.ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg?.type === "error") {
        if (msg.code === "phrase") {
          this.disconnect();
          this.sample?.fill(0);
          this.sample = undefined;
          this.saved = false;
          this.retry = 0;
          this.prompt(false);
          return;
        }
        this.failed(msg.code === "origin" || msg.code === "config");
        return;
      }
      if (msg?.type === "ready" && !this.connected) {
        clearTimeout(this.timer);
        this.connected = true;
        this.retry = 0;
        if (!this.saved && this.sample) {
          void this.profile.save(this.sample);
          this.saved = true;
        }
        this.prompt(true);
        return;
      }
      if (!this.active || !this.listening || !this.connected || !this.awaiting) return;
      if (msg?.type === "final" && typeof msg.text === "string" && msg.text.trim()) {
        this.options.state("locked");
        this.options.final(msg.text);
      } else if (msg?.type === "ignored") {
        this.options.state("unmatched");
      } else return;
      // Smart turn can split a single local speech segment into several items.
      // Keep accepting later items even after the first transcript is ready.
      if (this.pending > 0) this.pending--;
      else if (this.speaking) this.answered = true;
      if (!this.speaking && !this.pending) this.settle();
    };
  }
  private settle() {
    this.pending = 0;
    this.options.checking(false);
  }
  private prompt(success: boolean) {
    const generation = ++this.generation;
    this.listening = false;
    this.options.state(success ? "locked" : "too-short");
    void this.options
      .cue(success)
      .catch(() => {})
      .then(() => {
        if (this.active && generation === this.generation) this.listening = true;
      });
  }
  frame(frame: VoiceSpeechFrame) {
    if (!this.listening) return;
    this.frames.push(frame);
    if (!this.speaking) {
      if (this.frames.length > PRE_ROLL) this.frames.shift();
    } else if (this.connected && this.frames.length >= 5) this.flush();
    else if (!this.connected && this.frames.length >= MAX_FRAMES) this.end();
  }
  start() {
    if (!this.listening || this.speaking) return;
    this.speaking = true;
    if (this.connected) {
      this.options.state("locked");
      clearTimeout(this.resultTimer);
      this.answered = false;
      this.awaiting = true;
      this.options.checking(true);
      this.flush();
    }
  }
  end() {
    if (!this.speaking) return;
    this.speaking = false;
    if (!this.connected) {
      const frames = this.frames;
      this.frames = [];
      if (frames.length < 150 || frames.filter((f) => f.speechProbability > 0.5).length < 90) {
        this.prompt(false);
        return;
      }
      this.sample = concat(frames);
      this.listening = false;
      this.connect();
      return;
    }
    this.flush(true);
    if (!this.ws || !this.connected) return;
    if (!this.answered) this.pending++;
    this.ws.send("end");
    if (!this.pending) this.settle();
    // A segment may be ignored entirely. In that case unblock the previous
    // draft only after the server has had time to classify the trailing frames.
    this.resultTimer = setTimeout(() => {
      this.awaiting = false;
      this.settle();
    }, 6000);
  }
  private flush(tail = false) {
    if (!this.frames.length) return;
    if (this.ws?.readyState !== WebSocket.OPEN || this.ws.bufferedAmount > 256000) {
      this.failed();
      return;
    }
    // Keep the provider cadence uniform, including pre-roll.
    while (this.frames.length >= 5 || (tail && this.frames.length)) {
      this.ws.send(concat(this.frames.splice(0, 5)).buffer);
    }
  }
}
