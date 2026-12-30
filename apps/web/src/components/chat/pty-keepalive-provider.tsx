import type { PtyResizeRequest } from "@/lib/pty-fit-geometry";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAppStore } from "@/stores/app-store";
import { useProxyRuntimes, type ProxyRuntime } from "@/services/proxy-runtime";
import {
  ptyEntryKey,
  touchPtyKeepAliveEntry,
  type PtyKeepAliveEntry,
} from "@/lib/pty-keepalive-cache";
import type { SessionProvider } from "@/lib/session-provider";
import { MediaPreviewProvider } from "./media-preview";
import { ChatPtyView } from "./chat-pty-view";

interface CachedPtyEntry extends PtyKeepAliveEntry {
  runtime: ProxyRuntime;
  sessionKind?: "agent" | "terminal";
  provider?: SessionProvider;
  findRequest?: number;
  resizeRequest?: PtyResizeRequest;
}

interface ViewportRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

type ActivePtyView = Omit<CachedPtyEntry, "touchedAt" | "findRequest" | "resizeRequest">;

interface PtyKeepAliveContextValue {
  activate: (view: ActivePtyView) => void;
  deactivate: (key: string) => void;
  updateViewportRect: (key: string, rect: ViewportRect | null) => void;
  updateFindRequest: (key: string, request: number | undefined) => void;
  updateResizeRequest: (key: string, request: PtyResizeRequest | undefined) => void;
}

const HIDDEN_WIDTH = 1024;
const HIDDEN_HEIGHT = 720;
const RECT_EPSILON_PX = 0.5;

const PtyKeepAliveContext = createContext<PtyKeepAliveContextValue | null>(null);

export function PtyKeepAliveProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<CachedPtyEntry[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [viewportRect, setViewportRect] = useState<ViewportRect | null>(null);
  const selectedProxyId = useAppStore((s) => s.selectedProxyId);
  const runtimes = useProxyRuntimes();
  const activeRef = useRef<string | null>(null);

  const activate = useCallback((view: ActivePtyView): void => {
    const key = ptyEntryKey(view.proxyId, view.sessionId);
    activeRef.current = key;
    setActiveKey(key);
    setEntries((current) => touchPtyKeepAliveEntry(current, view));
  }, []);

  const deactivate = useCallback((key: string): void => {
    if (activeRef.current !== key) return;
    activeRef.current = null;
    setActiveKey(null);
    setViewportRect(null);
  }, []);

  const updateViewportRect = useCallback((key: string, rect: ViewportRect | null): void => {
    if (!rect || activeRef.current !== key) return;
    setViewportRect((current) => (current && viewportRectsEqual(current, rect) ? current : rect));
  }, []);

  const updateFindRequest = useCallback((key: string, request: number | undefined): void => {
    if (request === undefined || activeRef.current !== key) return;
    setEntries((current) =>
      current.map((entry) =>
        ptyEntryKey(entry.proxyId, entry.sessionId) === key
          ? { ...entry, findRequest: request }
          : entry,
      ),
    );
  }, []);

  const updateResizeRequest = useCallback(
    (key: string, request: PtyResizeRequest | undefined): void => {
      if (request === undefined || activeRef.current !== key) return;
      setEntries((current) =>
        current.map((entry) =>
          ptyEntryKey(entry.proxyId, entry.sessionId) === key
            ? { ...entry, resizeRequest: request }
            : entry,
        ),
      );
    },
    [],
  );

  useLayoutEffect(() => {
    // Subscribe to every owner, including machines without a visible route.
    // An offline slot keeps its sessions. Only a real list/status or removal
    // invalidates the terminal, never a change of foreground.
    const prune = () => {
      setEntries((current) => {
        const retained = current.filter(({ proxyId, sessionId, runtime }) => {
          if (runtimes.get(proxyId) !== runtime) return false;
          const { sessionListLoaded, sessions } = runtime.context.session.getState();
          return (
            !sessionListLoaded ||
            sessions.some(
              (s) => s.sessionId === sessionId && s.mode === "pty" && s.state !== "terminated",
            )
          );
        });
        return retained.length === current.length ? current : retained;
      });
    };
    prune();
    const unsubscribes = Array.from(runtimes.values(), ({ context }) =>
      context.session.subscribe((next, prev) => {
        if (next.sessions !== prev.sessions || next.sessionListLoaded !== prev.sessionListLoaded)
          prune();
      }),
    );
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  }, [runtimes]);

  const contextValue = useMemo<PtyKeepAliveContextValue>(
    () => ({ activate, deactivate, updateFindRequest, updateResizeRequest, updateViewportRect }),
    [activate, deactivate, updateFindRequest, updateResizeRequest, updateViewportRect],
  );

  return (
    <PtyKeepAliveContext.Provider value={contextValue}>
      {children}
      <PtyKeepAliveLayer
        entries={entries}
        activeKey={activeKey}
        selectedProxyId={selectedProxyId}
        viewportRect={viewportRect}
      />
    </PtyKeepAliveContext.Provider>
  );
}

