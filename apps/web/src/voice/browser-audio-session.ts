export interface VoiceAudioSessionLease {
  release(): void;
}

interface BrowserAudioSession {
  type: string;
}

function browserAudioSession(): BrowserAudioSession | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { audioSession?: BrowserAudioSession }).audioSession ?? null;
}

export class VoiceAudioSessionManager {
  private session: BrowserAudioSession | null = null;
  private baseline = "";
  private readonly leases = new Set<{ mode: "capture" | "playback" }>();

  constructor(private readonly getAudioSession = browserAudioSession) {}

  acquire(mode: "capture" | "playback"): VoiceAudioSessionLease {
    const session = this.session ?? this.getAudioSession();
    if (!session) return { release() {} };
    if (!this.session) {
      this.session = session;
      this.baseline = session.type;
    }
    const lease = { mode };
    this.leases.add(lease);
    const release = () => {
      if (!this.leases.delete(lease)) return;
      try {
        this.apply(session);
      } catch {
        // A browser may reject routing changes as it unloads the page.
      }
      if (!this.leases.size) this.session = null;
    };
    try {
      this.apply(session);
    } catch {
      release();
      throw new Error("浏览器无法切换语音音频模式");
    }
    return { release };
  }

  private apply(session: BrowserAudioSession): void {
    // Even a simultaneous settings preview must leave an active microphone in duplex mode.
    const target = [...this.leases].some((lease) => lease.mode === "capture")
      ? "play-and-record"
      : this.leases.size
        ? "playback"
        : this.baseline;
    if (session.type !== target) session.type = target;
    if (session.type !== target) throw new Error("Audio session unavailable");
  }
}

export const voiceAudioSession = new VoiceAudioSessionManager();
