import {
  Check,
  ChevronDown,
  Columns2,
  GitBranch,
  Maximize2,
  Minimize2,
  RefreshCw,
  Rows2,
  X,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  type TransitionEvent,
} from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/lib/utils";
import {
  EMPTY_SOURCE_CONTROL,
  fileKey,
  useSourceControlStore,
} from "@/stores/source-control-store";
import { IconButton, Notice, ResizeHandle } from "./controls";
import { DiffReader } from "./diff-reader";
import { buildGroups, FileBrowser, TreeMenu, TreeToggle } from "./file-browser";
import type { HunkNavigation } from "./text-diff";
import "./source-control.css";

interface PanelProps {
  sessionId: string;
  mode: "json" | "pty";
  mobile: boolean;
  compact: boolean;
  available: number;
  connected: boolean;
  closing?: boolean;
  scrimRef?: RefObject<HTMLDivElement | null>;
  onExitEnd?: () => void;
}

const EDGE_SWIPE_PX = 28;
const SWIPE_LOCK_PX = 8;
const SWIPE_CANCEL_VERTICAL_PX = 10;
const SWIPE_MIN_FLICK_PX = 36;
const SWIPE_VELOCITY_THRESHOLD = 0.35;
const EASE_OUT_CSS = "cubic-bezier(0.23, 1, 0.32, 1)";

interface EdgeSwipe {
  pointerId: number;
  startX: number;
  startY: number;
  startTime: number;
  locked: boolean;
  target: HTMLElement;
  kind: "panel" | "reader" | "commit";
  width: number;
  dx: number;
}

function prefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function slideElement(node: HTMLElement | null, dx: number, duration: number, opacity: number) {
  if (!node || typeof node.animate !== "function") return null;
  if (prefersReducedMotion()) {
    return node.animate([{ opacity: 0.72 }, { opacity: 1 }], {
      duration: 120,
      easing: EASE_OUT_CSS,
    });
  }
  return node.animate(
    [
      { opacity, transform: `translateX(${dx}px)` },
      { opacity: 1, transform: "translateX(0)" },
    ],
    { duration, easing: EASE_OUT_CSS },
  );
}

