// Classic worker. Only the bundled Sherpa runtime and model are fetched, before
// any audio is accepted. There is no speech-to-text or network fallback here.
interface KeywordStream {
  acceptWaveform(rate: number, samples: Float32Array): void;
  free(): void;
}

interface Spotter {
  handle: number;
  createStreamWithKeywords(keywords: string): KeywordStream;
  isReady(stream: KeywordStream): boolean;
  decode(stream: KeywordStream): void;
  getResult(stream: KeywordStream): { keyword?: string };
}

declare function createKws(module: unknown, config: object): Spotter;
declare function importScripts(...urls: string[]): void;

const keywords = {
  pause: "z àn t íng y ǔ y īn zh ù sh ǒu @pause",
  resume: "j ì x ù y ǔ y īn zh ù sh ǒu @resume",
};
let spotter: Spotter;
let stream: KeywordStream | undefined;
let generation = -1;
let expected: keyof typeof keywords;

function failed() {
  self.postMessage({ type: "failed" });
}

function init(assets: Record<string, string>) {
  const module = {
    locateFile: (name: string) => (name.endsWith(".data") ? assets.model : assets.wasm),
    onAbort: failed,
    onRuntimeInitialized() {
      spotter = createKws(module, {
        modelConfig: {
          transducer: {
            encoder: "./encoder.int8.onnx",
            decoder: "./decoder.onnx",
            joiner: "./joiner.int8.onnx",
          },
          tokens: "./tokens.txt",
          numThreads: 1,
        },
        keywords: keywords.resume,
        keywordsScore: 2,
        keywordsThreshold: 0.2,
        maxActivePaths: 6,
        numTrailingBlanks: 1,
      });
      if (!spotter.handle) return failed();
      self.postMessage({ type: "ready" });
    },
  };
  Object.assign(self, { Module: module });
  importScripts(assets.api, assets.loader);
}

self.onunhandledrejection = failed;
self.onmessage = ({ data }) => {
  try {
    if (data.type === "init") return init(data.assets);
    if (data.type === "listen") {
      generation = data.generation;
      stream?.free();
      expected = data.command;
      stream = spotter.createStreamWithKeywords(keywords[expected]);
      return;
    }
    if (data.generation !== generation || !stream) return;
    stream.acceptWaveform(16000, data.samples);
    while (spotter.isReady(stream)) {
      spotter.decode(stream);
      const command = spotter.getResult(stream).keyword;
      if (command === expected) {
        self.postMessage({ type: "hit", command, generation });
        stream.free();
        stream = undefined;
        return;
      }
    }
    self.postMessage({ type: "processed", generation });
  } catch {
    failed();
  }
};
