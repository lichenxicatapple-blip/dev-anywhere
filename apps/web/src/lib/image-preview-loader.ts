import { FileVersionConflict } from "@dev-anywhere/shared";
import { ImageSnapshotReader, type ImageSource, type ImageFrame } from "./image-snapshot-reader";

export type ImageSnapshot = ImageSource & { loader: ImagePreviewLoader };
type Listener = (result: ImageFrame | Error) => void;
export interface ImageLease {
  readonly signal: AbortSignal;
  displayed(): void;
  original(): Promise<Blob>;
  download(): Promise<Blob>;
  release(): void;
}

class Load {
  readonly controller = new AbortController();
  readonly listeners = new Set<Listener>();
  readonly reader: ImageSnapshotReader;
  frame?: ImageFrame;
  failure?: Error;
  requests = 0;
  constructor(
    readonly key: string,
    source: ImageSource,
  ) {
    this.reader = new ImageSnapshotReader(source);
  }
}

// One instance per binding. Only completed originals survive their last viewer.
// The owner of a view, not the LRU, is responsible for its object URLs.
export class ImagePreviewLoader {
  private readonly cache = new Map<string, Blob>();
  private bytes = 0;
  private readonly loads = new Map<string, Load>();
  private readonly foreground = new Set<Load>();
  private readonly queued = new Set<Load>();
  private running?: { load: Load; pause: AbortController };
  private disposed = false;

  constructor(
    private readonly maxBytes = 64 * 1024 * 1024,
    private readonly maxEntries = 24,
  ) {}

  acquire(source: ImageSource, notify: Listener): ImageLease {
    if (this.disposed) throw new Error("图片授权已失效");
    const key = JSON.stringify([source.proxyId, source.path, source.size, source.mtimeMs]);
    const existing = this.loads.get(key);
    const load = existing ?? new Load(key, source);
    const view = new AbortController();
    // Each window owns a separate subscription even with identical callbacks.
    const listener: Listener = (result) => notify(result);
    load.listeners.add(listener);
    if (!existing) {
      this.loads.set(key, load);
      const cached = this.cache.get(key);
      if (cached) {
        this.cache.delete(key);
        this.cache.set(key, cached);
        load.frame = { blob: cached, original: true };
      } else {
        void load.reader
          .first(load.controller.signal, () => {
            this.foreground.add(load);
            this.preempt();
          })
          .then(
            (frame) => this.receive(load, frame),
            (error) => this.fail(load, error),
          );
      }
    }
    if (load.frame) notify(load.frame);
    else if (load.failure) notify(load.failure);

    return {
      signal: AbortSignal.any([view.signal, load.controller.signal]),
      displayed: () => {
        if (view.signal.aborted || !load.frame || load.frame.original) return;
        this.foreground.delete(load);
        this.enqueue(load);
      },
      original: () => this.original(load, view.signal),
      // An explicit save retains a subscription independent of the window.
      download: () => this.original(load),
      release: () => {
        view.abort();
        this.remove(load, listener);
      },
    };
  }

  private remove(load: Load, listener: Listener) {
    if (!load.listeners.delete(listener) || load.listeners.size) return;
    this.loads.delete(load.key);
    load.controller.abort();
    load.reader.discard();
    this.foreground.delete(load);
    this.queued.delete(load);
    this.pump();
  }

  private original(load: Load, signal?: AbortSignal): Promise<Blob> {
    if (signal?.aborted || load.controller.signal.aborted)
      return Promise.reject(new DOMException("已关闭图片", "AbortError"));
    if (load.frame?.original) return Promise.resolve(load.frame.blob);
    if (load.failure && (!load.frame || load.failure instanceof FileVersionConflict))
      return Promise.reject(load.failure);
    return new Promise((resolve, reject) => {
      const abort = () => finish(new DOMException("已关闭图片", "AbortError"));
      const finish: Listener = (result) => {
        if (!(result instanceof Error) && !result.original) return;
        signal?.removeEventListener("abort", abort);
        load.requests--;
        this.remove(load, finish);
        if (result instanceof Error) reject(result);
        else resolve(result.blob);
      };
      load.requests++;
      load.listeners.add(finish);
      signal?.addEventListener("abort", abort, { once: true });
      if (load.frame) {
        this.foreground.delete(load);
        this.enqueue(load);
      }
    });
  }

  private receive(load: Load, frame: ImageFrame) {
    if (load.controller.signal.aborted) return;
    load.failure = undefined;
    load.frame = frame;
    if (frame.original) {
      this.foreground.delete(load);
      this.cacheOriginal(load.key, frame.blob);
    }
    for (const listener of load.listeners) listener(frame);
    if (!frame.original && load.requests) {
      this.foreground.delete(load);
      this.enqueue(load);
    }
    this.pump();
  }

  private fail(load: Load, error: unknown) {
    if (load.controller.signal.aborted) return;
    this.foreground.delete(load);
    load.reader.discard();
    load.failure = error instanceof Error ? error : new Error("无法读取图片");
    for (const listener of load.listeners) listener(load.failure);
    this.pump();
  }

  private enqueue(load: Load) {
    if (load.controller.signal.aborted || this.running?.load === load) return;
    this.queued.add(load);
    if (load.requests) this.preempt();
    this.pump();
  }

  private preempt() {
    const running = this.running;
    if (running && !running.load.requests) running.pause.abort();
  }

  private pump() {
    if (this.running || this.disposed) return;
    const urgent = Array.from(this.queued).find((load) => load.requests);
    const load = urgent ?? (!this.foreground.size && this.queued.values().next().value);
    if (!load) return;
    this.queued.delete(load);
    const pause = new AbortController();
    this.running = { load, pause };
    const signal = AbortSignal.any([load.controller.signal, pause.signal]);
    void load.reader
      .read(signal)
      .then(
        (frame) => this.receive(load, frame),
        (error) => {
          if (load.controller.signal.aborted) return;
          if (pause.signal.aborted) this.queued.add(load);
          else this.fail(load, error);
        },
      )
      .finally(() => {
        this.running = undefined;
        this.pump();
      });
  }

  private cacheOriginal(key: string, blob: Blob) {
    if (blob.size > this.maxBytes) return;
    for (const [id, oldest] of this.cache) {
      if (this.bytes + blob.size <= this.maxBytes && this.cache.size < this.maxEntries) break;
      if (this.loads.has(id)) continue;
      this.cache.delete(id);
      this.bytes -= oldest.size;
    }
    if (this.bytes + blob.size > this.maxBytes || this.cache.size >= this.maxEntries) return;
    this.cache.set(key, blob);
    this.bytes += blob.size;
  }

  dispose() {
    this.disposed = true;
    for (const load of this.loads.values()) {
      load.controller.abort();
      load.reader.discard();
      for (const listener of load.listeners)
        listener(new DOMException("已断开开发机", "AbortError"));
      load.listeners.clear();
    }
    this.loads.clear();
    this.foreground.clear();
    this.queued.clear();
    this.cache.clear();
    this.bytes = 0;
  }
}
