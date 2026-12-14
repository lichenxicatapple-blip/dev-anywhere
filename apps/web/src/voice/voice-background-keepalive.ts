import { describeCurrentClientDevice } from "@/lib/client-device";

function isAppleMobile() {
  const { osName } = describeCurrentClientDevice();
  return (
    osName === "iPhone" || osName === "iPad" || /iPod/.test(globalThis.navigator?.userAgent ?? "")
  );
}

// Chrome Android needs a media file of at least five seconds for full audio focus.
// This is local PCM, independent of the captured stream and the model's replies.
function makeMediaLoop() {
  const rate = 8000;
  const dataSize = 8 * rate * 2;
  const wav = new DataView(new ArrayBuffer(44 + dataSize));
  function tag(offset: number, text: string) {
    for (let i = 0; i < text.length; i++) wav.setUint8(offset + i, text.charCodeAt(i));
  }
  tag(0, "RIFF");
  wav.setUint32(4, 36 + dataSize, true);
  tag(8, "WAVEfmt ");
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, rate, true);
  wav.setUint32(28, rate * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  tag(36, "data");
  wav.setUint32(40, dataSize, true);
  for (let i = 0; i < dataSize; i += 2) wav.setInt16(44 + i, i & 8 ? 1 : -1, true);
  return new Blob([wav.buffer], { type: "audio/wav" });
}

interface Actions {
  play(): void;
  pause(): void;
  stop(): void;
}

// WebKit and older Chromium versions only support some Media Session actions.
// Optional browser integrations must never prevent the microphone from starting.
function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export function startVoiceBackground(title: string, actions: Actions) {
  let audio: HTMLAudioElement | undefined;
  let url: string | undefined;
  let closed = false;
  let paused = false;
  const media = attempt(() => navigator.mediaSession);
  const installed: MediaSessionAction[] = [];

  function setTitle(name: string) {
    if (!media || closed || typeof MediaMetadata === "undefined") return;
    attempt(() => {
      media.metadata = new MediaMetadata({
        title: name.trim() || "实时语音",
        artist: "DEV Anywhere · 豆包语音",
      });
    });
  }
  function playLoop() {
    if (!audio || closed || paused) return;
    attempt(() => audio?.play())?.catch(() => undefined);
  }
  function sync() {
    if (paused) attempt(() => audio?.pause());
    else playLoop();
    if (media)
      attempt(() => {
        media.playbackState = paused ? "paused" : "playing";
      });
  }

  // A second audio element on iOS can change the play-and-record audio route.
  if (!isAppleMobile() && typeof URL.createObjectURL === "function") {
    attempt(() => {
      const element = document.createElement("audio");
      element.loop = true;
      element.setAttribute("playsinline", "");
      url = URL.createObjectURL(makeMediaLoop());
      element.src = url;
      audio = element;
    });
  }
  if (media) {
    setTitle(title);
    for (const action of ["play", "pause", "stop", "hangup"] as const) {
      const handler = actions[action === "hangup" ? "stop" : action];
      attempt(() => {
        media.setActionHandler(action as MediaSessionAction, () => {
          if (!closed) handler();
        });
        installed.push(action as MediaSessionAction);
      });
    }
  }
  sync();

  return {
    setTitle,
    setPaused(next: boolean) {
      if (closed || next === paused) return;
      paused = next;
      sync();
    },
    restore() {
      if (audio?.paused) playLoop();
    },
    close() {
      if (closed) return;
      closed = true;
      if (audio) {
        attempt(() => audio?.pause());
        audio.removeAttribute("src");
      }
      attempt(() => {
        if (url) URL.revokeObjectURL(url);
      });
      if (media) {
        for (const action of installed) attempt(() => media.setActionHandler(action, null));
        attempt(() => {
          media.playbackState = "none";
        });
        attempt(() => {
          media.metadata = null;
        });
      }
    },
  };
}
