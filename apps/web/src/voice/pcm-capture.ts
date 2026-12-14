export interface VoiceSpeechFrame {
  pcm: Uint8Array;
  activityLevel: number;
}

// Also embedded, without module imports, in the AudioWorklet. Keep the encoder self-contained.
export function createPcmFramer(sampleRate: number, emit: (frame: VoiceSpeechFrame) => void) {
  const outputRate = 16000;
  const frameSize = 320;
  let view = new DataView(new ArrayBuffer(frameSize * 2));
  let length = 0;
  let energy = 0;
  // Integrate native samples across each output interval. Integer weights keep 44.1 kHz
  // aligned across render quanta when a browser ignores the requested context rate.
  let remaining = sampleRate;
  let sum = 0;
  return (input: Float32Array) => {
    for (const value of input) {
      let weight = outputRate;
      while (weight > 0) {
        const used = Math.min(remaining, weight);
        sum += value * used;
        weight -= used;
        remaining -= used;
        if (remaining > 0) continue;
        const sample = Math.max(-1, Math.min(1, sum / sampleRate));
        remaining = sampleRate;
        sum = 0;
        view.setInt16(
          length * 2,
          sample < 0 ? Math.round(sample * 32768) : Math.floor(sample * 32767),
          true,
        );
        energy += sample * sample;
        if (++length !== frameSize) continue;
        emit({ pcm: new Uint8Array(view.buffer), activityLevel: Math.sqrt(energy / frameSize) });
        view = new DataView(new ArrayBuffer(frameSize * 2));
        length = 0;
        energy = 0;
      }
    }
  };
}
