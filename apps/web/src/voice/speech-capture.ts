import { createPcmFramer, type VoiceSpeechFrame } from "./pcm-capture";

export type VoiceSpeechSource = { kind: "microphone" } | { kind: "fixture"; url: string };

export interface VoiceSpeechCapture {
  source: VoiceSpeechSource["kind"];
  processor: "worklet" | "script";
  start(): void;
  setPaused(paused: boolean): void;
  resumeContext(): Promise<void>;
  microphoneUnavailable(): boolean;
  recoverMicrophone(): Promise<void>;
  stop(): void;
}

interface CaptureOptions {
  source?: VoiceSpeechSource;
  signal?: AbortSignal;
  onFrame(frame: VoiceSpeechFrame): void;
  onEnded(): void;
}

export function resolveVoiceSpeechSource(
  search = window.location.search,
  fixtureEnabled = import.meta.env.DEV || import.meta.env.VITE_DEV_ANYWHERE_VOICE_FIXTURE === "1",
): VoiceSpeechSource {
  if (fixtureEnabled && new URLSearchParams(search).get("voice-fixture") === "default") {
    return { kind: "fixture", url: "/__dev_anywhere_debug/voice-fixture" };
  }
  return { kind: "microphone" };
}

const PROCESSOR = "voice-pilot-pcm";
async function createWorklet(context: AudioContext): Promise<AudioWorkletNode | null> {
  if (!context.audioWorklet || typeof AudioWorkletNode === "undefined") return null;
  const source = `
    const framer = ${createPcmFramer.toString()};
    class VoiceProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.silence = new Float32Array(128);
        this.port.onmessage = ({data: generation}) => {
          this.push = generation === null ? null : framer(sampleRate, frame =>
            this.port.postMessage({generation, frame}, [frame.pcm.buffer]));
        };
      }
      process(inputs) {
        if (this.push) this.push(inputs[0]?.[0] ?? this.silence);
        return true;
      }
    }
    registerProcessor("${PROCESSOR}", VoiceProcessor);
  `;
  let url: string | undefined;
  try {
    url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    await context.audioWorklet.addModule(url);
    return new AudioWorkletNode(context, PROCESSOR, {
      channelCount: 1,
      channelCountMode: "explicit",
    });
  } catch {
    // Old WebKit and restrictive CSPs can advertise worklets but reject a blob module.
    return null;
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}

function captureContext() {
  try {
    return new AudioContext({ sampleRate: 16000 });
  } catch {
    return new AudioContext();
  }
}

// Called directly in the activating click. Start the device and resume the context before
// the first await, but do not feed a single sample (including fixture samples) until ready.
export async function createSpeechCapture({
  source = resolveVoiceSpeechSource(),
  onFrame,
  onEnded,
  signal,
}: CaptureOptions): Promise<VoiceSpeechCapture> {
  function checkAborted() {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  checkAborted();
  const context = captureContext();
  let stream: MediaStream | undefined;
  let input: AudioNode | undefined;
  let fixture: AudioBufferSourceNode | undefined;
  let worklet: AudioWorkletNode | null = null;
  let fallback: ScriptProcessorNode | undefined;
  let started = false;
  let paused = false;
  let stopped = false;
  let generation = 0;
  let replacing: Promise<void> | undefined;

  function releaseMicrophone(device: MediaStream | undefined) {
    for (const track of device?.getTracks() ?? []) {
      track.removeEventListener("ended", onEnded);
      track.removeEventListener("mute", onEnded);
      track.stop();
    }
  }

  function microphoneUnavailable() {
    if (source.kind !== "microphone") return false;
    const tracks = stream?.getTracks();
    return !tracks?.length || tracks.some((track) => track.readyState === "ended" || track.muted);
  }

  async function resumeContext() {
    // Safari also reports "interrupted", which older DOM typings omit.
    if (context.state !== "running" && context.state !== "closed") await context.resume();
    if (context.state !== "running") throw new Error("录音无法恢复");
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener("abort", stop);
    releaseMicrophone(stream);
    if (worklet) {
      worklet.port.onmessage = null;
      worklet.port.close();
      worklet.disconnect();
    }
    if (fallback) {
      fallback.onaudioprocess = null;
      fallback.disconnect();
    }
    input?.disconnect();
    if (context.state !== "closed") void context.close().catch(() => undefined);
  }

  function runProcessor() {
    // A stale postMessage must not cross a quick pause/resume boundary.
    ++generation;
    worklet?.port.postMessage(paused ? null : generation);
    if (fallback) {
      const push = createPcmFramer(context.sampleRate, onFrame);
      fallback.onaudioprocess = paused
        ? null
        : (event) => push(event.inputBuffer.getChannelData(0));
    }
  }

  async function openMicrophone() {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("请在支持麦克风的安全连接中开启实时语音");
    let device: MediaStream;
    try {
      device = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          sampleRate: 16000,
        },
      });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "OverconstrainedError")) throw error;
      checkAborted();
      device = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    try {
      checkAborted();
      // Do not replace a device that recovered while the permission prompt was open.
      if (stopped || (stream && !microphoneUnavailable())) {
        releaseMicrophone(device);
        return;
      }
      const tracks = device.getTracks();
      if (!tracks.length || tracks.some((track) => track.readyState === "ended"))
        throw new Error("麦克风已断开");
      const next = context.createMediaStreamSource(device);
      for (const track of tracks) {
        track.enabled = !paused;
        track.addEventListener("ended", onEnded);
        track.addEventListener("mute", onEnded);
      }
      // Keep the existing PCM processor and destination. Only the input is new.
      const processor = worklet ?? fallback;
      if (processor) next.connect(processor);
      input?.disconnect();
      releaseMicrophone(stream);
      stream = device;
      input = next;
      if (started) runProcessor();
    } catch (error) {
      releaseMicrophone(device);
      throw error;
    }
  }

  async function prepareInput() {
    if (source.kind === "microphone") return openMicrophone();
    const response = await fetch(source.url, { signal });
    if (!response.ok) throw new Error("测试录音读取失败");
    const audio = await context.decodeAudioData(await response.arrayBuffer());
    if (stopped) return;
    fixture = context.createBufferSource();
    fixture.buffer = audio;
    input = fixture;
  }

  signal?.addEventListener("abort", stop, { once: true });
  try {
    await Promise.all([prepareInput(), context.state === "running" ? undefined : context.resume()]);
    checkAborted();
    worklet = await createWorklet(context);
    if (stopped) {
      worklet?.port.close();
      checkAborted();
    }
    if (worklet) {
      worklet.port.onmessage = ({ data }) => {
        if (started && !paused && !stopped && generation === data.generation) onFrame(data.frame);
      };
    } else {
      fallback = context.createScriptProcessor(512, 1, 1);
    }
    // The processor output is silent. Connecting it keeps the graph rendering on Safari.
    const processor = worklet ?? fallback!;
    input!.connect(processor);
    processor.connect(context.destination);
    return {
      source: source.kind,
      processor: worklet ? "worklet" : "script",
      start() {
        if (started || stopped) return;
        started = true;
        runProcessor();
        fixture?.start();
      },
      setPaused(next) {
        if (stopped || next === paused) return;
        paused = next;
        for (const track of stream?.getTracks() ?? []) track.enabled = !paused;
        if (started) runProcessor();
      },
      resumeContext,
      microphoneUnavailable,
      recoverMicrophone() {
        if (stopped || !microphoneUnavailable()) return Promise.resolve();
        replacing ??= openMicrophone().finally(() => {
          replacing = undefined;
        });
        return replacing;
      },
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}
