import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowUpToLine, ArrowDownToLine, ChevronsUpDown } from "lucide-react";
import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type Ref,
} from "react";
import {
  type buildDiffRows,
  expandGap,
  type DiffLine,
  type DiffRow,
  type DiffSide,
  type LineRange,
  type TextDiff,
} from "@/lib/source-control-diff";
import { useSourceControlStore, type SourceControlSession } from "@/stores/source-control-store";
import { CodeTokens, languageFor } from "./code-tokens";
import { IconButton, Notice } from "./controls";

interface LineProps {
  old?: DiffLine;
  next?: DiffLine;
  language?: string;
  selection?: LineRange;
  mobile: boolean;
  unified: boolean;
  select: (side: DiffSide, number: number, shift: boolean) => void;
}

function CodeLine({ old, next, language, selection, mobile, unified, select }: LineProps) {
  const line = next ?? old;
  if (!line) return <div className="sc-line sc-filler" aria-hidden="true" />;
  const number = selection?.side === "old" ? old?.oldLine : next?.newLine;
  const selected =
    selection &&
    number !== undefined &&
    number >= Math.min(selection.anchor, selection.end) &&
    number <= Math.max(selection.anchor, selection.end);
  function gutter(side: DiffSide, n?: number) {
    if (n === undefined) return <span className="sc-number" />;
    const label = (side === "old" ? "旧" : "新") + "文件第 " + n + " 行";
    return (
      <button
        type="button"
        className="sc-number"
        aria-label={label}
        aria-pressed={!!selected && selection?.side === side}
        onClick={(event) => select(side, n, event.shiftKey)}
      >
        {n}
      </button>
    );
  }
  return (
    <div className="sc-line" data-change={line.type} data-selected={!!selected}>
      <span className="sc-gutter">
        {unified && !mobile ? (
          <>
            {gutter("old", old?.oldLine)}
            {gutter("new", next?.newLine)}
          </>
        ) : next ? (
          gutter("new", next.newLine)
        ) : (
          gutter("old", old?.oldLine)
        )}
      </span>
      <span aria-hidden="true" className="sc-sign">
        {line.type === "add" ? "+" : line.type === "delete" ? "−" : ""}
      </span>
      <CodeTokens text={line.text} language={language} highlight={line.highlight} />
      {line.noNewlineAtEof && (
        <span className="sc-eof" title="文件末尾没有换行符" aria-label="文件末尾没有换行符">
          ↵
        </span>
      )}
    </div>
  );
}

function Gap({
  row,
  mirror,
  expand,
}: {
  row: Extract<DiffRow, { kind: "gap" }>;
  mirror: boolean;
  expand: (direction: "top" | "bottom" | "all") => void;
}) {
  const count = row.count;
  if (mirror && row.expandable) {
    return <div className="sc-gap" aria-hidden="true" />;
  }
  if (!row.expandable || mirror)
    return (
      <div className="sc-gap" aria-hidden={mirror}>
        <span className="truncate px-3">{row.header || count + " 行未更改"}</span>
      </div>
    );
  return (
    <div className="sc-gap">
      <div className="sticky left-0 flex items-center">
        {count > 20 && (
          <IconButton label="向上展开 20 行" onClick={() => expand("bottom")}>
            <ArrowUpToLine />
          </IconButton>
        )}
        <button
          type="button"
          className="sc-button px-2"
          aria-label={"展开全部 " + count + " 行未改动代码"}
          onClick={() => expand("all")}
        >
          <ChevronsUpDown />
          {count} 行未更改
        </button>
        {count > 20 && (
          <IconButton label="向下展开 20 行" onClick={() => expand("top")}>
            <ArrowDownToLine />
          </IconButton>
        )}
      </div>
    </div>
  );
}

export interface HunkNavigation {
  jump: (direction: 1 | -1) => void;
}

interface TextProps {
  sessionId: string;
  diff: TextDiff;
  model: ReturnType<typeof buildDiffRows>;
  session: SourceControlSession;
  path: string;
  split: boolean;
  mobile: boolean;
  touch: boolean;
  wrap: boolean;
  ref: Ref<HunkNavigation>;
}

