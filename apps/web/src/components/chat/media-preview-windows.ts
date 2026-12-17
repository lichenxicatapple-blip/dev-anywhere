import { relayClientRef } from "@/hooks/use-relay-setup";
import { describeControlError } from "@/lib/control-error-message";
import type { RemotePreviewFile } from "@/lib/file-transfer-routes";
import type { ImageSnapshot } from "@/lib/image-preview-loader";
import { getMediaPreviewKind, type MediaPreviewKind } from "@/lib/media-preview-path";
import { requestRemoteFileUrlWithFallback } from "@/lib/remote-file-url";
import { toast } from "@/components/toast";

export type PreviewUrl = { url?: string; path: string; file?: RemotePreviewFile };
export type MediaPreviewState = PreviewUrl & {
  status: "loading" | "ready" | "error";
  size?: number;
  mtimeMs?: number;
  error?: string;
  snapshot?: ImageSnapshot;
};

export interface PreviewWindow {
  id: number;
  z: number;
  focus: number;
  pinned: boolean;
  cascade: number;
  owner: symbol;
  sessionId: string;
  kind: MediaPreviewKind;
  state: MediaPreviewState;
  checked?: number;
  retried?: boolean;
  deferred?: boolean;
}

type Pending = {
  order: number;
  controller: AbortController;
  path: string;
  sessionId: string;
};
const MAX_PINS = 6;

async function resolvePreview(
  sessionId: string,
  path: string,
  signal: AbortSignal,
  fallbackPath?: string,
) {
  const relay = relayClientRef;
  if (!relay) throw new Error("请先连接开发机");
  const { path: requestedPath, response: result } = await requestRemoteFileUrlWithFallback(
    relay,
    sessionId,
    path,
    "inline",
    fallbackPath,
    signal,
  );
  signal.throwIfAborted();
  const file =
    result.direct && result.relayUrl
      ? {
          routes: relay,
          direct: result.direct,
          relayUrl: result.relayUrl,
          mimeType: result.mimeType,
        }
      : undefined;
  if (!result.success || (!result.url && !file)) {
    throw new Error(
      describeControlError({
        errorCode: result.errorCode,
        rawError: result.error,
        fallback: "文件预览失败",
      }),
    );
  }
  return {
    path: result.path || requestedPath,
    file,
    url: result.url,
    size: result.size ?? result.snapshot?.size ?? result.direct?.version?.size,
    mtimeMs: result.mtimeMs ?? result.snapshot?.mtimeMs ?? result.direct?.version?.mtimeMs,
    snapshot: result.snapshot,
    previewUrl: result.previewUrl,
    expiresAt: result.expiresAt,
  };
}

