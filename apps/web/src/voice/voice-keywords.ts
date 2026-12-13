import api from "ptmaker-kws-zh-en/sherpa-onnx-kws.js?url";
import loader from "ptmaker-kws-zh-en/sherpa-onnx-wasm-kws-main.js?url";
import wasm from "ptmaker-kws-zh-en/sherpa-onnx-wasm-kws-main.wasm?url";
import model from "ptmaker-kws-zh-en/sherpa-onnx-wasm-kws-main.data?url";

export type VoiceKeyword = "pause" | "resume";
export type KeywordStatus = "loading" | "ready" | "unavailable";

const BATCH_SAMPLES = 1600; // 100 ms of 16 kHz mono PCM.

export function createVoiceKeywords(
  onKeyword: (keyword: VoiceKeyword) => void,
  onStatus: (state: KeywordStatus) => void,
) {
  const worker = new Worker(new URL("./voice-keyword.worker.ts", import.meta.url), {
    name: "voice-keywords",
  });
  let ready = false;
  let disposed = false;
  let generation = 0;
  let command: VoiceKeyword = "pause";
  let batch = new Float32Array(BATCH_SAMPLES);
  let count = 0;
  let pending = 0;
  const timer = setTimeout(fail, 45000);

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    worker.terminate();
    batch.fill(0);
  }
  function fail() {
    if (disposed) return;
    dispose();
    onStatus("unavailable");
  }
  function listen(next: VoiceKeyword) {
    command = next;
    generation++;
    pending = count = 0;
    batch.fill(0);
    if (ready && !disposed) worker.postMessage({ type: "listen", command, generation });
  }
  worker.onerror = fail;
  worker.onmessageerror = fail;
  worker.onmessage = ({ data }) => {
    if (disposed) return;
    if (data.type === "failed") return fail();
    if (data.type === "ready") {
      clearTimeout(timer);
      ready = true;
      listen(command);
      onStatus("ready");
    } else if (data.generation === generation) {
      if (data.type === "processed") pending--;
      if (data.type === "hit" && data.command === command) {
        listen(command);
        onKeyword(command);
      }
    }
  };
  worker.postMessage({
    type: "init",
    assets: Object.fromEntries(
      Object.entries({ api, loader, wasm, model }).map(([name, url]) => [
        name,
        new URL(url, location.href).href,
      ]),
    ),
  });

  function feed(pcm: Uint8Array) {
    if (disposed || !ready) return;
    const input = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    for (let i = 0; i < pcm.byteLength; i += 2) {
      batch[count++] = input.getInt16(i, true) / 32768;
      if (count === BATCH_SAMPLES) {
        // Never replay an old wake word after a stalled worker catches up.
        if (pending >= 30) return fail();
        worker.postMessage({ type: "audio", samples: batch, generation }, [batch.buffer]);
        pending++;
        batch = new Float32Array(BATCH_SAMPLES);
        count = 0;
      }
    }
  }
  return { listen, feed, dispose };
}
