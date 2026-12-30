import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, PhoneOff } from "lucide-react";
import { useNavigate } from "react-router";
import { useAppStore } from "@/stores/app-store";
import { chatRoute } from "@/lib/chat-route";
import { Button } from "@/components/ui/button";
import { describeCurrentClientDevice } from "@/lib/client-device";
import { useVoicePilotControls } from "@/voice/voice-pilot-context";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import {
  VoiceAgentStatus,
  VoiceWaveform,
  useVoiceDisplay,
  useVoiceTitle,
} from "./voice-pilot-display";
import { VoicePilotDraft } from "./voice-pilot-draft";

interface PipApi {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

function desktopPip() {
  if (typeof window === "undefined" || !("documentPictureInPicture" in window)) return;
  if (window.innerWidth > 0 && window.innerWidth < 768) return;
  const { deviceKind } = describeCurrentClientDevice();
  if (deviceKind === "phone" || deviceKind === "tablet") return;
  const api = window.documentPictureInPicture as PipApi | undefined;
  if (typeof api?.requestWindow === "function") return api;
}

function styleWindow(target: Document, signal: AbortSignal) {
  target.title = "DEV Anywhere 实时语音";
  const root = document.documentElement;
  target.documentElement.lang = root.lang;
  for (const node of document.querySelectorAll('link[rel="stylesheet"], style')) {
    if (node instanceof HTMLLinkElement) {
      // A PiP document can open without a network connection. Apply already-loaded
      // rules synchronously so the first frame has the same layout as the opener.
      try {
        const rules = node.sheet?.cssRules;
        if (rules?.length) {
          const style = target.createElement("style");
          style.media = node.media;
          style.nonce = node.nonce;
          style.textContent = Array.from(rules, (rule) => rule.cssText).join("\n");
          target.head.append(style);
          continue;
        }
      } catch {
        // A cross-origin sheet may be readable only through its original link.
      }
      const link = node.cloneNode(true) as HTMLLinkElement;
      link.href = node.href;
      target.head.append(link);
    } else {
      target.head.append(node.cloneNode(true));
    }
  }
  const syncTheme = () => {
    for (const attr of ["data-theme", "class"]) {
      const value = root.getAttribute(attr);
      if (value === null) target.documentElement.removeAttribute(attr);
      else target.documentElement.setAttribute(attr, value);
    }
  };
  syncTheme();
  const observer = new MutationObserver(syncTheme);
  observer.observe(root, { attributes: true, attributeFilter: ["class", "data-theme"] });
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
}

const PipContext = createContext<{ open: boolean; requestFloat(): void } | null>(null);

export function useVoicePip() {
  return useContext(PipContext);
}

export function useVoicePipOpen(): boolean {
  return useContext(PipContext)?.open ?? false;
}

interface PipTarget {
  id: string;
  child: Window;
}

export function VoicePipProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [target, setTarget] = useState<PipTarget | null>(null);
  const request = useRef<AbortController | null>(null);
  const close = useCallback(() => {
    const current = request.current;
    if (!current) return;
    request.current = null;
    current.abort();
    setTarget(null);
  }, []);
  useLayoutEffect(() => {
    // Cancel a pending or open PiP window on stop, active session change, or re-expanding the stage.
    const unsubscribe = useVoicePilotStore.subscribe((next, previous) => {
      const id = next.activeSessionId;
      if (id !== previous.activeSessionId) {
        close();
        return;
      }
      if (
        id &&
        next.bySessionId[id]?.viewMode === "expanded" &&
        previous.bySessionId[id]?.viewMode !== "expanded"
      ) {
        close();
      }
    });
    window.addEventListener("pagehide", close);
    return () => {
      window.removeEventListener("pagehide", close);
      unsubscribe();
      close();
    };
  }, [close]);

  function expandInApp(sessionId: string) {
    close();
    window.focus();
    useVoicePilotStore.getState().patch(sessionId, { viewMode: "expanded" });
    void navigate(chatRoute(sessionId, "json", useAppStore.getState().selectedProxyId));
  }

  async function requestFloat() {
    if (request.current) return;
    const id = useVoicePilotStore.getState().activeSessionId;
    const api = desktopPip();
    if (!id || !api) return;
    const lifetime = new AbortController();
    request.current = lifetime;
    const { signal } = lifetime;
    try {
      const child = await api.requestWindow({ width: 340, height: 220 });
      if (signal.aborted) {
        child.close();
        return;
      }
      let nativeClose = false;
      const hidden = () => {
        nativeClose = true;
        if (useVoicePilotStore.getState().activeSessionId === id) {
          expandInApp(id);
        } else {
          close();
        }
      };
      child.addEventListener("pagehide", hidden);
      signal.addEventListener(
        "abort",
        () => {
          child.removeEventListener("pagehide", hidden);
          if (!nativeClose && !child.closed) child.close();
        },
        { once: true },
      );
      styleWindow(child.document, signal);
      setTarget({ id, child });
    } catch {
      // Seamless fallback: if OS PiP is blocked or unavailable, the in-page floating capsule renders automatically.
      if (!signal.aborted) close();
    }
  }
  return (
    <PipContext.Provider value={{ open: !!target, requestFloat }}>
      {children}
      {target &&
        createPortal(
          <PipPanel sessionId={target.id} onExpand={() => expandInApp(target.id)} />,
          target.child.document.body,
        )}
    </PipContext.Provider>
  );
}

function PipPanel({ sessionId, onExpand }: { sessionId: string; onExpand(): void }) {
  const controls = useVoicePilotControls();
  const title = useVoiceTitle(sessionId);
  const { phase, caption, paused, retry, awaiting, toggle, ToggleIcon } =
    useVoiceDisplay(sessionId);

  return (
    <section
      data-slot="voice-pilot-pip"
      data-phase={phase}
      aria-label="实时语音"
      className="dev-voice-surface flex h-dvh min-h-36 flex-col bg-card px-4 pt-2 pb-3.5 text-card-foreground"
    >
      <header className="flex shrink-0 items-center gap-2">
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium" title={title}>
          {title}
        </h1>
        <VoiceAgentStatus sessionId={sessionId} />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          data-slot="voice-pilot-expand"
          aria-label="展开面板"
          title="展开面板"
          onClick={onExpand}
          className="-mr-2 min-h-11 min-w-11 rounded-full"
        >
          <ArrowUpRight className="size-4" aria-hidden="true" />
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-secondary text-[var(--voice-ink)]">
          <VoiceWaveform sessionId={sessionId} compact />
        </span>
        <div className="min-w-0 flex-1">
          <p className="max-h-11 overflow-y-auto text-sm leading-[22px] [overflow-wrap:anywhere]">
            {caption}
          </p>
          {!retry && !awaiting && <VoicePilotDraft sessionId={sessionId} compact />}
        </div>
      </div>
      <footer className="grid shrink-0 grid-cols-2 gap-3">
        <Button
          type="button"
          data-slot="voice-pilot-primary-toggle"
          aria-pressed={retry ? undefined : paused}
          className="dev-voice-primary min-h-11 w-full rounded-xl text-sm font-medium"
          onClick={controls?.togglePause}
        >
          <ToggleIcon className="size-4" aria-hidden="true" />
          {toggle}
        </Button>
        <Button
          type="button"
          data-slot="voice-pilot-stop"
          variant="destructive"
          className="dev-voice-end min-h-11 w-full rounded-xl text-sm font-medium"
          onClick={controls?.stop}
        >
          <PhoneOff className="size-4" aria-hidden="true" />
          结束语音
        </Button>
      </footer>
    </section>
  );
}
