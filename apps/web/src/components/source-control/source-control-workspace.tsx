import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useSourceControlSession } from "@/hooks/use-source-control-session";
import { useSourceControlStore } from "@/stores/source-control-store";

const SourceControlPanel = lazy(() => import("./source-control-panel"));
const MOBILE_EXIT_FALLBACK_MS = 240;

function prefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function SourceControlWorkspace({
  sessionId,
  mode,
  enabled,
  children,
}: {
  sessionId: string;
  mode: "json" | "pty";
  enabled: boolean;
  children: ReactNode;
}) {
  const encrypted = useSourceControlSession(sessionId, enabled);
  const open = useSourceControlStore((s) => encrypted && !!s.bySessionId[sessionId]?.open);
  const setOpen = useSourceControlStore((s) => s.setOpen);
  const maximized = useSourceControlStore((s) => s.preferences.maximized);
  const mobile = useMediaQuery("(max-width: 767.98px)");
  const host = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(window.innerWidth);
  const [retained, setRetained] = useState<{ sessionId: string; open: boolean } | null>(null);

  // Retain only mobile exit frames so reopening mid-exit reverses smoothly
  // while desktop Escape, encryption loss and session switches stay instant.
  if (open && encrypted) {
    if (!retained || retained.sessionId !== sessionId || !retained.open) {
      setRetained({ sessionId, open: true });
    }
  } else if (retained?.open) {
    const animateExit =
      mobile && encrypted && retained.sessionId === sessionId && !prefersReducedMotion();
    setRetained(animateExit ? { sessionId, open: false } : null);
  } else if (retained && (!mobile || !encrypted || retained.sessionId !== sessionId)) {
    setRetained(null);
  }

  const closing = !!retained && !retained.open && !open;
  const present = (open && encrypted) || closing;

  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => setRetained(null), MOBILE_EXIT_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [closing]);

  useLayoutEffect(() => {
    const node = host.current;
    if (!node || !open || mobile) return;
    const measure = () => setAvailable(node.clientWidth || window.innerWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open, mobile]);

  // The sidebar can leave too little room even on a desktop-sized viewport.
  const compact = mobile || available < 680;
  const covered = open && (compact || maximized);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !open && document.activeElement === document.body) {
      host.current
        ?.querySelector<HTMLButtonElement>('[data-slot="source-control-trigger"]')
        ?.focus({ preventScroll: true });
    }
    wasOpen.current = open;
  }, [open]);
  useLayoutEffect(() => {
    if (!covered || mode !== "pty") return;
    // xterm lives in a sibling layer, outside the inert chat subtree.
    const layer = host.current
      ?.closest("main")
      ?.querySelector<HTMLElement>('[data-slot="pty-keepalive-layer"]');
    if (!layer || layer.inert) return;
    layer.inert = true;
    return () => {
      layer.inert = false;
    };
  }, [covered, mode]);

  return (
    <div ref={host} className="relative flex h-full min-w-0">
      <div className="min-w-0 flex-1" inert={covered}>
        {children}
      </div>
      {present && mobile && (
        <div ref={scrimRef} className="sc-scrim" data-closing={closing} aria-hidden="true" />
      )}
      {present && (
        <Suspense
          fallback={
            <div
              className="absolute inset-y-0 right-0 z-40 grid w-full place-items-center bg-card text-sm data-[covered=false]:max-w-[min(52vw,720px)]"
              data-covered={covered}
            >
              <span role="status">正在读取更改…</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute right-1 top-[env(safe-area-inset-top)] size-11 touch-manipulation select-none duration-100 active:bg-accent"
                aria-label="关闭源代码管理"
                onClick={() => setOpen(sessionId, false)}
              >
                <X aria-hidden="true" />
              </Button>
            </div>
          }
        >
          <SourceControlPanel
            key={sessionId}
            sessionId={sessionId}
            mode={mode}
            mobile={mobile}
            compact={compact}
            available={available}
            connected={enabled}
            closing={closing}
            scrimRef={scrimRef}
            onExitEnd={() => setRetained(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
