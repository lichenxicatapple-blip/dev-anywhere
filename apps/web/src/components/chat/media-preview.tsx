import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { VisualizeCache } from "@/lib/visualize-file";
import type { PreviewScope } from "@/services/preview-scope";
import { MediaPreviewLayer } from "./media-preview-layer";
import { MediaPreviewWindows, type PreviewUrl } from "./media-preview-windows";

export type { PreviewUrl } from "./media-preview-windows";

type MediaPreviewContextValue = {
  openMediaPreview: (path: string, fallbackPath?: string) => void;
  requestMediaPreviewUrl: (path: string) => Promise<PreviewUrl>;
  visualize?: { sessionId: string; cache: VisualizeCache; isCurrent: () => boolean };
};

const Host = createContext<MediaPreviewWindows | null>(null);
const VisualizeHost = createContext<VisualizeCache | null>(null);
const MediaPreviewContext = createContext<MediaPreviewContextValue>({
  openMediaPreview: () => undefined,
  requestMediaPreviewUrl: () => Promise.reject(new Error("文件预览不可用")),
});

export function useMediaPreview(): MediaPreviewContextValue {
  return useContext(MediaPreviewContext);
}

// Only the layer belongs to a binding. Replacing the host's children would
// also tear down the router outlet and all kept-alive terminals.
export function MediaPreviewHost({
  scope,
  routeKey,
  children,
}: {
  scope?: PreviewScope | null;
  routeKey?: string;
  children: ReactNode;
}) {
  const proxyId = scope?.proxyId;
  const bindingId = scope?.bindingId;
  const key = scope === null ? "offline" : JSON.stringify([proxyId, bindingId]);
  const windows = useMemo(() => new MediaPreviewWindows(key !== "offline"), [key]);
  const cache = useMemo(
    () => (proxyId && bindingId ? new VisualizeCache({ proxyId, bindingId }) : null),
    [proxyId, bindingId],
  );
  useLayoutEffect(() => {
    const relay = relayClientRef;
    return () => {
      cache?.clear();
      windows.clear();
      if (proxyId && bindingId) relay?.clearImages?.({ proxyId, bindingId });
    };
  }, [windows, proxyId, bindingId, cache]);
  useLayoutEffect(() => () => windows.closeTemporary(), [windows, routeKey]);

  return (
    <Host.Provider value={windows}>
      <VisualizeHost.Provider value={cache}>{children}</VisualizeHost.Provider>
      <MediaPreviewLayer key={key} windows={windows} />
    </Host.Provider>
  );
}

type SessionProps = { sessionId: string; active?: boolean; children: ReactNode };

export function MediaPreviewProvider(props: SessionProps) {
  const host = useContext(Host);
  if (host) return <SessionPreview {...props} />;
  return (
    <MediaPreviewHost>
      <SessionPreview {...props} />
    </MediaPreviewHost>
  );
}

function SessionPreview({ sessionId, active = true, children }: SessionProps) {
  const windows = useContext(Host)!;
  const cache = useContext(VisualizeHost);
  const owner = useMemo(() => Symbol(sessionId), [sessionId]);
  const activeSession = useRef<{ owner: symbol; windows: MediaPreviewWindows } | null>(null);
  useLayoutEffect(() => {
    activeSession.current = active ? { owner, windows } : null;
    return () => {
      activeSession.current = null;
      windows.closeTemporary(owner);
    };
  }, [active, owner, windows]);

  const callbacks = useMemo(() => {
    const isCurrent = () =>
      activeSession.current?.owner === owner && activeSession.current.windows === windows;
    return {
      isCurrent,
      openMediaPreview(path: string, fallbackPath?: string) {
        if (isCurrent()) windows.open(owner, sessionId, path, fallbackPath);
      },
      requestMediaPreviewUrl(path: string) {
        if (!isCurrent()) return Promise.reject(new DOMException("会话已切换", "AbortError"));
        return windows.thumbnail(sessionId, path);
      },
    };
  }, [owner, sessionId, windows]);
  const value = useMemo<MediaPreviewContextValue>(
    () => ({
      openMediaPreview: callbacks.openMediaPreview,
      requestMediaPreviewUrl: callbacks.requestMediaPreviewUrl,
      visualize: active && cache ? { sessionId, cache, isCurrent: callbacks.isCurrent } : undefined,
    }),
    [active, cache, callbacks, sessionId],
  );
  return <MediaPreviewContext.Provider value={value}>{children}</MediaPreviewContext.Provider>;
}
