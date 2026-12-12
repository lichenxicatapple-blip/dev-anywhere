import { afterEach, describe, expect, it, vi } from "vitest";
import { speakOnDevice } from "./local-speech";

describe("speakOnDevice", () => {
  afterEach(() => vi.unstubAllGlobals());

  function mockSpeech(localService: boolean) {
    const synth = {
      getVoices: () => [{ lang: "zh-CN", localService }],
      speak: vi.fn<(utterance: SpeechSynthesisUtterance) => void>(),
      cancel: vi.fn(),
    };
    vi.stubGlobal("speechSynthesis", synth);
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        constructor(readonly text: string) {}
      },
    );
    return synth;
  }

  it("speaks the failed reply locally and lets capture resume when playback ends", async () => {
    const synth = mockSpeech(true);
    const result = speakOnDevice("好", new AbortController().signal);
    const utterance = synth.speak.mock.calls[0]![0];
    expect(utterance.text).toBe("好");
    utterance.onend?.call(utterance, {} as SpeechSynthesisEvent);
    await expect(result).resolves.toBe(true);
    expect(synth.cancel).not.toHaveBeenCalled();
  });

  it("never forwards the text to a remote system voice", async () => {
    const synth = mockSpeech(false);
    expect(await speakOnDevice("好", new AbortController().signal)).toBe(false);
    expect(synth.speak).not.toHaveBeenCalled();
  });

  it("stops fallback playback when Voice Pilot closes", async () => {
    const synth = mockSpeech(true);
    const controller = new AbortController();
    const result = speakOnDevice("好", controller.signal);
    controller.abort();
    await expect(result).resolves.toBe(false);
    expect(synth.cancel).toHaveBeenCalledOnce();
  });
});
