import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SPEECH_GAIN, int16PcmToFloat32, PcmStreamPlayer } from "./pcm-stream-player";

describe("int16PcmToFloat32", () => {
  it("converts little-endian PCM into normalized float samples", () => {
    const source = new Int16Array([-32768, 0, 16384, 32767]);
    expect(Array.from(int16PcmToFloat32(new Uint8Array(source.buffer)))).toEqual([
      -1,
      0,
      0.5,
      32767 / 32768,
    ]);
  });
});

describe("PcmStreamPlayer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([undefined, 0.5])(
    "reuses only speech gain %s without attenuating the cue or meter",
    (speechGain) => {
      vi.useFakeTimers();
      const gain = { gain: { value: 1 }, connect: vi.fn() };
      const connect = vi.fn();
      const context = {
        state: "running",
        sampleRate: 24000,
        currentTime: 0,
        destination: {},
        createGain: vi.fn(() => gain),
        createBuffer: (_channels: number, length: number) => ({
          duration: length / 24000,
          getChannelData: () => new Float32Array(length),
        }),
        createBufferSource: () => ({ connect, start: vi.fn() }),
      };
      const level = vi.fn();
      const player = new PcmStreamPlayer(context as unknown as AudioContext, 24000, {
        speechGain,
        onActivityLevel: level,
      });
      const pcm = new Uint8Array(new Int16Array(768).fill(1638).buffer);
      player.enqueue(pcm);
      player.enqueue(pcm);
      player.playDispatchCue();
      vi.advanceTimersByTime(0);
      expect(DEFAULT_SPEECH_GAIN).toBe(0.32);
      expect(context.createGain).toHaveBeenCalledOnce();
      expect(gain.gain.value).toBe(speechGain ?? DEFAULT_SPEECH_GAIN);
      expect(gain.connect).toHaveBeenCalledExactlyOnceWith(context.destination);
      expect(connect.mock.calls).toEqual([[gain], [gain], [context.destination]]);
      expect(level.mock.calls[0][0]).toBeCloseTo(0.5);
      player.stop();
    },
  );

  it.each(["suspended", "interrupted", "closed"])(
    "skips confirmation while %s without unlocking audio",
    (state) => {
      const context = {
        state,
        resume: vi.fn(),
        createBuffer: vi.fn(),
        createBufferSource: vi.fn(),
      };
      new PcmStreamPlayer(context as unknown as AudioContext).playDispatchCue();
      expect(context.resume).not.toHaveBeenCalled();
      expect(context.createBuffer).not.toHaveBeenCalled();
      expect(context.createBufferSource).not.toHaveBeenCalled();
    },
  );

  it.each([24000, 44100, 48000])(
    "plays a cached, softly gated ascending cue outside the TTS timeline at %i Hz",
    (rate) => {
      vi.useFakeTimers();
      const makeSource = () => ({
        buffer: null as AudioBuffer | null,
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        addEventListener: vi.fn(),
      });
      const sources: ReturnType<typeof makeSource>[] = [];
      const context = {
        state: "running",
        currentTime: 3,
        destination: {},
        sampleRate: rate,
        createBuffer: vi.fn((_channels: number, length: number, sampleRate: number) => {
          const samples = new Float32Array(length);
          return { duration: length / sampleRate, getChannelData: () => samples };
        }),
        createBufferSource() {
          const source = makeSource();
          sources.push(source);
          return source;
        },
      };
      const activity = vi.fn();
      const player = new PcmStreamPlayer(context as unknown as AudioContext, 24000, {
        onActivityLevel: activity,
        onPlaybackChunk: activity,
        onPlaybackEvent: activity,
      });
      player.enqueue(new Uint8Array(4800));
      activity.mockClear();
      const before = player.snapshot();
      const timers = vi.getTimerCount();
      player.playDispatchCue();
      player.playDispatchCue();
      expect(context.createBuffer).toHaveBeenCalledTimes(2);
      expect(context.createBuffer).toHaveBeenLastCalledWith(1, Math.round(0.082 * rate), rate);
      expect(sources).toHaveLength(3);
      const [tts, first, second] = sources;
      expect(first.buffer).toBe(second.buffer);
      expect(first.buffer).not.toBe(tts.buffer);
      for (const cue of [first, second]) {
        expect(cue.connect).toHaveBeenCalledExactlyOnceWith(context.destination);
        expect(cue.start).toHaveBeenCalledExactlyOnceWith();
        expect(cue.addEventListener).not.toHaveBeenCalled();
      }
      const samples = first.buffer!.getChannelData(0);
      expect(samples[0]).toBe(0);
      expect(samples.at(-1)).toBeCloseTo(0, 7);
      expect(Math.max(...samples.map(Math.abs))).toBeCloseTo(0.045, 4);
      const crossings = (startMs: number) => {
        const window = samples.slice(
          Math.round((rate * startMs) / 1000),
          Math.round((rate * (startMs + 20)) / 1000),
        );
        return window.filter((sample, i) => sample > 0 && window[i - 1] <= 0).length;
      };
      expect([11, 12]).toContain(crossings(5));
      expect([17, 18]).toContain(crossings(55));
      expect(player.snapshot()).toEqual(before);
      expect(vi.getTimerCount()).toBe(timers);
      expect(activity).not.toHaveBeenCalled();
      player.stop();
      expect(tts.stop).toHaveBeenCalledOnce();
      expect(first.stop).not.toHaveBeenCalled();
      expect(second.stop).not.toHaveBeenCalled();
    },
  );

  it("does not fail a completed dispatch if the audio device closes during synthesis", () => {
    const context = {
      state: "running",
      createBuffer: () => {
        throw new Error("closed");
      },
    };
    expect(() =>
      new PcmStreamPlayer(context as unknown as AudioContext).playDispatchCue(),
    ).not.toThrow();
  });

  it("resumes a suspended AudioContext before scheduling playback", async () => {
    const resume = vi.fn().mockResolvedValue(undefined);
    const context = {
      state: "suspended",
      currentTime: 0,
      destination: {},
      resume,
      createBuffer(_channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          duration: length / sampleRate,
          getChannelData() {
            return data;
          },
        };
      },
      createBufferSource() {
        return {
          buffer: null,
          connect() {},
          start() {},
        };
      },
    } as unknown as AudioContext;
    const player = new PcmStreamPlayer(context, 1000);

    player.enqueue(new Uint8Array(200));

    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("stops scheduled and playing chunks when the session ends", async () => {
    const stop = vi.fn();
    const ctx = {
      currentTime: 0,
      state: "running",
      destination: {},
      createBuffer: () => ({ duration: 1, getChannelData: () => new Float32Array(1000) }),
      createBufferSource: () => ({ connect() {}, start() {}, stop, addEventListener() {} }),
    } as unknown as AudioContext;
    const player = new PcmStreamPlayer(ctx, 1000);
    player.enqueue(new Uint8Array(2000));
    player.enqueue(new Uint8Array(2000));
    player.stop();
    player.stop();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("returns the queued playback time including already scheduled audio", async () => {
    const starts: number[] = [];
    const context = {
      currentTime: 10,
      destination: {},
      createBuffer(_channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          duration: length / sampleRate,
          getChannelData() {
            return data;
          },
        };
      },
      createBufferSource() {
        return {
          buffer: null,
          connect() {},
          start(value: number) {
            starts.push(value);
          },
        };
      },
    } as unknown as AudioContext;
    const player = new PcmStreamPlayer(context, 1000);

    expect(player.enqueue(new Uint8Array(200))).toBeCloseTo(100);
    expect(player.enqueue(new Uint8Array(100))).toBeCloseTo(150);
    expect(starts).toEqual([10, 10.1]);
  });

  it("reports activity on the scheduled playback timeline", async () => {
    vi.useFakeTimers();
    const activity: number[] = [];
    const context = {
      currentTime: 10,
      destination: {},
      createBuffer(_channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          duration: length / sampleRate,
          getChannelData() {
            return data;
          },
        };
      },
      createBufferSource() {
        return {
          buffer: null,
          connect() {},
          start() {},
        };
      },
    } as unknown as AudioContext;
    const player = new PcmStreamPlayer(context, 1000, {
      onActivityLevel: (level) => activity.push(level),
    });
    const source = new Int16Array([16384, 16384, 16384, 16384]);

    player.enqueue(new Uint8Array(source.buffer));
    expect(activity).toEqual([]);

    await vi.advanceTimersByTimeAsync(0);
    expect(activity.at(-1)).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(4);
    expect(activity.at(-1)).toBe(0);
  });

  it("does not clear activity between contiguous scheduled chunks", async () => {
    vi.useFakeTimers();
    const activity: number[] = [];
    const context = {
      currentTime: 10,
      destination: {},
      createBuffer(_channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          duration: length / sampleRate,
          getChannelData() {
            return data;
          },
        };
      },
      createBufferSource() {
        return {
          buffer: null,
          connect() {},
          start() {},
        };
      },
    } as unknown as AudioContext;
    const player = new PcmStreamPlayer(context, 1000, {
      onActivityLevel: (level) => activity.push(level),
    });
    const loud = new Uint8Array(new Int16Array([16384, 16384]).buffer);
    const quiet = new Uint8Array(new Int16Array([8192, 8192]).buffer);

    player.enqueue(loud);
    player.enqueue(quiet);

    await vi.advanceTimersByTimeAsync(0);
    expect(activity.at(-1)).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(activity.at(-1)).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(activity.at(-1)).toBe(0);
  });

  it("reports fixed-cadence PCM frames on the scheduled playback timeline", async () => {
    vi.useFakeTimers();
    const played: Uint8Array[] = [];
    const context = {
      currentTime: 10,
      destination: {},
      createBuffer(_channels: number, length: number, sampleRate: number) {
        return {
          duration: length / sampleRate,
          getChannelData: () => new Float32Array(length),
        };
      },
      createBufferSource() {
        return {
          buffer: null,
          connect() {},
          start() {},
        };
      },
    } as unknown as AudioContext;
    const player = new PcmStreamPlayer(context, 1000, {
      onPlaybackChunk: (chunk) => played.push(chunk),
    });
    const first = new Uint8Array(96 * Int16Array.BYTES_PER_ELEMENT);

    player.enqueue(first);
    expect(played).toEqual([]);

    await vi.advanceTimersByTimeAsync(0);
    expect(played.map((chunk) => chunk.byteLength)).toEqual([64]);

    await vi.advanceTimersByTimeAsync(31);
    expect(played.map((chunk) => chunk.byteLength)).toEqual([64]);
    await vi.advanceTimersByTimeAsync(1);
    expect(played.map((chunk) => chunk.byteLength)).toEqual([64, 64]);
    await vi.advanceTimersByTimeAsync(32);
    expect(played.map((chunk) => chunk.byteLength)).toEqual([64, 64, 64]);
  });

  it("reports AudioContext state across resume, scheduling, and source completion", async () => {
    const playbackEvents: Array<{ event: string; contextState: string; bytes?: number }> = [];
    let state = "interrupted";
    let ended: (() => void) | null = null;
    const context = {
      get state() {
        return state;
      },
      currentTime: 4,
      destination: {},
      async resume() {
        state = "running";
      },
      createBuffer(_channels: number, length: number, sampleRate: number) {
        return {
          duration: length / sampleRate,
          getChannelData: () => new Float32Array(length),
        };
      },
      createBufferSource() {
        return {
          buffer: null,
          connect() {},
          start() {},
          addEventListener(_event: string, listener: () => void) {
            ended = listener;
          },
        };
      },
    } as unknown as AudioContext;
    const player = new PcmStreamPlayer(context, 1000, {
      onPlaybackEvent: (event) => playbackEvents.push(event),
    });

    await player.resume();
    player.enqueue(new Uint8Array(200));
    (ended as (() => void) | null)?.();

    expect(playbackEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "resume-start", contextState: "interrupted" }),
        expect.objectContaining({ event: "resume-finished", contextState: "running" }),
        expect.objectContaining({ event: "pcm-scheduled", contextState: "running", bytes: 200 }),
        expect.objectContaining({ event: "source-ended", contextState: "running", bytes: 200 }),
      ]),
    );
  });
  it("stops the entire queue even if a source already ended", async () => {
    const stop = vi.fn().mockImplementationOnce(() => {
      throw new Error("ended");
    });
    const context = {
      state: "running",
      currentTime: 0,
      destination: {},
      createBuffer: () => ({ duration: 0.1, getChannelData: () => new Float32Array(10) }),
      createBufferSource: () => ({
        connect: vi.fn(),
        start: vi.fn(),
        stop,
        addEventListener: vi.fn(),
      }),
    } as unknown as AudioContext;
    const player = new PcmStreamPlayer(context);
    player.enqueue(new Uint8Array(2));
    player.enqueue(new Uint8Array(2));
    player.stop();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(player.snapshot().queuedMs).toBe(0);
  });
});
