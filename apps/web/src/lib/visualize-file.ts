import { downloadFileDirect } from "./direct-file-transfer";
import { transferFile } from "./file-transfer-routes";
import type { RelayClient } from "@/services/relay-client";
import { samePreviewScope, type PreviewScope } from "@/services/preview-scope";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_BYTES = 12 * 1024 * 1024;
const TOO_LARGE = "文件超过 2 MiB，请下载查看";
const INVALID_FILE = "可视化文件无效";
const VERSION_CHANGED = "文件已更改，请刷新";

type Relay = Pick<RelayClient, "getPreviewScope" | "requestRemoteFileUrl" | "fileDirect">;
type Ticket = Awaited<ReturnType<Relay["requestRemoteFileUrl"]>>;

export function isLocalAssetPath(path: string): boolean {
  // In particular, do not let an automatic preview contact a UNC share on Windows.
  return (
    path.length > 0 &&
    path.length <= 4096 &&
    path === path.trim() &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069\ue200-\ue202?#]/u.test(path) &&
    !/^(?:\\|\/[\\/])/.test(path) &&
    !path.replace(/^[a-z]:[\\/]/i, "").includes(":")
  );
}

export function isLocalHtml(path: string) {
  return isLocalAssetPath(path) && /\.html?$/i.test(path);
}

function collector(size: number) {
  const bytes = new Uint8Array(size);
  let offset = 0;
  return {
    write(chunk: Uint8Array) {
      if (chunk.byteLength > MAX_BYTES - offset) throw new Error(TOO_LARGE);
      if (chunk.byteLength > size - offset) throw new Error(VERSION_CHANGED);
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    },
    complete() {
      if (offset !== size) throw new Error(VERSION_CHANGED);
      return bytes;
    },
  };
}

async function readFile(relay: Relay, ticket: Ticket, size: number, signal: AbortSignal) {
  const { direct } = ticket;
  return transferFile<Uint8Array>(relay, {
    signal,
    direct:
      direct &&
      (async (route, commit) => {
        const sink = collector(size);
        const ok = await downloadFileDirect(
          route,
          direct,
          async (length) => {
            if (length !== size) throw new Error(VERSION_CHANGED);
            return new WritableStream<Uint8Array>({ write: sink.write }).getWriter();
          },
          { signal },
        );
        if (!ok) return;
        commit();
        return sink.complete();
      }),
    relay: async () => {
      const url = ticket.url ?? (await ticket.relayUrl?.(signal));
      signal.throwIfAborted();
      // A fragment may only consume a download ticket. In particular, don't
      // turn an arbitrary same-origin API, a blob or an art URL into a widget.
      if (!url || !/^\/api\/remote-files\/[\w-]+$/.test(url)) throw new Error(INVALID_FILE);
      const response = await fetch(url, { signal, redirect: "error", cache: "no-store" });
      const reader = response.body?.getReader();
      if (!reader) throw new Error(INVALID_FILE);
      try {
        if (response.status === 409) throw new Error(VERSION_CHANGED);
        if (response.status !== 200) throw new Error("无法读取可视化文件");
        const length = response.headers.get("Content-Length");
        if (length !== null && Number(length) > MAX_BYTES) throw new Error(TOO_LARGE);
        if (length !== null && Number(length) !== size) throw new Error(VERSION_CHANGED);
        const sink = collector(size);
        while (true) {
          const { done, value } = await reader.read();
          signal.throwIfAborted();
          if (done) return sink.complete();
          sink.write(value);
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    },
  });
}

export type VisualizeSource = { key: string; html: string };
type VisualizeHeightHint = { width: number; height: number; fileKey?: string };

const MAX_HEIGHT_HINTS = 64;

// One per active binding. Only completed UTF-8 fragments are reusable. Metadata
// is resolved on every mount because the session cwd or file may have changed.
export class VisualizeCache {
  private readonly files = new Map<string, VisualizeSource>();
  private readonly states = new Map<string, string>();
  private readonly heights = new Map<string, VisualizeHeightHint>();
  private bytes = 0;
  private lifetime = new AbortController();

  constructor(readonly scope: PreviewScope) {}

  clear() {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.files.clear();
    this.states.clear();
    this.heights.clear();
    this.bytes = 0;
  }

  current(relay: Relay) {
    const active = relay.getPreviewScope();
    return !!active && samePreviewScope(active, this.scope);
  }

  state(key: string) {
    return this.states.get(key) ?? "null";
  }

  saveState(key: string, value: string) {
    this.states.delete(key);
    this.states.set(key, value);
    if (this.states.size > 64) this.states.delete(this.states.keys().next().value!);
  }

  heightHint(key: string): VisualizeHeightHint | undefined {
    return this.heights.get(key);
  }

  saveHeight(key: string, hint: VisualizeHeightHint) {
    if (!Number.isFinite(hint.height) || hint.height <= 0) return;
    if (!Number.isFinite(hint.width) || hint.width < 0) return;
    this.heights.delete(key);
    this.heights.set(key, hint);
    if (this.heights.size > MAX_HEIGHT_HINTS) {
      this.heights.delete(this.heights.keys().next().value!);
    }
  }

  async load(relay: Relay, sessionId: string, path: string, cancel: AbortSignal, refresh: boolean) {
    const signal = AbortSignal.any([cancel, this.lifetime.signal]);
    const check = () => {
      signal.throwIfAborted();
      if (!this.current(relay)) throw new Error("开发机连接已切换");
    };
    check();
    if (!isLocalHtml(path)) throw new Error(INVALID_FILE);
    const info = await relay.requestRemoteFileUrl(sessionId, path, "download", undefined, signal);
    check();
    if (!info.success) throw new Error(info.error ?? "找不到可视化文件");
    const { path: resolved, size, mtimeMs, direct } = info;
    if (
      info.sessionId !== sessionId ||
      !resolved ||
      !isLocalHtml(resolved) ||
      !/^(?:\/|[a-z]:[\\/])/i.test(resolved) ||
      size === undefined ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      !Number.isFinite(mtimeMs) ||
      (direct &&
        (direct.sessionId !== sessionId ||
          direct.bindingId !== this.scope.bindingId ||
          direct.path !== resolved ||
          direct.version.size !== size ||
          direct.version.mtimeMs !== mtimeMs))
    )
      throw new Error(INVALID_FILE);
    if (size > MAX_BYTES) throw new Error(TOO_LARGE);

    const key = JSON.stringify([
      this.scope.proxyId,
      this.scope.bindingId,
      sessionId,
      path,
      resolved,
      size,
      mtimeMs,
    ]);
    const hit = this.files.get(key);
    if (!refresh && hit) {
      this.files.delete(key);
      this.files.set(key, hit);
      return hit;
    }

    const bytes = await readFile(relay, info, size, signal);
    check();
    let html: string;
    try {
      html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("无法解码 UTF-8 可视化文件");
    }
    if (!html.trim() || html.includes("\0")) throw new Error(INVALID_FILE);
    const file = { key, html };
    const previous = this.files.get(key);
    if (previous) {
      this.bytes -= previous.html.length * 2;
      this.files.delete(key);
    }
    this.files.set(key, file);
    this.bytes += html.length * 2;
    while (this.bytes > MAX_CACHE_BYTES || this.files.size > 24) {
      const oldest = this.files.values().next().value!;
      this.bytes -= oldest.html.length * 2;
      this.files.delete(oldest.key);
    }
    return file;
  }
}
