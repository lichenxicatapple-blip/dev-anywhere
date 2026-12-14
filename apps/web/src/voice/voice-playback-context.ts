type AudioContextFactory = () => AudioContext;

function createBrowserAudioContext(): AudioContext {
  return new AudioContext();
}

export class VoicePlaybackContextManager {
  private context: AudioContext | null = null;

  constructor(private readonly createContext: AudioContextFactory = createBrowserAudioContext) {}

  get(): AudioContext {
    if (!this.context || this.context.state === "closed") this.context = this.createContext();
    return this.context;
  }

  async prepare(): Promise<AudioContext> {
    const context = this.get();
    if (context.state !== "running" && context.state !== "closed") {
      await context.resume();
    }
    if (context.state !== "running") {
      throw new Error("浏览器未允许播放实时语音");
    }
    return context;
  }
}

export const voicePlaybackContext = new VoicePlaybackContextManager();
