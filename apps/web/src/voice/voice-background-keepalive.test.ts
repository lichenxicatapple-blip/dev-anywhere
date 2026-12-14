import { afterEach, describe, expect, it, vi } from "vitest";
import { startVoiceBackground } from "./voice-background-keepalive";

function setup(userAgent = "Android Chrome", platform = "") {
  const handlers = new Map<string, (() => void) | null>();
  const mediaSession = {
    metadata: null,
    playbackState: "none",
    setActionHandler: vi.fn((action: string, handler: (() => void) | null) => {
      handlers.set(action, handler);
    }),
  };
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  const revoke = vi.fn();
  const create = vi.fn((_blob: Blob) => "blob:local-voice");
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  vi.stubGlobal("navigator", { userAgent, platform, maxTouchPoints: 5, mediaSession });
  vi.stubGlobal(
    "MediaMetadata",
    class {
      constructor(data: MediaMetadataInit) {
        Object.assign(this, data);
      }
    },
  );
  const actions = { play: vi.fn(), pause: vi.fn(), stop: vi.fn() };
  return { play, pause, revoke, create, mediaSession, handlers, actions };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("voice media controls", () => {
  it("starts a local mono PCM loop in the entry gesture, maps lock screen actions, and releases all resources", async () => {
    const { play, pause, revoke, create, mediaSession, handlers, actions } = setup();
    const background = startVoiceBackground("重连任务", actions);
    expect(play).toHaveBeenCalledOnce();
    const audio = play.mock.contexts[0] as HTMLAudioElement;
    expect(audio.loop).toBe(true);
    expect(audio.hasAttribute("playsinline")).toBe(true);
    expect(audio.getAttribute("src")).toBe("blob:local-voice");
    const blob = create.mock.calls[0][0];
    expect(blob.type).toBe("audio/wav");
    const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    });
    const header = new DataView(buffer);
    expect(new TextDecoder().decode(buffer.slice(0, 4))).toBe("RIFF");
    expect(header.getUint32(4, true)).toBe(buffer.byteLength - 8);
    expect(header.getUint16(22, true)).toBe(1);
    expect(header.getUint16(34, true)).toBe(16);
    expect(header.getUint32(40, true)).toBe(buffer.byteLength - 44);
    const samples = new Int16Array(buffer, 44);
    expect(samples.length / header.getUint32(24, true)).toBeGreaterThanOrEqual(5);
    expect(new Set(samples)).toEqual(new Set([-1, 1]));
    expect(mediaSession.metadata).toMatchObject({
      title: "重连任务",
      artist: "DEV Anywhere · 豆包语音",
    });
    expect(mediaSession.playbackState).toBe("playing");
    handlers.get("pause")?.();
    expect(actions.pause).toHaveBeenCalledOnce();
    background.setPaused(true);
    background.setPaused(true);
    background.restore();
    expect(pause).toHaveBeenCalledOnce();
    expect(mediaSession.playbackState).toBe("paused");
    handlers.get("play")?.();
    expect(actions.play).toHaveBeenCalledOnce();
    background.setPaused(false);
    expect(play).toHaveBeenCalledTimes(2);
    expect(mediaSession.playbackState).toBe("playing");
    background.setTitle("新标题");
    expect(mediaSession.metadata).toMatchObject({ title: "新标题" });
    const stale = handlers.get("stop");
    stale?.();
    handlers.get("hangup")?.();
    expect(actions.stop).toHaveBeenCalledTimes(2);
    background.close();
    background.close();
    stale?.();
    expect(actions.stop).toHaveBeenCalledTimes(2);
    expect(mediaSession.playbackState).toBe("none");
    expect(mediaSession.metadata).toBeNull();
    expect([...handlers.values()]).toEqual([null, null, null, null]);
    expect(pause).toHaveBeenCalledTimes(2);
    expect(audio.hasAttribute("src")).toBe(false);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:local-voice");
  });

  it.each([
    ["iPhone OS 18_0 AppleWebKit", "iPhone"],
    ["iPad AppleWebKit", "iPad"],
    ["Macintosh; Intel Mac OS X AppleWebKit", "MacIntel"],
  ])("never introduces a second audio route on %s", (agent, platform) => {
    const { play, create, mediaSession, actions } = setup(agent, platform);
    const background = startVoiceBackground("", actions);
    expect(mediaSession.metadata).toMatchObject({ title: "实时语音" });
    background.setPaused(true);
    background.setPaused(false);
    background.close();
    expect(create).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  it("survives unsupported actions and rejected autoplay", async () => {
    const { play, actions, handlers, mediaSession } = setup();
    play.mockRejectedValue(new Error("gesture needed"));
    mediaSession.setActionHandler.mockImplementation((action, handler) => {
      if (action === "hangup" || action === "pause") throw new Error("unsupported");
      handlers.set(action, handler);
    });
    const background = startVoiceBackground("任务", actions);
    handlers.get("stop")?.();
    expect(actions.stop).toHaveBeenCalledOnce();
    background.restore();
    await Promise.resolve();
    background.close();
    expect([...handlers.values()]).toEqual([null, null]);
  });

  it("is safe without any optional media API", () => {
    vi.stubGlobal("navigator", { userAgent: "iPhone" });
    const background = startVoiceBackground("", { play: vi.fn(), pause: vi.fn(), stop: vi.fn() });
    background.setPaused(true);
    background.restore();
    background.close();
  });
});
