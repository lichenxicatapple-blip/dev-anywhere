import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Settings } from "lucide-react";
import { SidebarToggle } from "./sidebar-toggle";
import { BrandMark } from "@/components/brand/brand-mark";
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  useAppStore,
} from "@/stores/app-store";
import { ProxySwitcher } from "@/components/proxy/proxy-switcher";
import { SessionList, CreateSessionButton } from "@/components/session/session-list";
import { SettingsDialog } from "@/components/shell/settings-dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useScrollBoundaryGuard } from "@/hooks/use-scroll-boundary-guard";
import { cn } from "@/lib/utils";

interface SidebarProps {
  className?: string;
}

export function Sidebar({ className }: SidebarProps) {
  const collapsed = useAppStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  const setSidebarWidth = useAppStore((s) => s.setSidebarWidth);
  const resetSidebarWidth = useAppStore((s) => s.resetSidebarWidth);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : MAX_SIDEBAR_WIDTH * 2,
  );
  const navRef = useRef<HTMLElement | null>(null);
  const stopResizeRef = useRef<(() => void) | null>(null);
  const scrollBoundaryGuard = useScrollBoundaryGuard();
  const effectiveMaxWidth = clampSidebarWidth(MAX_SIDEBAR_WIDTH, viewportWidth);
  const effectiveSidebarWidth = clampSidebarWidth(sidebarWidth, viewportWidth);

  useEffect(() => {
    const syncViewportWidth = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", syncViewportWidth);
    return () => {
      window.removeEventListener("resize", syncViewportWidth);
      stopResizeRef.current?.();
    };
  }, []);

  useEffect(() => {
    if (collapsed) stopResizeRef.current?.();
  }, [collapsed]);

  function handleResizePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (collapsed || event.button !== 0 || event.isPrimary === false) return;
    event.preventDefault();
    event.stopPropagation();
    if (document.activeElement instanceof HTMLElement) {
      if (document.activeElement.classList.contains("xterm-helper-textarea")) {
        document.activeElement.blur();
      }
    }

    stopResizeRef.current?.();
    const handle = event.currentTarget;
    const nav = navRef.current;
    const startX = event.clientX;
    const measuredWidth = nav ? nav.getBoundingClientRect().width : 0;
    const startWidth = measuredWidth > 0 ? measuredWidth : sidebarWidth;
    let latestWidth = clampSidebarWidth(startWidth, window.innerWidth);
    let rafId = 0;

    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // jsdom and synthetic events may not register active pointers for capture.
    }

    document.documentElement.dataset.sidebarResizing = "true";
    setResizing(true);

    const controller = new AbortController();
    const applyWidth = (width: number) => {
      nav?.style.setProperty("--dev-sidebar-width", `${width}px`);
    };

    const finish = (commit: boolean) => {
      if (controller.signal.aborted) return;
      controller.abort();
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      delete document.documentElement.dataset.sidebarResizing;
      setResizing(false);
      stopResizeRef.current = null;
      try {
        if (handle.hasPointerCapture(event.pointerId)) {
          handle.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore if pointer capture was already released.
      }
      if (commit) {
        applyWidth(latestWidth);
        setSidebarWidth(latestWidth);
      } else {
        applyWidth(sidebarWidth);
      }
    };

    stopResizeRef.current = () => finish(false);

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== event.pointerId) return;
      latestWidth = clampSidebarWidth(startWidth + (moveEvent.clientX - startX), window.innerWidth);
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          applyWidth(latestWidth);
        });
      }
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== event.pointerId) return;
      latestWidth = clampSidebarWidth(startWidth + (upEvent.clientX - startX), window.innerWidth);
      finish(true);
    };
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== event.pointerId) return;
      finish(true);
    };
    const onWindowBlur = (blurEvent: FocusEvent) => {
      if (blurEvent.target === window) finish(true);
    };

    const opts = { signal: controller.signal };
    window.addEventListener("pointermove", onMove, opts);
    window.addEventListener("pointerup", onUp, opts);
    window.addEventListener("pointercancel", onCancel, opts);
    handle.addEventListener("lostpointercapture", onCancel, opts);
    window.addEventListener("blur", onWindowBlur, opts);
  }

  function handleResizeKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const currentWidth = clampSidebarWidth(sidebarWidth, window.innerWidth);
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setSidebarWidth(clampSidebarWidth(currentWidth - 16, window.innerWidth));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setSidebarWidth(clampSidebarWidth(currentWidth + 16, window.innerWidth));
    } else if (event.key === "Home" || event.key === "0") {
      event.preventDefault();
      resetSidebarWidth();
    }
  }

  return (
    <>
      <nav
        ref={navRef}
        className={cn(
          "dev-sidebar-shell group/sidebar relative shrink-0 overflow-visible",
          className,
        )}
        style={{ "--dev-sidebar-width": `${sidebarWidth}px` } as CSSProperties}
        aria-label="侧边栏"
        aria-hidden={collapsed ? true : undefined}
        inert={collapsed ? true : undefined}
        data-slot="sidebar"
        data-collapsed={collapsed ? "true" : "false"}
        data-resizing={resizing ? "true" : undefined}
        {...scrollBoundaryGuard}
      >
        <div className="dev-sidebar-viewport">
          <div
            className="dev-sidebar-panel pt-[env(safe-area-inset-top)]"
            data-slot="sidebar-panel"
          >
            <div className="dev-sidebar-content">
              <div className="px-3 pt-2.5 pb-1.5" data-slot="sidebar-proxy-switcher">
                <div className="flex items-center justify-between gap-2">
                  <BrandMark className="text-[13px]" slot="sidebar-brand" />
                  <SidebarToggle placement="sidebar" />
                </div>
                <div className="mt-1.5">
                  <ProxySwitcher layout="dropdown" variant="sidebarChrome" />
                </div>
              </div>

              <div
                className="flex min-h-0 flex-1 flex-col overflow-hidden"
                data-slot="sidebar-session-list"
              >
                <div className="flex-1 min-h-0">
                  <SessionList layout="sidebar" />
                </div>
              </div>

              <div
                className="flex shrink-0 gap-2 px-2 pb-[calc(var(--dev-safe-area-bottom,env(safe-area-inset-bottom))+0.5rem)] pt-2"
                data-slot="sidebar-new-session"
              >
                <div className="min-w-0 flex-1">
                  <CreateSessionButton />
                </div>
                <div className="min-w-0 flex-1">
                  <SidebarSettingsButton onClick={() => setSettingsOpen(true)} />
                </div>
              </div>
            </div>
          </div>
        </div>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整侧边栏宽度"
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={effectiveMaxWidth}
          aria-valuenow={effectiveSidebarWidth}
          tabIndex={collapsed ? -1 : 0}
          title={`拖动调整宽度，双击恢复默认 (${DEFAULT_SIDEBAR_WIDTH}px)`}
          data-slot="sidebar-resize-handle"
          data-resizing={resizing ? "true" : undefined}
          onPointerDown={handleResizePointerDown}
          onDoubleClick={(event) => {
            event.preventDefault();
            resetSidebarWidth();
          }}
          onKeyDown={handleResizeKeyDown}
          className="group/resize absolute top-0 bottom-0 -right-[4px] z-20 hidden w-[9px] cursor-col-resize touch-none select-none outline-none focus-visible:ring-0 md:block"
        >
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-y-0 left-[4px] w-[2px] transition-colors",
              resizing
                ? "bg-primary"
                : "bg-transparent group-hover/resize:bg-primary/55 group-focus-visible/resize:bg-primary/70",
            )}
          />
        </div>
      </nav>
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </>
  );
}

function SidebarSettingsButton({ onClick }: { onClick: () => void }) {
  return (
    <Tooltip delayDuration={500}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label="设置"
          data-slot="sidebar-settings-trigger"
          onClick={onClick}
          className={cn(
            "inline-flex items-center justify-center shrink-0 border text-muted-foreground outline-none transition-[color,background-color,border-color,transform] duration-[var(--duration-press)] ease-[var(--ease-out)] active:not-disabled:scale-[0.97]",
            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
            "h-[46px] w-full gap-2 rounded-[12px] border-border/80 bg-background/85 pointer-fine:hover:border-foreground/15 pointer-fine:hover:bg-accent pointer-fine:hover:text-foreground",
          )}
        >
          <Settings className="size-4" aria-hidden="true" />
          <span className="truncate text-sm font-medium">设置</span>
        </button>
      </TooltipTrigger>
      <TooltipContent
        side="top"
        sideOffset={10}
        hideArrow
        className="border border-border/80 bg-card/95 px-2.5 py-1 text-muted-foreground shadow-sm backdrop-blur"
      >
        设置
      </TooltipContent>
    </Tooltip>
  );
}
