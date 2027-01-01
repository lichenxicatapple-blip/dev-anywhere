import { Columns2, GitBranch, Maximize2, Minimize2, RefreshCw, Rows2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/lib/utils";
import {
  EMPTY_SOURCE_CONTROL,
  fileKey,
  useSourceControlStore,
} from "@/stores/source-control-store";
import { IconButton, Notice, ResizeHandle } from "./controls";
import { DiffReader } from "./diff-reader";
import { buildGroups, FileBrowser, TreeToggle } from "./file-browser";
import type { HunkNavigation } from "./text-diff";
import "./source-control.css";

interface PanelProps {
  sessionId: string;
  mode: "json" | "pty";
  mobile: boolean;
  compact: boolean;
  available: number;
  connected: boolean;
}

export default function SourceControlPanel({
  sessionId: id,
  mode,
  mobile,
  compact,
  available,
  connected,
}: PanelProps) {
  const session = useSourceControlStore((s) => s.bySessionId[id] ?? EMPTY_SOURCE_CONTROL);
  const { configure, setOpen, refresh, selectFile, selectCommit } =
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
  const navigation = useRef<HunkNavigation>(null);
  const [closing, setClosing] = useState(false);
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

  useLayoutEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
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
  }, [key, oid, wide]);
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => setOpen(id, false), 180);
    return () => clearTimeout(timer);
  }, [closing, id, setOpen]);
  useEffect(() => {
    if (!connected || !wide || item || session.pending.status || !files.length) return;
    if (section === "commits" && !oid) return;
    // The first invocation may already have selected a file in StrictMode.
    if (!useSourceControlStore.getState().bySessionId[id]?.selectedFile)
      void selectFile(id, files[0]);
  }, [connected, wide, id, item, section, oid, files, selectFile, session.pending.status]);

  function close() {
    if (mobile && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setClosing(true);
    else setOpen(id, false);
  }
  function step(direction: 1 | -1) {
    if (!item && !wide && section === "commits" && !oid) return;
    const next = files[index + direction];
    if (next) void selectFile(id, next);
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
      tabIndex={-1}
      className="sc-panel"
      data-slot="source-control-panel"
      data-mobile={mobile}
      data-overlay={overlay}
      data-wide={wide}
      data-touch={touch}
      data-maximized={maximized && !mobile}
      data-closing={closing}
      inert={closing}
      style={overlay ? undefined : { width }}
      onKeyDown={onKeyDown}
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
          hidden={!wide && !!item}
          className={cn(
            "relative min-h-0 min-w-0 flex-col",
            wide || !item ? "flex" : "hidden",
            wide ? "shrink-0 border-r border-border" : "flex-1",
          )}
          style={wide ? { width: treeWidth } : undefined}
        >
          <FileBrowser
            sessionId={id}
            session={session}
            groups={groups}
            wide={wide}
            mobile={mobile}
          />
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