// One store per binding. The array is in creation order throughout the life of
// each window: even moving a keyed <video> node can reset native playback.
export class MediaPreviewWindows {
  private views: PreviewWindow[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Map<number, Pending>();
  private cardLifetime = new AbortController();
  private readonly cards = new Map<
    string,
    {
      expiresAt: number;
      request: Promise<PreviewUrl>;
    }
  >();
  private sequence = 0;

  constructor(private readonly enabled = true) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.views;

  private publish(views: PreviewWindow[]) {
    const only = views.length === 1 ? views[0] : null;
    this.views = only?.deferred ? [{ ...only, deferred: false }] : views;
    for (const listener of this.listeners) listener();
  }

  private update(id: number, fields: Partial<PreviewWindow>) {
    this.publish(this.views.map((view) => (view.id === id ? { ...view, ...fields } : view)));
  }

  private cancel(id: number) {
    this.pending.get(id)?.controller.abort();
    this.pending.delete(id);
  }

  close(id: number) {
    this.cancel(id);
    if (this.views.some((v) => v.id === id)) this.publish(this.views.filter((v) => v.id !== id));
  }

  closeTemporary(owner?: symbol) {
    const temp = this.views.find((view) => !view.pinned && (!owner || owner === view.owner));
    if (temp) this.close(temp.id);
  }

  clear() {
    for (const id of this.pending.keys()) this.cancel(id);
    // The ticket cache can evict an entry while its metadata is still in flight.
    this.cardLifetime.abort();
    this.cardLifetime = new AbortController();
    this.cards.clear();
    if (this.views.length) this.publish([]);
  }

  // Crossing the breakpoint keeps the frontmost player and releases all
  // other windows, so audio cannot continue playing behind a phone dialog.
  compact() {
    let top: PreviewWindow | undefined;
    for (const view of this.views) {
      if (!view.deferred && (!top || view.z > top.z)) top = view;
    }
    top ??= this.views[0];
    if (!top || (!top.pinned && this.views.length === 1)) return;
    for (const v of this.views) if (v !== top) this.cancel(v.id);
    this.publish([{ ...top, pinned: false, deferred: false, focus: ++this.sequence }]);
  }

  raise(id: number, focus = false) {
    const current = this.views.find((view) => view.id === id);
    if (!current || (!focus && this.views.every((view) => view.z <= current.z))) return;
    const z = ++this.sequence;
    this.update(id, { z, ...(focus && { focus: z }) });
  }

  setPinned(id: number, pinned: boolean): boolean {
    const view = this.views.find((v) => v.id === id);
    if (!view) return false;
    if (view.pinned === pinned) return true;
    if (pinned && this.views.filter((v) => v.pinned).length >= MAX_PINS) {
      toast.info("最多同时固定 6 个预览窗口");
      return false;
    }
    if (!pinned) this.closeTemporary();
    this.update(id, { pinned, z: ++this.sequence });
    return true;
  }

  // A thumbnail can share a ticket, never a full-size viewer subscription.
  thumbnail(sessionId: string, path: string): Promise<PreviewUrl> {
    if (!this.enabled) return Promise.reject(new Error("请先连接开发机"));
    const key = JSON.stringify([sessionId, path]);
    const cached = this.cards.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.request;
    const entry = {
      expiresAt: Infinity,
      request: resolvePreview(sessionId, path, this.cardLifetime.signal)
        .then((result) => {
          entry.expiresAt = result.expiresAt ?? Date.now() + 60_000;
          return { path: result.path, file: result.file, url: result.previewUrl ?? result.url };
        })
        .catch((error: unknown) => {
          if (this.cards.get(key) === entry) this.cards.delete(key);
          throw error;
        }),
    };
    this.cards.set(key, entry);
    if (this.cards.size > 64) this.cards.delete(this.cards.keys().next().value!);
    return entry.request;
  }

  open(owner: symbol, sessionId: string, path: string, fallbackPath?: string) {
    const kind = getMediaPreviewKind(path);
    if (!kind || !this.enabled) return;
    for (const [id, request] of this.pending) {
      if (request.sessionId === sessionId && request.path === path) {
        this.raise(id, true);
        return;
      }
    }
    // Always re-stat, even for an exact hit. Relative paths can mean different
    // files after cd, and aliases are only comparable after Proxy resolution.
    this.cards.delete(JSON.stringify([sessionId, path]));
    const known = this.views.find((v) => v.state.status === "ready" && v.state.path === path);
    if (known) {
      if (known.pinned) this.closeTemporary();
      this.raise(known.id, true);
      this.resolve(known.id, owner, sessionId, path, fallbackPath);
      return;
    }
    this.closeTemporary();
    const occupied = new Set(this.views.map((view) => view.cascade));
    let cascade = 0;
    while (occupied.has(cascade)) cascade++;
    const id = ++this.sequence;
    const view: PreviewWindow = {
      id,
      owner,
      sessionId,
      kind,
      z: id,
      focus: id,
      pinned: false,
      cascade,
      state: { status: "loading", path },
      // Resolve possible aliases before inserting a second visible surface.
      deferred: this.views.some((v) => v.state.status === "ready"),
    };
    this.publish([...this.views, view]);
    this.resolve(id, owner, sessionId, path, fallbackPath);
  }

  retry(id: number, conflict = false) {
    const view = this.views.find((v) => v.id === id);
    if (!view || (conflict && view.retried)) return;
    const { path } = view.state;
    this.update(id, { state: { path, status: "loading" }, retried: conflict });
    this.resolve(id, view.owner, view.sessionId, path);
  }

  private resolve(
    id: number,
    owner: symbol,
    sessionId: string,
    path: string,
    fallbackPath?: string,
  ) {
    this.cancel(id);
    const controller = new AbortController();
    const order = ++this.sequence;
    this.pending.set(id, { order, controller, path, sessionId });
    void resolvePreview(sessionId, path, controller.signal, fallbackPath).then(
      (result) => {
        if (controller.signal.aborted) return;
        this.pending.delete(id);
        const view = this.views.find((v) => v.id === id);
        if (!view) return;
        const existing = this.views.find(
          (v) => v.state.status === "ready" && v.state.path === result.path,
        );
        const target = existing ?? view;
        const merged = target.id !== id;
        // Two aliases can resolve out of order. A late reply must neither
        // undo the newer file version nor steal focus back from another view.
        if (merged) {
          const latest = this.pending.get(target.id)?.order ?? target.checked ?? 0;
          if (latest > order) {
            this.close(id);
            return;
          }
          this.cancel(target.id);
        }
        const same =
          existing &&
          existing.state.mtimeMs === result.mtimeMs &&
          existing.state.size === result.size;
        // Keep the *same* file object on a version hit. New preview URLs
        // should not cause a fresh subscription or reopen a playing stream.
        const state: MediaPreviewState = same ? target.state : { status: "ready", ...result };
        const focus = merged && this.views.every((v) => v.z <= view.z);
        const next: PreviewWindow = {
          ...target,
          owner,
          sessionId,
          state,
          deferred: false,
          checked: order,
          retried: view.retried && view.state.status === "loading",
          pinned: target.pinned || view.pinned,
          ...(focus && { focus: ++this.sequence, z: this.sequence }),
        };
        this.publish(
          this.views
            .filter((v) => !merged || v.id !== id)
            .map((v) => (v.id === target.id ? next : v)),
        );
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        this.pending.delete(id);
        const message = error instanceof Error ? error.message : String(error);
        // A failed recheck must not interrupt an already playing window.
        if (this.views.find((v) => v.id === id)?.state.status === "ready") toast.error(message);
        else this.update(id, { deferred: false, state: { status: "error", path, error: message } });
      },
    );
  }
}
