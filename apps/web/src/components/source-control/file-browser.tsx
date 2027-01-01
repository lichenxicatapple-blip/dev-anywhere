import type {
  SourceControlCommitSummary,
  SourceControlDiffTarget,
  SourceControlFileEntry,
} from "@dev-anywhere/shared";
import { ArrowLeft, Check, ChevronRight, Ellipsis, Folder, List, ListTree } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { buildFileRows, type FileTreeRow } from "@/lib/source-control-tree";
import {
  fileKey,
  useSourceControlStore,
  type SelectedFile,
  type SourceControlSession,
} from "@/stores/source-control-store";
import { formatRelativeTime } from "@/utils/relative-time";
import { IconButton, Notice, Stats, StatusBadge } from "./controls";

interface FileGroup {
  target: SourceControlDiffTarget;
  name: string;
  count: number;
  stats: { additions: number; deletions: number } | null;
  rows: FileTreeRow[];
}

function summarizeFileStats(
  entries?: readonly SourceControlFileEntry[],
): { additions: number; deletions: number } | null {
  if (!entries?.length) return null;
  let additions = 0;
  let deletions = 0;
  let counted = false;
  for (const entry of entries) {
    if (entry.additions !== undefined || entry.deletions !== undefined) {
      additions += entry.additions ?? 0;
      deletions += entry.deletions ?? 0;
      counted = true;
    }
  }
  return counted ? { additions, deletions } : null;
}

export function buildGroups(
  status: SourceControlSession["status"],
  oid: string | undefined,
  commitFiles: SourceControlFileEntry[] | undefined,
  view: "tree" | "list",
) {
  const groups: FileGroup[] = [];
  const files: SelectedFile[] = [];
  function add(target: SourceControlDiffTarget, name: string, entries?: SourceControlFileEntry[]) {
    if (!entries?.length) return;
    const rows = buildFileRows(entries, view);
    groups.push({
      target,
      name,
      rows,
      count: entries.length,
      stats: summarizeFileStats(entries),
    });
    for (const row of rows) if (row.kind === "file") files.push({ target, file: row.file });
  }
  if (oid) add({ kind: "commit", oid }, "", commitFiles);
  else {
    add({ kind: "staged" }, "暂存", status?.staged);
    add({ kind: "unstaged" }, "更改", status?.unstaged);
  }
  return { groups, files };
}

