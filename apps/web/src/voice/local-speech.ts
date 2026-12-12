// Only use a voice installed on this device. Never send a reply to a second cloud provider.
export async function speakOnDevice(text: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || !text) return false;
  try {
    const synth = window.speechSynthesis;
    if (!synth || synth.speaking || synth.pending) return false;
    const language = /\p{Script=Han}/u.test(text) ? "zh" : "en";
    const voice = synth
      .getVoices()
      .find((item) => item.localService && item.lang.startsWith(language));
    if (!voice) return false;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    return await new Promise<boolean>((resolve) => {
      const finish = (played: boolean) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        utterance.onend = null;
        utterance.onerror = null;
        resolve(played);
      };
      const cancel = () => {
        finish(false);
        synth.cancel();
      };
      // Some browsers expose voices even when playback is blocked, without firing onerror.
      const timeout = setTimeout(cancel, Math.min(90_000, 4000 + text.length * 450));
      signal.addEventListener("abort", cancel, { once: true });
      utterance.onend = () => finish(true);
      utterance.onerror = () => finish(false);
      try {
        synth.speak(utterance);
      } catch {
        finish(false);
      }
    });
  } catch {
    return false;
  }
}
