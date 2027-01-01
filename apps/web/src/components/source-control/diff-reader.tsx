import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Ellipsis,
  Quote,
  WrapText,
} from "lucide-react";
import { useMemo, type Ref } from "react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuItem,
  DropdownMenuContent,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/toast";
import { copyText } from "@/lib/copy-text";
import { buildDiffRows, formatLineReference, type ExpandedGaps } from "@/lib/source-control-diff";
import { useChatStore } from "@/stores/chat-store";
import {
  fileKey,
  useSourceControlStore,
  type SelectedFile,
  type SourceControlSession,
} from "@/stores/source-control-store";
import { IconButton, Notice, Stats, StatusBadge } from "./controls";
import { FilePreview } from "./file-preview";
import { TextDiffView, type HunkNavigation } from "./text-diff";

interface ReaderProps {
  sessionId: string;
  mode: "json" | "pty";
  session: SourceControlSession;
  item: SelectedFile;
  mobile: boolean;
  touch: boolean;
  wide: boolean;
  compact: boolean;
  split: boolean;
  width: number;
  index: number;
  count: number;
  step: (direction: 1 | -1) => void;
  close: () => void;
  navigation: Ref<HunkNavigation>;
}

async function copy(value: string, description: string) {
  const owner = useSourceControlStore.forScope();
  const result = await copyText(value, { allowUserGestureFallback: true });
  if (owner !== useSourceControlStore.forScope()) return;
  if (result === "failed") toast.error("复制失败");
  else toast.success(description);
}

