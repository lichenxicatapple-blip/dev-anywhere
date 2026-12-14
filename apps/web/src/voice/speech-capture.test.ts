import { afterEach, describe, expect, it, vi } from "vitest";
import { createSpeechCapture, resolveVoiceSpeechSource } from "./speech-capture";

function setup() {
  const track = Object.assign(new EventTarget(), {
    readyState: "live",
    muted: false,
    enabled: true,
    stop: vi.fn(),
  });
  const stream = { getTracks: () => [track] };
  const getUserMedia = vi.fn().mockResolvedValue(stream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  const input = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn() };
  const processor = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    onaudioprocess: null as null | ((event: unknown) => void),
  };
  const context = {
    sampleRate: 16000,
    state: "suspended",
    resume: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    destination: {},
    createMediaStreamSource: vi.fn(() => input),
    createBufferSource: vi.fn(() => input),
    decodeAudioData: vi.fn().mockResolvedValue({}),
    createScriptProcessor: vi.fn(() => processor),
    audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
  };
  vi.stubGlobal(
    "AudioContext",
    class {
      constructor() {
        return context;
      }
    },
  );
  const options = { onFrame: vi.fn(), onEnded: vi.fn() };
  const render = (length: number) =>
    processor.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(length).fill(0.25) },
    });
  return { options, context, getUserMedia, stream, track, render, input, processor };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("duplex microphone", () => {
  it("requests capture synchronously, frames fallback samples and pauses without reacquiring", async () => {
    const { options, context, getUserMedia, track, render, processor } = setup();
    const pending = createSpeechCapture(options);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        sampleRate: 16000,
      },
    });
    expect(context.resume).toHaveBeenCalledOnce();
    const device = await pending;
    render(320);
    expect(options.onFrame).not.toHaveBeenCalled();
    device.start();
    render(512);
    expect(options.onFrame).toHaveBeenCalledWith({
      pcm: expect.any(Uint8Array),
      activityLevel: 0.25,
    });
    device.setPaused(true);
    expect(track.enabled).toBe(false);
    render(512);
    device.setPaused(false);
    expect(track.enabled).toBe(true);
    render(128);
    expect(options.onFrame).toHaveBeenCalledOnce();
    render(192);
    expect(options.onFrame).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
    track.dispatchEvent(new Event("ended"));
    expect(options.onEnded).toHaveBeenCalledOnce();
    device.stop();
    device.stop();
    expect(processor.disconnect).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("uses a blob worklet, revokes the URL and discards queued messages across resume", async () => {
    const { context, options } = setup();
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: vi.fn() };
    vi.stubGlobal(
      "AudioWorkletNode",
      class {
        port = port;
        connect() {}
        disconnect() {}
      },
    );
    const revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: () => "blob:pcm", revokeObjectURL: revoke });
    const capture = await createSpeechCapture(options);
    expect(context.audioWorklet.addModule).toHaveBeenCalledWith("blob:pcm");
    expect(revoke).toHaveBeenCalledWith("blob:pcm");
    expect(context.createScriptProcessor).not.toHaveBeenCalled();
    capture.start();
    const frame = { pcm: new Uint8Array(640), activityLevel: 0 };
    port.onmessage({ data: { generation: 1, frame } });
    capture.setPaused(true);
    capture.setPaused(false);
    port.onmessage({ data: { generation: 1, frame } });
    port.onmessage({ data: { generation: 3, frame } });
    expect(options.onFrame.mock.calls).toEqual([[frame], [frame]]);
    capture.stop();
    expect(port.close).toHaveBeenCalledOnce();
  });

  it("falls back without reopening the device if the browser refuses a worklet URL", async () => {
    const { options, getUserMedia, render } = setup();
    vi.stubGlobal("AudioWorkletNode", class {});
    vi.stubGlobal("URL", {
      createObjectURL() {
        throw new Error("Blocked");
      },
    });
    const capture = await createSpeechCapture(options);
    expect(capture.processor).toBe("script");
    capture.start();
    render(320);
    expect(options.onFrame.mock.calls[0][0].pcm.byteLength).toBe(640);
    expect(getUserMedia).toHaveBeenCalledOnce();
    capture.stop();
  });

  it("releases a stream granted after the user already ended the session", async () => {
    const { options, context, getUserMedia, stream, track } = setup();
    const controller = new AbortController();
    let grant!: (value: unknown) => void;
    getUserMedia.mockReturnValueOnce(
      new Promise((resolve) => {
        grant = resolve;
      }),
    );
    const pending = createSpeechCapture({ ...options, signal: controller.signal });
    controller.abort();
    grant(stream);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("cleans up when device access fails", async () => {
    const { options, context, getUserMedia } = setup();
    getUserMedia.mockRejectedValueOnce(new Error("denied"));
    await expect(createSpeechCapture(options)).rejects.toThrow("denied");
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("only starts the opt-in fixture after readiness and never requests the microphone", async () => {
    const { options, getUserMedia, input } = setup();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(2) }),
    );
    const source = resolveVoiceSpeechSource("?voice-fixture=default", true);
    const device = await createSpeechCapture({ ...options, source });
    expect(resolveVoiceSpeechSource("?voice-fixture=default", false)).toEqual({
      kind: "microphone",
    });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(input.start).not.toHaveBeenCalled();
    device.start();
    device.start();
    expect(input.start).toHaveBeenCalledOnce();
    device.stop();
  });
});
describe("interrupted microphone recovery", () => {
  it.each(["muted", "ended"])(
    "replaces a %s input without recreating the processor, even with two foreground events",
    async (kind) => {
      const { getUserMedia, options, track, context, input, processor, render } = setup();
      const device = await createSpeechCapture(options);
      device.start();
      context.state = "interrupted";
      context.resume.mockImplementationOnce(async () => {
        context.state = "running";
      });
      await device.resumeContext();
      expect(context.resume).toHaveBeenCalledTimes(2);
      await device.resumeContext();
      expect(context.resume).toHaveBeenCalledTimes(2);
      await device.recoverMicrophone();
      expect(getUserMedia).toHaveBeenCalledOnce();
      if (kind === "ended") track.readyState = "ended";
      else track.muted = true;
      expect(device.microphoneUnavailable()).toBe(true);
      const next = Object.assign(new EventTarget(), {
        enabled: true,
        muted: false,
        readyState: "live",
        stop: vi.fn(),
      });
      const nextInput = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn() };
      context.createMediaStreamSource.mockReturnValueOnce(nextInput);
      getUserMedia.mockResolvedValueOnce({ getTracks: () => [next] });
      const first = device.recoverMicrophone();
      const second = device.recoverMicrophone();
      await Promise.all([first, second]);
      expect(device.microphoneUnavailable()).toBe(false);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(nextInput.connect).toHaveBeenCalledWith(processor);
      expect(input.disconnect).toHaveBeenCalledOnce();
      expect(processor.disconnect).not.toHaveBeenCalled();
      expect(track.stop).toHaveBeenCalledOnce();
      track.dispatchEvent(new Event("ended"));
      expect(options.onEnded).not.toHaveBeenCalled();
      render(320);
      expect(options.onFrame).toHaveBeenCalledOnce();
      device.setPaused(true);
      expect(next.enabled).toBe(false);
      device.stop();
      expect(next.stop).toHaveBeenCalledOnce();
      expect(nextInput.disconnect).toHaveBeenCalledOnce();
    },
  );

  it("recognizes a stream whose input track was removed entirely", async () => {
    const { getUserMedia, options, stream } = setup();
    const capture = await createSpeechCapture(options);
    stream.getTracks = () => [];
    expect(capture.microphoneUnavailable()).toBe(true);
    const replacement = Object.assign(new EventTarget(), {
      stop: vi.fn(),
      readyState: "live",
      muted: false,
    });
    getUserMedia.mockResolvedValueOnce({ getTracks: () => [replacement] });
    await capture.recoverMicrophone();
    expect(capture.microphoneUnavailable()).toBe(false);
    capture.stop();
    expect(replacement.stop).toHaveBeenCalledOnce();
  });

  it("keeps a device that recovers while the replacement is being requested", async () => {
    const { getUserMedia, options, track, input } = setup();
    const capture = await createSpeechCapture(options);
    track.muted = true;
    const stale = { stop: vi.fn(), removeEventListener: vi.fn() };
    getUserMedia.mockResolvedValueOnce({ getTracks: () => [stale] });
    const replacing = capture.recoverMicrophone();
    track.muted = false;
    await replacing;
    expect(stale.stop).toHaveBeenCalledOnce();
    expect(input.disconnect).not.toHaveBeenCalled();
    capture.stop();
  });

  it("does not leak a replacement granted after the owner closed", async () => {
    const { getUserMedia, options, track, context } = setup();
    const controller = new AbortController();
    const device = await createSpeechCapture({ ...options, signal: controller.signal });
    const next = Object.assign(new EventTarget(), { stop: vi.fn() });
    getUserMedia.mockResolvedValueOnce({ getTracks: () => [next] });
    track.muted = true;
    const pending = device.recoverMicrophone();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(next.stop).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.createMediaStreamSource).toHaveBeenCalledOnce();
  });

  it("preserves the relaxed constraints fallback on both start and replacement", async () => {
    const { getUserMedia, options, track } = setup();
    const unsupported = new DOMException("hardware", "OverconstrainedError");
    getUserMedia.mockRejectedValueOnce(unsupported);
    const device = await createSpeechCapture(options);
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: true });
    track.readyState = "ended";
    getUserMedia.mockRejectedValueOnce(unsupported).mockResolvedValueOnce({
      getTracks: () => [Object.assign(new EventTarget(), { stop: vi.fn() })],
    });
    await device.recoverMicrophone();
    expect(getUserMedia).toHaveBeenCalledTimes(4);
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: true });
    device.stop();
  });
});