export function TextDiffView({
  sessionId: id,
  diff,
  model,
  session,
  path,
  split,
  mobile,
  touch,
  wrap,
  ref,
}: TextProps) {
  const scroll = useRef<HTMLDivElement>(null);
  const other = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ side: DiffSide; line: number; offset: number } | null>(null);
  const { expandedHunkGaps: gaps, selection } = session;
  const { selectLine, setExpandedGaps } = useSourceControlStore.getState();
  const { rows, hunkStarts, maxColumns, maxLine } = model;
  const language = model.syntax ? languageFor(path) : undefined;
  const lineHeight = touch ? 28 : 24;
  const gapHeight = touch ? 40 : 34;
  const independent = split && !wrap;
  // Wrapped heights cannot be reused in fixed rows or in the other layout.
  // Changing the key also reattaches measurement refs before the first paint.
  const sizing = (wrap ? (split ? "pair" : "single") : "fixed") + lineHeight + ":";
  const getItemKey = useCallback(
    (index: number) => {
      const row = rows[index];
      const key =
        row.kind === "gap"
          ? "g" + row.index
          : (row.old?.oldLine ?? "") + "-" + (row.new?.newLine ?? "");
      return sizing + key;
    },
    [rows, sizing],
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroll.current,
    estimateSize: (index) => (rows[index].kind === "gap" ? gapHeight : lineHeight),
    getItemKey,
    overscan: 10,
  });
  useLayoutEffect(() => {
    // Keep the same source line in view when a preceding gap expands or
    // paired changes occupy a different number of rows after a layout change.
    const top = anchor.current;
    const viewport = scroll.current;
    if (!viewport) return;
    if (top) {
      const index = rows.findIndex(
        (row) =>
          row.kind === "line" &&
          (top.side === "new" ? row.new?.newLine : row.old?.oldLine) === top.line,
      );
      const offset = index >= 0 && virtualizer.getOffsetForIndex(index, "start");
      if (offset) viewport.scrollTop = offset[0] + top.offset;
    }
    if (other.current) other.current.scrollTop = viewport.scrollTop;
  }, [virtualizer, rows, wrap, lineHeight]);

  function rememberTop(scrollTop: number) {
    const first = virtualizer.getVirtualItemForOffset(scrollTop);
    const row = first && rows[first.index];
    anchor.current = null;
    if (!first || !scrollTop || row?.kind !== "line") return;
    const line = row.new?.newLine ?? row.old?.oldLine;
    if (line)
      anchor.current = { side: row.new ? "new" : "old", line, offset: scrollTop - first.start };
  }

  useImperativeHandle(
    ref,
    () => ({
      jump(direction) {
        const first =
          virtualizer.getVirtualItemForOffset(scroll.current?.scrollTop ?? 0)?.index ?? 0;
        const start = first + Number(rows[first]?.kind === "gap");
        const index =
          direction === 1
            ? hunkStarts.find((i) => i > start)
            : [...hunkStarts].reverse().find((i) => i < start);
        if (index !== undefined) virtualizer.scrollToIndex(index, { align: "start" });
      },
    }),
    [virtualizer, hunkStarts, rows],
  );

  const select: LineProps["select"] = (side, n, shift) =>
    selectLine(id, side, n, shift || (touch && !!selection && selection.anchor === selection.end));
  const lineProps = { language, selection, mobile, unified: !split, select };
  const gutter = touch
    ? Math.max(44, String(maxLine).length * 8 + 12)
    : Math.max(32, String(maxLine).length * 8 + 12);
  const style = {
    "--sc-gutter": gutter + "px",
    "--sc-line": lineHeight + "px",
    "--sc-gap": gapHeight + "px",
    "--sc-extent":
      "calc(" + (gutter * (split || mobile ? 1 : 2) + 32) + "px + " + maxColumns + "ch)",
  } as CSSProperties;

  function viewport(side: DiffSide) {
    const mirror = side === "new";
    return (
      <div
        ref={mirror ? other : scroll}
        className="sc-scroll sc-viewport"
        tabIndex={0}
        aria-label={split ? (mirror ? "修改后代码" : "修改前代码") : "文件差异"}
        onScroll={(event) => {
          if (!mirror) rememberTop(event.currentTarget.scrollTop);
          if (!independent) return;
          const peer = mirror ? scroll.current : other.current;
          if (peer && peer.scrollTop !== event.currentTarget.scrollTop)
            peer.scrollTop = event.currentTarget.scrollTop;
        }}
      >
        <div className="sc-canvas" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index];
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={wrap ? virtualizer.measureElement : undefined}
                className="sc-virtual-row"
                style={{
                  transform: "translateY(" + item.start + "px)",
                  height: wrap ? undefined : item.size,
                }}
              >
                {row.kind === "gap" ? (
                  <Gap
                    row={row}
                    mirror={mirror}
                    expand={(direction) =>
                      setExpandedGaps(id, expandGap(gaps, row.index, direction))
                    }
                  />
                ) : !split ? (
                  <CodeLine {...lineProps} old={row.old} next={row.new} />
                ) : independent ? (
                  <CodeLine
                    {...lineProps}
                    old={mirror ? undefined : row.old}
                    next={mirror ? row.new : undefined}
                  />
                ) : (
                  <>
                    <CodeLine {...lineProps} old={row.old} />
                    <CodeLine {...lineProps} next={row.new} />
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }
  return (
    <>
      {diff.truncated && (
        <div role="status" className="sc-warning">
          差异过大，仅显示部分内容
        </div>
      )}
      {diff.oldMode && diff.newMode && diff.oldMode !== diff.newMode && (
        <div className="sc-secondary px-3 py-1 text-xs">
          文件模式 {diff.oldMode} → {diff.newMode}
        </div>
      )}
      {rows.length ? (
        <div
          data-slot="source-control-text"
          data-layout={split ? "split" : "unified"}
          data-wrap={wrap}
          className="sc-diff"
          style={style}
        >
          {viewport("old")}
          {independent && viewport("new")}
        </div>
      ) : (
        !diff.truncated && <Notice>没有文本更改</Notice>
      )}
    </>
  );
}