export function DiffReader({
  sessionId: id,
  mode,
  session,
  item,
  mobile,
  touch,
  wide,
  compact,
  split,
  width,
  index,
  count,
  step,
  close,
  navigation,
}: ReaderProps) {
  const { file } = item;
  const diff = session.diffsByKey[fileKey(item)];
  const text = diff?.contentKind === "text" ? diff : undefined;
  const { errors, missing, selection, expandedHunkGaps: gaps } = session;
  const { selectFile, setExpandedGaps, configure } = useSourceControlStore.getState();
  const wrap = useSourceControlStore((s) => s.preferences.wrap);
  const chatStore = useChatStore.forScope();
  const small = mobile || width < (touch ? 610 : 510);
  const model = useMemo(
    () => text && buildDiffRows(text, split ? "split" : "unified", gaps),
    [text, split, gaps],
  );
  const canExpand = !!model?.contextGaps.length;
  const expanded = canExpand && !model.hasHiddenContext;
  const contextLabel = expanded ? "收起上下文" : "展开全部上下文";
  const ContextIcon = expanded ? ChevronsDownUp : ChevronsUpDown;
  const externalRoot =
    session.selectedWorktreePath && session.status?.repoRoot
      ? session.status.repoRoot.replace(/\/+$/u, "")
      : undefined;
  const displayPath = (rel: string) => (externalRoot ? `${externalRoot}/${rel}` : rel);
  const reference =
    selection &&
    text &&
    formatLineReference(
      displayPath(selection.side === "old" ? (file.oldPath ?? file.path) : file.path),
      selection,
    );
  const quoteLabel = mode === "pty" ? "复制引用" : "引用到对话";
  const copyPath = () => void copy(displayPath(file.path), "已复制路径");
  const toggleWrap = () => configure({ wrap: !wrap });
  function toggleContext() {
    if (!model) return;
    const next: ExpandedGaps = {};
    if (!expanded) for (const index of model.contextGaps) next[index] = "all";
    setExpandedGaps(id, next);
  }
  function quote() {
    if (!reference || chatStore !== useChatStore.forScope()) return;
    if (mode === "pty") {
      void copy(reference, "已复制引用");
      return;
    }
    const chat = chatStore.getState();
    const draft = chat.bySessionId[id]?.inputDraft ?? "";
    chat.setInputDraft(id, draft + (draft && !/\s$/.test(draft) ? "\n" : "") + reference + " ");
    if (compact) close();
    else configure({ maximized: false });
    toast.success("已引用到对话");
  }
  const actions = small ? (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <IconButton label="更多文件操作">
          <Ellipsis />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="sc-menu min-w-40 overscroll-contain">
        <DropdownMenuItem onSelect={copyPath}>
          <Copy />
          复制路径
        </DropdownMenuItem>
        {text && (
          <DropdownMenuItem onSelect={toggleWrap}>
            <WrapText />
            自动换行{wrap && <Check className="ml-auto" />}
          </DropdownMenuItem>
        )}
        {canExpand && (
          <DropdownMenuItem onSelect={toggleContext}>
            <ContextIcon />
            {contextLabel}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : (
    <>
      <IconButton label="复制路径" onClick={copyPath}>
        <Copy />
      </IconButton>
      {text && (
        <IconButton label="自动换行" aria-pressed={wrap} onClick={toggleWrap}>
          <WrapText />
        </IconButton>
      )}
      {canExpand && (
        <IconButton label={contextLabel} onClick={toggleContext}>
          <ContextIcon />
        </IconButton>
      )}
    </>
  );

  const previous = (
    <button
      type="button"
      className="sc-button px-2"
      aria-label="上一个文件"
      title="上一个文件"
      disabled={index <= 0}
      onClick={() => step(-1)}
    >
      <ChevronLeft />
      {small && "上一个"}
    </button>
  );
  const next = (
    <button
      type="button"
      className="sc-button px-2"
      aria-label="下一个文件"
      title="下一个文件"
      disabled={!count || index === count - 1}
      onClick={() => step(1)}
    >
      {small && "下一个"}
      <ChevronRight />
    </button>
  );
  const quoteButton = reference && (
    <button
      type="button"
      className="sc-button sc-quote px-2"
      aria-label={quoteLabel}
      title={reference}
      onClick={quote}
    >
      <Quote />
      {quoteLabel}
    </button>
  );
  const path = file.oldPath ? file.oldPath + " → " + file.path : file.path;
  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-card"
      data-slot="source-control-reader"
    >
      <header className="sc-bar sticky top-0">
        {!wide && (
          <IconButton label="返回文件列表" onClick={() => void selectFile(id)}>
            <ArrowLeft />
          </IconButton>
        )}
        <StatusBadge status={file.status} />
        <bdi className="mx-1.5 min-w-0 flex-1 truncate text-sm font-medium" title={path}>
          {mobile ? file.path.split("/").at(-1) : path}
        </bdi>
        <Stats file={text ?? file} />
        <div className="ml-1 flex shrink-0 items-center">{actions}</div>
        {!small && (
          <>
            {previous}
            {next}
            {quoteButton}
          </>
        )}
      </header>
      {missing && (
        <div role="status" className="sc-warning">
          文件已无更改{diff && "，保留上次差异"}
        </div>
      )}
      {errors.diff && <Notice retry={() => void selectFile(id, item)}>{errors.diff}</Notice>}
      {!diff && !errors.diff && !missing && <Notice>正在读取差异…</Notice>}
      {text && model ? (
        <TextDiffView
          ref={navigation}
          model={model}
          sessionId={id}
          diff={text}
          session={session}
          path={file.path}
          split={split}
          mobile={mobile}
          touch={touch}
          wrap={wrap}
        />
      ) : (
        diff &&
        diff.contentKind !== "text" && (
          <FilePreview diff={diff} path={file.path} oldPath={file.oldPath} />
        )
      )}
      {small && (
        <footer
          className="sc-bar mt-auto justify-between border-t border-border tabular-nums"
          data-slot="source-control-file-navigation"
        >
          {previous}
          <span className="sc-secondary whitespace-nowrap text-xs">
            {index < 0 ? "—" : index + 1}/{count}
          </span>
          {next}
          {quoteButton}
        </footer>
      )}
    </section>
  );
}