export default function SourceControlPanel({
  sessionId: id,
  mode,
  mobile,
  compact,
  available,
  connected,
  closing = false,
  scrimRef,
  onExitEnd,
}: PanelProps) {
  const session = useSourceControlStore((s) => s.bySessionId[id] ?? EMPTY_SOURCE_CONTROL);
  const { configure, setOpen, refresh, selectWorktree, selectFile, selectCommit } =
    useSourceControlStore.getState();
  const {
    view,
    treeWidth,
    layout,
    maximized,
    width: preferred,
  } = useSourceControlStore((s) => s.preferences);
  const coarse = useMediaQuery("(any-pointer: coarse), (hover: none)");
  const touch = mobile || coarse;
  const panel = useRef<HTMLElement>(null);
  const browserRef = useRef<HTMLDivElement>(null);
  const navigation = useRef<HunkNavigation>(null);
  const swipe = useRef<EdgeSwipe | null>(null);
  const navPrev = useRef<{
    section: string;
    oid: string | undefined;
    key: string | undefined;
    index: number;
  } | null>(null);
  const navAnim = useRef<Animation | null>(null);
  const [entered, setEntered] = useState(() => !mobile || prefersReducedMotion());
  const overlay = compact || maximized;
  const maxWidth = Math.max(360, available - 320);
  const width = overlay
    ? available
    : Math.round(
        Math.min(maxWidth, preferred ?? Math.max(360, Math.min(window.innerWidth * 0.52, 720))),
      );
  const wide = !mobile && (width >= 760 || (maximized && width >= 660));
  const readerWidth = width - (wide ? treeWidth : 0);
  const split = !mobile && (layout === "split" || (layout === "auto" && readerWidth >= 640));
  const { selectedFile: item, selectedCommitOid: oid, status, errors, section } = session;
  const commitFiles = oid ? session.commitFilesByOid[oid]?.files : undefined;
  const { groups, files } = useMemo(
    () => buildGroups(status, oid, commitFiles, view),
    [status, oid, commitFiles, view],
  );
  const key = item && fileKey(item);
  const index = useMemo(
    () => (key ? files.findIndex((file) => fileKey(file) === key) : -1),
    [files, key],
  );
  const branch = status?.branch;
  const branchName =
    branch?.detached && branch.oid ? branch.oid.slice(0, 8) : (branch?.head ?? status?.repoName);
  const worktrees = session.worktrees;
  const canSwitchWorktree = (worktrees?.length ?? 0) >= 2;
  const activeWorktreePath = session.selectedWorktreePath;
  const activeWorktree = worktrees?.find((wt) =>
    activeWorktreePath ? wt.path === activeWorktreePath : wt.current,
  );
  const headerLabel =
    branchName ??
    (activeWorktree
      ? (activeWorktree.branch ?? activeWorktree.oid?.slice(0, 8) ?? activeWorktree.name)
      : activeWorktreePath?.split("/").filter(Boolean).pop());

  useEffect(() => {
    if (!mobile || entered) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [mobile, entered]);

  useLayoutEffect(() => {
    if (closing) return;
    if (panel.current?.style.transform) panel.current.style.transform = "";
    if (scrimRef?.current?.style.opacity) scrimRef.current.style.opacity = "";
    panel.current?.focus({ preventScroll: true });
  }, [closing, scrimRef]);
  useLayoutEffect(() => {
    if (closing) return;
    // Returning to the document body on a file switch can send the next
    // keyboard shortcut straight to xterm on a touch device.
    const node = panel.current;
    if (!node) return;
    const active = document.activeElement;
    if (
      !active ||
      active === document.body ||
      (!wide && key && active.closest('[data-slot="source-control-file"]'))
    ) {
      node.focus({ preventScroll: true });
    }
  }, [key, oid, wide, closing]);
  useLayoutEffect(() => {
    const prev = navPrev.current;
    navPrev.current = { section, oid, key, index };
    if (!prev || wide || closing) return;
    navAnim.current?.cancel();
    navAnim.current = null;
    if (key && !prev.key) {
      const reader = panel.current?.querySelector<HTMLElement>(
        '[data-slot="source-control-reader"]',
      );
      navAnim.current = slideElement(reader ?? null, 22, 210, 0.35);
    } else if (key && prev.key && key !== prev.key && index >= 0 && prev.index >= 0) {
      const reader = panel.current?.querySelector<HTMLElement>(
        '[data-slot="source-control-reader"]',
      );
      const dx = index > prev.index ? 12 : -12;
      navAnim.current = slideElement(reader ?? null, dx, 150, 0.65);
    } else if (!key && prev.key) {
      navAnim.current = slideElement(browserRef.current, -18, 190, 0.45);
    } else if (oid && !prev.oid) {
      navAnim.current = slideElement(browserRef.current, 20, 200, 0.4);
    } else if (!oid && prev.oid) {
      navAnim.current = slideElement(browserRef.current, -18, 190, 0.45);
    } else if (section !== prev.section && !key && !oid) {
      const dx = section === "commits" ? 14 : -14;
      navAnim.current = slideElement(browserRef.current, dx, 180, 0.55);
    }
    return () => {
      navAnim.current?.cancel();
    };
  }, [wide, closing, section, oid, key, index]);
  useEffect(() => {
    if (!connected || !wide || item || session.pending.status || !files.length) return;
    if (section === "commits" && !oid) return;
    // The first invocation may already have selected a file in StrictMode.
    if (!useSourceControlStore.getState().bySessionId[id]?.selectedFile)
      void selectFile(id, files[0]);
  }, [connected, wide, id, item, section, oid, files, selectFile, session.pending.status]);

  function close() {
    setOpen(id, false);
  }
  function step(direction: 1 | -1) {
    if (!item && !wide && section === "commits" && !oid) return;
    const next = files[index + direction];
    if (next) void selectFile(id, next);
  }
  function resetSwipeStyles(state: EdgeSwipe) {
    state.target.removeAttribute("data-swiping");
    state.target.style.transform = "";
    if (state.kind === "panel" && scrimRef?.current) {
      scrimRef.current.removeAttribute("data-swiping");
      scrimRef.current.style.opacity = "";
    }
  }
  function onPointerDown(event: PointerEvent<HTMLElement>) {
    if (!mobile || closing || swipe.current || event.button !== 0) return;
    if (event.clientX > EDGE_SWIPE_PX) return;
    const node = event.target;
    if (node instanceof Element && node.closest('.sc-curtain, [role="slider"], .sc-resize')) {
      return;
    }
    const kind: EdgeSwipe["kind"] = item ? "reader" : oid ? "commit" : "panel";
    const target =
      kind === "panel"
        ? panel.current
        : kind === "reader"
          ? panel.current?.querySelector<HTMLElement>('[data-slot="source-control-reader"]')
          : browserRef.current;
    if (!target) return;
    swipe.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: event.timeStamp,
      locked: false,
      target,
      kind,
      width: Math.max(target.getBoundingClientRect().width, window.innerWidth, 1),
      dx: 0,
    };
  }
  function onPointerMove(event: PointerEvent<HTMLElement>) {
    const state = swipe.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const rawDx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (!state.locked) {
      if (Math.abs(dy) > SWIPE_CANCEL_VERTICAL_PX && Math.abs(dy) >= Math.abs(rawDx)) {
        swipe.current = null;
        return;
      }
      if (Math.abs(rawDx) < SWIPE_LOCK_PX || Math.abs(rawDx) <= Math.abs(dy) * 1.25) return;
      state.locked = true;
      state.target.setAttribute("data-swiping", "true");
      if (state.kind === "panel" && scrimRef?.current) {
        scrimRef.current.setAttribute("data-swiping", "true");
      }
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const dx = rawDx >= 0 ? rawDx : rawDx * 0.2;
    state.dx = dx;
    state.target.style.transform = `translateX(${dx}px)`;
    if (state.kind === "panel" && scrimRef?.current) {
      const progress = Math.min(1, Math.max(0, dx / state.width));
      scrimRef.current.style.opacity = String(1 - progress);
    }
  }
  function finishSwipe(event: PointerEvent<HTMLElement>, cancelled: boolean) {
    const state = swipe.current;
    if (!state || event.pointerId !== state.pointerId) return;
    swipe.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!state.locked) return;
    const elapsed = event.timeStamp - state.startTime;
    const threshold = Math.min(state.width * 0.35, 140);
    const isFlick =
      elapsed >= 16 &&
      elapsed <= 600 &&
      state.dx >= SWIPE_MIN_FLICK_PX &&
      state.dx / elapsed > SWIPE_VELOCITY_THRESHOLD;
    const commit = !cancelled && (state.dx >= threshold || isFlick);
    if (!commit) {
      resetSwipeStyles(state);
      return;
    }
    if (state.kind === "panel") {
      state.target.removeAttribute("data-swiping");
      state.target.style.transform = "translateX(100%)";
      if (scrimRef?.current) {
        scrimRef.current.removeAttribute("data-swiping");
        scrimRef.current.style.opacity = "0";
      }
      close();
    } else {
      resetSwipeStyles(state);
      if (state.kind === "reader") void selectFile(id);
      else void selectCommit(id);
    }
  }
  function onTransitionEnd(event: TransitionEvent<HTMLElement>) {
    if (closing && event.target === panel.current && event.propertyName === "transform") {
      onExitEnd?.();
    }
  }
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !event.currentTarget.contains(target) ||
      event.defaultPrevented ||
      target.closest(
        'input,textarea,select,[contenteditable="true"],[role="menu"],[role="slider"],.xterm',
      ) ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (event.key === "Escape" && !event.altKey) {
      if (maximized && !compact) configure({ maximized: false });
      else if (mobile && item) void selectFile(id);
      else if (mobile && oid) void selectCommit(id);
      else close();
    } else if (event.altKey) {
      if (event.key === "ArrowDown") step(1);
      else if (event.key === "ArrowUp") step(-1);
      else return;
    } else if (event.key === "j") step(1);
    else if (event.key === "k") step(-1);
    else if (event.key === "[") navigation.current?.jump(-1);
    else if (event.key === "]") navigation.current?.jump(1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <aside
      ref={panel}
      aria-label="源代码管理"
      aria-hidden={closing || undefined}
      tabIndex={-1}
      className="sc-panel"
      data-slot="source-control-panel"
      data-mobile={mobile}
      data-overlay={overlay}
      data-wide={wide}
      data-touch={touch}
      data-maximized={maximized && !mobile}
      data-entered={entered}
      data-closing={closing}
      inert={closing}
      style={overlay ? undefined : { width }}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finishSwipe(event, false)}
      onPointerCancel={(event) => finishSwipe(event, true)}
      onTransitionEnd={onTransitionEnd}
    >
      {!overlay && (
        <ResizeHandle
          label="调整源代码管理宽度"
          edge="left"
          min={360}
          max={maxWidth}
          value={width}
          onChange={(value) => configure({ width: value })}
          reset={() => configure({ width: undefined })}
        />
      )}
      {(!mobile || !item) && (
        <header className="sc-bar" data-slot="source-control-toolbar">
          {canSwitchWorktree && worktrees ? (
            <div className="flex min-w-0 flex-1 items-center">
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    data-slot="source-control-worktree-trigger"
                    aria-label="切换 worktree"
                    title={activeWorktree?.path ?? branch?.upstream ?? headerLabel}
                    className="sc-button sc-worktree-trigger mx-1 min-w-0 max-w-full shrink justify-start gap-1.5 rounded-md px-2 text-sm"
                  >
                    <GitBranch className="size-4 shrink-0 sc-secondary" />
                    <bdi className="min-w-0 truncate font-medium">
                      {headerLabel || "源代码管理"}
                    </bdi>
                    {branch && (branch.ahead > 0 || branch.behind > 0) && (
                      <span className="sc-secondary flex shrink-0 gap-1 text-xs tabular-nums">
                        {branch.ahead > 0 && <span>↑{branch.ahead}</span>}
                        {branch.behind > 0 && <span>↓{branch.behind}</span>}
                      </span>
                    )}
                    <ChevronDown className="size-3.5 shrink-0 sc-secondary" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="sc-menu max-h-[60dvh] w-64 max-w-[85vw] overflow-y-auto overscroll-contain"
                >
                  {worktrees.map((wt) => {
                    const label = wt.branch ?? wt.oid?.slice(0, 8) ?? wt.name;
                    const selected = activeWorktreePath
                      ? wt.path === activeWorktreePath
                      : !!wt.current;
                    return (
                      <DropdownMenuItem
                        key={wt.path}
                        title={wt.path}
                        className="flex items-center gap-2"
                        onSelect={() => void selectWorktree(id, wt.current ? undefined : wt.path)}
                      >
                        <GitBranch className="size-4 shrink-0 sc-secondary" />
                        <div className="min-w-0 flex-1">
                          <bdi className="block truncate font-medium">{label}</bdi>
                          {wt.name !== label && (
                            <bdi className="sc-secondary block truncate text-xs">{wt.name}</bdi>
                          )}
                        </div>
                        {selected && <Check className="size-4 shrink-0" />}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : (
            <div
              className="mx-2 flex min-w-0 flex-1 items-center gap-2 text-sm"
              title={branch?.upstream ?? branchName}
            >
              <GitBranch className="size-4 shrink-0 sc-secondary" />
              <bdi className="min-w-0 truncate font-medium">{branchName || "源代码管理"}</bdi>
              {branch && (branch.ahead > 0 || branch.behind > 0) && (
                <span className="sc-secondary flex shrink-0 gap-1 text-xs tabular-nums">
                  {branch.ahead > 0 && <span>↑{branch.ahead}</span>}
                  {branch.behind > 0 && <span>↓{branch.behind}</span>}
                </span>
              )}
            </div>
          )}
          {!mobile && (
            <>
              <TreeToggle />
              <IconButton
                label={split ? "单栏差异" : "双栏差异"}
                onClick={() => configure({ layout: split ? "unified" : "split" })}
              >
                {split ? <Rows2 /> : <Columns2 />}
              </IconButton>
            </>
          )}
          {mobile && (section === "changes" || !!oid) && <TreeMenu />}
          <IconButton label="刷新" disabled={!connected} onClick={() => void refresh(id)}>
            <RefreshCw className={cn(session.pending.status && "motion-safe:animate-spin")} />
          </IconButton>
          {!compact && (
            <IconButton
              label={maximized ? "还原" : "最大化"}
              onClick={() => configure({ maximized: !maximized })}
            >
              {maximized ? <Minimize2 /> : <Maximize2 />}
            </IconButton>
          )}
          <IconButton label="关闭源代码管理" onClick={close}>
            <X />
          </IconButton>
        </header>
      )}
      {!connected ? (
        <div className="sc-warning" role="status">
          开发机未连接
        </div>
      ) : (
        status && errors.status && <Notice retry={() => void refresh(id)}>{errors.status}</Notice>
      )}
      <div className="flex min-h-0 flex-1">
        <div
          ref={browserRef}
          data-slot="source-control-browser"
          hidden={!wide && !!item}
          className={cn(
            "relative min-h-0 min-w-0 flex-col",
            wide || !item ? "flex" : "hidden",
            wide ? "shrink-0 border-r border-border" : "flex-1",
          )}
          style={wide ? { width: treeWidth } : undefined}
        >
          <FileBrowser sessionId={id} session={session} groups={groups} wide={wide} />
          {wide && (
            <ResizeHandle
              label="调整文件树宽度"
              edge="right"
              value={treeWidth}
              min={200}
              max={340}
              onChange={(value) => configure({ treeWidth: value })}
              reset={() => configure({ treeWidth: 256 })}
            />
          )}
        </div>
        {item ? (
          <DiffReader
            key={key}
            item={item}
            sessionId={id}
            session={session}
            mode={mode}
            mobile={mobile}
            touch={touch}
            wide={wide}
            compact={compact}
            width={readerWidth}
            split={split}
            index={index}
            count={files.length}
            step={step}
            close={close}
            navigation={navigation}
          />
        ) : (
          wide && (
            <div className="sc-secondary grid flex-1 place-items-center text-sm">
              {status?.available && files.length > 0 && "选择文件查看差异"}
            </div>
          )
        )}
      </div>
    </aside>
  );
}