export function PtyKeepAliveViewport({
  sessionId,
  sessionKind,
  provider,
  findRequest,
  resizeRequest,
}: {
  sessionId: string;
  sessionKind?: "agent" | "terminal";
  provider?: SessionProvider;
  findRequest?: number;
  resizeRequest?: PtyResizeRequest;
}) {
  const context = useContext(PtyKeepAliveContext);
  const ref = useRef<HTMLDivElement>(null);
  const proxyId = useAppStore((s) => s.selectedProxyId);
  const runtime = useProxyRuntimes((slots) => (proxyId ? slots.get(proxyId) : undefined));
  const key = proxyId ? ptyEntryKey(proxyId, sessionId) : null;

  if (!context) {
    throw new Error("PtyKeepAliveViewport must be used within PtyKeepAliveProvider");
  }

  const { activate, deactivate, updateFindRequest, updateResizeRequest, updateViewportRect } =
    context;

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !proxyId || !runtime || !key) return;
    const { sessions, sessionListLoaded } = runtime.context.session.getState();
    if (
      sessionListLoaded &&
      !sessions.some(
        (s) => s.sessionId === sessionId && s.mode === "pty" && s.state !== "terminated",
      )
    )
      return;
    activate({ proxyId, sessionId, sessionKind, provider, runtime });
    const measure = (): void => {
      const rect = node.getBoundingClientRect();
      updateViewportRect(key, {
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      });
    };

    measure();
    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      deactivate(key);
      resizeObserver.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [
    activate,
    deactivate,
    key,
    proxyId,
    sessionId,
    sessionKind,
    provider,
    runtime,
    updateViewportRect,
  ]);

  useLayoutEffect(() => {
    if (key) updateFindRequest(key, findRequest);
  }, [findRequest, key, updateFindRequest]);

  useLayoutEffect(() => {
    if (key) updateResizeRequest(key, resizeRequest);
  }, [resizeRequest, key, updateResizeRequest]);

  return (
    <div
      ref={ref}
      className="h-full w-full bg-background"
      data-slot="pty-keepalive-viewport"
      data-session-id={sessionId}
    />
  );
}

function PtyKeepAliveLayer({
  entries,
  activeKey,
  selectedProxyId,
  viewportRect,
}: {
  entries: CachedPtyEntry[];
  activeKey: string | null;
  selectedProxyId: string | null;
  viewportRect: ViewportRect | null;
}) {
  if (entries.length === 0) return null;

  return (
    <div className="fixed inset-0 z-10 pointer-events-none" data-slot="pty-keepalive-layer">
      {entries.map((entry) => {
        const key = ptyEntryKey(entry.proxyId, entry.sessionId);
        const active =
          selectedProxyId === entry.proxyId && key === activeKey && viewportRect !== null;
        const rect = active
          ? viewportRect
          : {
              top: -100_000,
              left: 0,
              width: viewportRect?.width ?? HIDDEN_WIDTH,
              height: viewportRect?.height ?? HIDDEN_HEIGHT,
            };
        return (
          <div
            key={key}
            data-proxy-id={entry.proxyId}
            inert={!active}
            className="absolute overflow-hidden bg-background"
            data-slot="pty-keepalive-entry"
            data-session-id={entry.sessionId}
            data-active={active ? "true" : "false"}
            aria-hidden={!active}
            style={{
              top: rect.top,
              left: rect.left,
              width: rect.width,
              height: rect.height,
              pointerEvents: active ? "auto" : "none",
              visibility: active ? "visible" : "hidden",
            }}
          >
            <MediaPreviewProvider sessionId={entry.sessionId} active={active}>
              <ChatPtyView
                runtime={entry.runtime}
                proxyId={entry.proxyId}
                sessionId={entry.sessionId}
                sessionKind={entry.sessionKind}
                provider={entry.provider}
                active={active}
                findRequest={entry.findRequest}
                resizeRequest={entry.resizeRequest}
              />
            </MediaPreviewProvider>
          </div>
        );
      })}
    </div>
  );
}

function viewportRectsEqual(a: ViewportRect, b: ViewportRect): boolean {
  return (
    Math.abs(a.top - b.top) <= RECT_EPSILON_PX &&
    Math.abs(a.left - b.left) <= RECT_EPSILON_PX &&
    Math.abs(a.width - b.width) <= RECT_EPSILON_PX &&
    Math.abs(a.height - b.height) <= RECT_EPSILON_PX
  );
}