const Files = memo(function Files({
  group,
  selected,
  flat,
  sessionId,
  truncated,
}: {
  group: FileGroup;
  selected?: SelectedFile;
  flat: boolean;
  sessionId: string;
  truncated?: boolean;
}) {
  const selectFile = useSourceControlStore((s) => s.selectFile);
  const [closed, setClosed] = useState(new Set<string>());
  const [collapsed, setCollapsed] = useState(false);
  const active = selected && fileKey(selected);
  let hiddenDepth = Infinity;
  return (
    <section aria-label={group.name || "提交文件"}>
      {group.name && (
        <h3 className="sc-group">
          <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
            <ChevronRight className="sc-chevron size-4 shrink-0" data-open={!collapsed} />
            {group.name}
            <span className="sc-group-count">{group.count}</span>
            {group.stats && (
              <span
                className="sc-group-stats"
                data-slot="source-control-group-stats"
                title={truncated ? "仅统计已显示文件" : undefined}
              >
                <Stats file={group.stats} />
              </span>
            )}
          </button>
        </h3>
      )}
      {!collapsed && (
        <div className={group.name ? "sc-group-items" : undefined}>
          {group.rows.map((row) => {
            if (row.depth > hiddenDepth) return null;
            hiddenDepth = Infinity;
            const style = {
              paddingInlineStart: (group.name ? 26 : 10) + Math.min(row.depth, 6) * 12,
            };
            if (row.kind === "folder") {
              const collapsed = closed.has(row.path);
              if (collapsed) hiddenDepth = row.depth;
              return (
                <button
                  type="button"
                  key={"folder" + row.path}
                  className="sc-row"
                  style={style}
                  aria-expanded={!collapsed}
                  title={row.path}
                  onClick={() => {
                    const next = new Set(closed);
                    if (collapsed) next.delete(row.path);
                    else next.add(row.path);
                    setClosed(next);
                  }}
                >
                  <ChevronRight className="sc-chevron size-4 shrink-0" data-open={!collapsed} />
                  <Folder className="size-4 shrink-0 sc-secondary" />
                  <span className="truncate">{row.name}</span>
                </button>
              );
            }
            const item = { target: group.target, file: row.file };
            const key = fileKey(item);
            const { path, oldPath } = row.file;
            const title = oldPath ? oldPath + " → " + path : path;
            return (
              <button
                type="button"
                key={key}
                data-slot="source-control-file"
                aria-current={key === active ? "true" : undefined}
                className="sc-row"
                style={style}
                title={title}
                aria-label={title}
                onClick={() => void selectFile(sessionId, item)}
              >
                <StatusBadge status={row.file.status} />
                <span className="flex min-w-0 flex-1 items-baseline gap-2">
                  <bdi className="min-w-0 truncate">{row.name}</bdi>
                  {oldPath ? (
                    <bdi className="sc-secondary max-w-[45%] truncate text-xs">← {oldPath}</bdi>
                  ) : (
                    flat &&
                    row.directory && (
                      <bdi className="sc-secondary max-w-[45%] truncate text-xs">
                        {row.directory}
                      </bdi>
                    )
                  )}
                </span>
                <Stats file={row.file} />
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
});

function Commits({
  commits,
  onSelect,
}: {
  commits: SourceControlCommitSummary[];
  onSelect: (oid: string) => void;
}) {
  if (!commits.length) return <Notice>暂无提交</Notice>;
  return commits.map((commit) => (
    <button
      type="button"
      key={commit.oid}
      data-commit={commit.oid}
      className="sc-row py-2"
      title={commit.subject}
      onClick={() => onSelect(commit.oid)}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <bdi className="truncate font-medium">{commit.subject || commit.shortOid}</bdi>
        <span className="sc-secondary flex items-center gap-2 text-xs">
          <bdi className="truncate">{commit.authorName}</bdi>
          <span className="shrink-0">{formatRelativeTime(commit.authoredAt)}</span>
          <span className="ml-auto font-mono">{commit.shortOid}</span>
        </span>
      </span>
    </button>
  ));
}

export function TreeToggle() {
  const tree = useSourceControlStore((s) => s.preferences.view === "tree");
  const configure = useSourceControlStore((s) => s.configure);
  return (
    <IconButton
      label={tree ? "平铺列表" : "树形视图"}
      onClick={() => configure({ view: tree ? "list" : "tree" })}
    >
      {tree ? <List /> : <ListTree />}
    </IconButton>
  );
}

export function TreeMenu() {
  const tree = useSourceControlStore((s) => s.preferences.view === "tree");
  const configure = useSourceControlStore((s) => s.configure);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <IconButton label="更多视图操作">
          <Ellipsis />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="sc-menu min-w-40 overscroll-contain">
        <DropdownMenuItem onSelect={() => configure({ view: tree ? "list" : "tree" })}>
          <ListTree />
          树形视图{tree && <Check className="ml-auto" />}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface BrowserProps {
  sessionId: string;
  session: SourceControlSession;
  groups: FileGroup[];
  wide: boolean;
}

export function FileBrowser({ sessionId: id, session, groups, wide }: BrowserProps) {
  const { status, section, selectedCommitOid: oid, selectedFile, errors, pending } = session;
  const { setSection, selectCommit, refresh } = useSourceControlStore.getState();
  const view = useSourceControlStore((s) => s.preferences.view);
  const commit = oid ? session.commitFilesByOid[oid] : undefined;
  const showFiles = wide || section === "changes" || !!oid;
  const showCommits = !oid && (wide || section === "commits");
  const scroll = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLButtonElement | null>(null);
  const activeKey = selectedFile && fileKey(selectedFile);
  const scrollPositions = useRef(new Map<string, number>());
  const listKey = oid ?? (wide ? "overview" : section);
  const lastCommit = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    node.scrollTop = scrollPositions.current.get(listKey) ?? 0;
    if (!oid && lastCommit.current) {
      const previousCommit = Array.from(
        node.querySelectorAll<HTMLButtonElement>("[data-commit]"),
      ).find((entry) => entry.dataset.commit === lastCommit.current);
      previousCommit?.focus({ preventScroll: true });
      previousCommit?.scrollIntoView({ block: "nearest" });
    }
    lastCommit.current = oid;
  }, [listKey, oid]);
  useLayoutEffect(() => {
    const current = scroll.current?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    if (!wide && !activeKey && previous.current?.isConnected) {
      previous.current.focus({ preventScroll: true });
      previous.current.scrollIntoView({ block: "nearest" });
    }
    if (wide && current) current.scrollIntoView({ block: "nearest" });
    previous.current = current ?? null;
  }, [wide, activeKey, view]);

  if (errors.status && !status)
    return <Notice retry={() => void refresh(id)}>{errors.status}</Notice>;
  if (!status) return <Notice>正在读取更改…</Notice>;
  if (!status.available) return <Notice>当前目录不是 Git 仓库</Notice>;
  const detail = commit?.commit ?? status.commits.find((c) => c.oid === oid);
  const commitStats = oid ? summarizeFileStats(commit?.files) : null;
  return (
    <>
      {!wide && !oid && (
        <div className="flex shrink-0 items-center border-b border-border px-2.5 py-2">
          <div className="sc-tabs" role="group" aria-label="源代码视图" data-section={section}>
            <span className="sc-tabs-thumb" aria-hidden="true" />
            <button
              type="button"
              className="sc-button flex-1"
              aria-pressed={section === "changes"}
              onClick={() => setSection(id, "changes")}
            >
              更改 <span className="tabular-nums">{status.totalChangedCount}</span>
            </button>
            <button
              type="button"
              className="sc-button flex-1"
              aria-pressed={section === "commits"}
              onClick={() => setSection(id, "commits")}
            >
              提交
            </button>
          </div>
        </div>
      )}
      {oid && (
        <div className="flex min-h-12 shrink-0 items-center gap-1 border-b border-border px-1">
          <IconButton label="返回提交列表" onClick={() => void selectCommit(id)}>
            <ArrowLeft />
          </IconButton>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            {detail?.subject || oid.slice(0, 8)}
          </span>
          {commitStats && (
            <span
              className="shrink-0 pr-2"
              data-slot="source-control-commit-stats"
              title={commit?.truncatedFiles ? "仅统计已显示文件" : undefined}
            >
              <Stats file={commitStats} />
            </span>
          )}
        </div>
      )}
      <div
        ref={scroll}
        className="sc-scroll min-h-0 flex-1 overflow-y-auto pb-3"
        onScroll={(event) => scrollPositions.current.set(listKey, event.currentTarget.scrollTop)}
      >
        {oid && errors.commit && (
          <Notice retry={() => void selectCommit(id, oid)}>{errors.commit}</Notice>
        )}
        {oid && pending.commit && !commit && <Notice>正在读取提交…</Notice>}
        {showFiles &&
          groups.map((group) => (
            <Files
              key={oid ?? group.target.kind}
              group={group}
              flat={view === "list"}
              selected={selectedFile}
              sessionId={id}
              truncated={oid ? commit?.truncatedFiles : status.truncatedFiles}
            />
          ))}
        {showFiles && !groups.length && (!oid || commit) && !errors.commit && (
          <Notice>
            {oid ? "本次提交没有文件更改" : pending.status ? "正在读取更改…" : "工作区干净"}
          </Notice>
        )}
        {showFiles && (oid ? commit?.truncatedFiles : status.truncatedFiles) && (
          <Notice>仅显示部分文件</Notice>
        )}
        {showCommits && (
          <>
            {wide && <h3 className="sc-group">最近提交</h3>}
            {pending.status && !status.commits.length ? (
              <Notice>正在读取提交…</Notice>
            ) : (
              <Commits commits={status.commits} onSelect={(key) => void selectCommit(id, key)} />
            )}
          </>
        )}
      </div>
    </>
  );
}
