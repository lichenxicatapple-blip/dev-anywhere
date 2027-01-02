// Markdown 视图: react-markdown + GFM + KaTeX + rehype-highlight (github-dark)
// 强制 skipHtml + disallowedElements 防御 XSS (RESEARCH §2.7)
import Markdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import "katex/dist/katex.min.css";
import "highlight.js/styles/github-dark.css";
import {
  Children,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { Check, Copy, Download, ExternalLink, Film, Image as ImageIcon, Music } from "lucide-react";
import { cn } from "@/lib/utils";
import { decodeLocalFileUri, FILE_URI_RE, stripLocalSourceLocation } from "@/lib/local-file-uri";
import { isFileDownloadPath } from "@/lib/file-download-path";
import { getMediaPreviewKind, isMediaPreviewPath } from "@/lib/media-preview-path";
import { findInlinePathLinks, type InlinePathLinkKind } from "@/lib/inline-path-links";
import { delegatedPaths } from "@/lib/user-message-attachments";
import { findInlineWebLinks } from "@/lib/inline-web-links";
import { isLocalAssetPath } from "@/lib/visualize-file";
import { AssistantImageStrip, InlineAssistantImage } from "./assistant-image";
import { useFileDownload } from "./file-download-link";
import { useMediaPreview } from "./media-preview";
import { remarkCjkFriendly } from "./remark-cjk-friendly";
import { remarkChatMath } from "./remark-chat-math";
import { parseVisualization, remarkVisualize, type Visualization } from "./remark-visualize";
import {
  DEFAULT_VISUALIZE_HEIGHT,
  VisualizeCardShell,
  visualizeHeightKey,
  VisualizeSkeleton,
} from "./visualize-shell";

const VisualizeWidget = lazy(() => import("./visualize-widget"));

function VisualizeLazyFallback({ spec, instance }: { spec: Visualization; instance: string }) {
  const { visualize } = useMediaPreview();
  const title = spec.title ?? spec.path.split(/[\\/]/).at(-1)!;
  const height =
    (visualize
      ? visualize.cache.heightHint(
          visualizeHeightKey(visualize.sessionId, spec.path, instance, spec.mode),
        )?.height
      : undefined) ?? DEFAULT_VISUALIZE_HEIGHT;
  return (
    <VisualizeCardShell mode={spec.mode} title={title}>
      <VisualizeSkeleton height={height} label="正在加载可视化组件" />
    </VisualizeCardShell>
  );
}

interface MarkdownViewProps {
  text: string;
  assistantMessageId?: string;
  isPartial?: boolean;
  tone?: "default" | "on-primary";
  trailingInline?: ReactNode;
  preserveSoftBreaks?: boolean;
}

const KATEX_OPTIONS = {
  trust: false,
  throwOnError: false,
  strict: "ignore",
  maxExpand: 1000,
  maxSize: 50,
} as const;
const INLINE_PATH_SCHEME = "dev-anywhere-path:";
const WINDOWS_DRIVE_PATH_RE = /^[a-z]:[\\/]/i;
const STANDALONE_INLINE_CODE_PATH_RE = /^(?:@)?(?:\/(?!\/)|~\/|\.{1,2}[\\/]|[a-z]:[\\/])/i;
const STANDALONE_INLINE_CODE_FORBIDDEN_RE = /[\p{Cc}\p{Zl}\p{Zp}`"'<>|;&$*?]/u;
const STANDALONE_INLINE_CODE_MULTI_ARG_RE =
  /\s+(?:@?(?:\/|~\/|\.{1,2}[\\/]|[a-z]:[\\/])|--?[a-z0-9])/i;

type MarkdownAstNode = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  data?: { hName: string };
  children?: MarkdownAstNode[];
};

const SSH_REMOTE_SUFFIX_TOKEN_RE = /^:[^\s`"'<>),，。；：！？、]+/u;
const SSH_REMOTE_PATH_RE = /^:[A-Za-z0-9._~%+-]+(?:\/[A-Za-z0-9._~%+-]+)+$/;

// Only mdast text contains prose soft breaks. The HTML conversion later adds
// layout newlines around list items and nested blocks, which must stay collapsible.
function remarkPreserveSoftBreaks() {
  return function visit(node: MarkdownAstNode): void {
    if (!node.children) return;
    node.children = node.children.flatMap((child) => {
      if (child.type !== "text" || !child.value || !/[\r\n]/.test(child.value)) {
        visit(child);
        return child;
      }
      const parts: MarkdownAstNode[] = [];
      for (const [index, line] of child.value.split(/\r\n?|\n/).entries()) {
        if (index) parts.push({ type: "break" });
        if (line) parts.push({ type: "text", value: line });
      }
      return parts;
    });
  };
}

// Insert a React slot after parsing. Streaming math and code must never receive
// the cursor as part of their source, even if the closing fence hasn't arrived.
function remarkTrailingInline() {
  return (tree: MarkdownAstNode) => {
    let parent = tree;
    let last = parent.children?.at(-1);
    while (last && ["list", "listItem", "blockquote"].includes(last.type)) {
      parent = last;
      last = parent.children?.at(-1);
    }
    if (last?.type === "paragraph" || last?.type === "heading") parent = last;
    parent.children?.push({ type: "trailingInline", data: { hName: "wbr" } });
  };
}

function encodeInlinePathHref(kind: InlinePathLinkKind, path: string): string {
  return `${INLINE_PATH_SCHEME}${kind}:${encodeURIComponent(path)}`;
}

function decodeInlinePathHref(href: string): { kind: InlinePathLinkKind; path: string } | null {
  if (!href.startsWith(INLINE_PATH_SCHEME)) return null;
  const rest = href.slice(INLINE_PATH_SCHEME.length);
  const separator = rest.indexOf(":");
  if (separator === -1) return null;
  const kind = rest.slice(0, separator);
  if (kind !== "file" && kind !== "image" && kind !== "video" && kind !== "audio") return null;
  try {
    return { kind, path: decodeURIComponent(rest.slice(separator + 1)) };
  } catch {
    return null;
  }
}

function safeDecodeHrefPath(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

function decodeLocalPathHref(href: string): { kind: InlinePathLinkKind; path: string } | null {
  if (
    !href ||
    href.startsWith("#") ||
    (/^[a-z][a-z0-9+.-]*:/i.test(href) &&
      !WINDOWS_DRIVE_PATH_RE.test(href) &&
      !FILE_URI_RE.test(href))
  )
    return null;
  // Codex file links may append :line or :line:column for editor navigation.
  // Remote-file APIs need the underlying filesystem path, without that source location.
  const path = FILE_URI_RE.test(href)
    ? decodeLocalFileUri(href)
    : stripLocalSourceLocation(safeDecodeHrefPath(href));
  if (!path || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(path)) return null;
  const mediaKind = getMediaPreviewKind(path);
  if (mediaKind && isLocalAssetPath(path)) return { kind: mediaKind, path };
  if (isFileDownloadPath(path, { allowBare: true })) return { kind: "file", path };
  return null;
}

function markdownUrlTransform(value: string, key: string, node: unknown): string {
  if (key === "src" && !/^(?:https?:)?\/\//i.test(value)) {
    // Never hand a filesystem path to a native <img> as a same-origin URL.
    const local = decodeLocalPathHref(value);
    return local ? encodeInlinePathHref(local.kind, local.path) : "";
  }
  if (value.startsWith(INLINE_PATH_SCHEME)) return value;
  // A Windows drive is a local path, not an external URL protocol. Convert it
  // to a file action before the Markdown URL sanitizer rejects the colon.
  if (key === "href" && (WINDOWS_DRIVE_PATH_RE.test(value) || FILE_URI_RE.test(value))) {
    const local = decodeLocalPathHref(value);
    return local ? encodeInlinePathHref(local.kind, local.path) : "";
  }
  void node;
  return defaultUrlTransform(value);
}

type InlineAutoLinkMatch =
  | {
      type: "path";
      text?: string;
      kind: InlinePathLinkKind;
      path: string;
      start: number;
      end: number;
    }
  | {
      type: "web";
      text: string;
      url: string;
      start: number;
      end: number;
    };

function inlinePathMatches(value: string, uriOnly = false): InlineAutoLinkMatch[] {
  const paths: InlineAutoLinkMatch[] = [];
  for (const match of findInlinePathLinks(value)) {
    const raw = value.slice(match.start, match.end);
    const uri = FILE_URI_RE.test(raw);
    if (!uriOnly || uri) paths.push({ type: "path", ...match, text: uri ? raw : match.path });
  }
  return paths;
}

function inlineCodePathMatches(value: string, insideTableCell: boolean): InlineAutoLinkMatch[] {
  if (value.includes("\ue200visualize")) return [];
  if (insideTableCell) return inlinePathMatches(value);
  if (
    value &&
    value === value.trim() &&
    STANDALONE_INLINE_CODE_PATH_RE.test(value) &&
    !STANDALONE_INLINE_CODE_FORBIDDEN_RE.test(value)
  ) {
    const candidate = value.startsWith("@") ? value.slice(1) : value;
    const stripped = stripLocalSourceLocation(candidate);
    if (stripped && !STANDALONE_INLINE_CODE_MULTI_ARG_RE.test(stripped)) {
      const mediaKind = getMediaPreviewKind(stripped);
      if (mediaKind && isMediaPreviewPath(stripped)) {
        return [
          {
            type: "path",
            kind: mediaKind,
            path: stripped,
            text: value,
            start: 0,
            end: value.length,
          },
        ];
      }
      if (isFileDownloadPath(stripped, { allowBare: false })) {
        return [
          { type: "path", kind: "file", path: stripped, text: value, start: 0, end: value.length },
        ];
      }
    }
  }
  return inlinePathMatches(value, true);
}

function linkifyTextNode(value: string): MarkdownAstNode[] {
  const matches: InlineAutoLinkMatch[] = [
    ...inlinePathMatches(value),
    ...findInlineWebLinks(value).map((match) => ({
      type: "web" as const,
      ...match,
    })),
  ].sort((a, b) => a.start - b.start || (a.type === "path" ? -1 : 1));
  if (matches.length === 0) return [{ type: "text", value }];

  return linkifyMatches(value, matches);
}

function getSingleTextChildValue(node: MarkdownAstNode): string | null {
  if (node.children?.length !== 1) return null;
  const child = node.children[0];
  return child?.type === "text" && typeof child.value === "string" ? child.value : null;
}

function getMailtoAutolinkText(node: MarkdownAstNode): string | null {
  if (node.type !== "link" || typeof node.url !== "string") return null;
  if (!node.url.toLowerCase().startsWith("mailto:")) return null;

  const text = getSingleTextChildValue(node);
  if (!text) return null;

  const hrefAddress = safeDecodeHrefPath(node.url.slice("mailto:".length));
  return hrefAddress.toLowerCase() === text.toLowerCase() ? text : null;
}

function splitSshRemoteSuffix(value: string): { suffix: string; rest: string } | null {
  const raw = value.match(SSH_REMOTE_SUFFIX_TOKEN_RE)?.[0] ?? "";
  if (!raw) return null;

  const suffix = raw.replace(/[)\].,;:!?，。；：！？、]+$/u, "");
  if (!SSH_REMOTE_PATH_RE.test(suffix)) return null;

  return { suffix, rest: value.slice(suffix.length) };
}

function splitGfmSshRemoteAutolink(
  child: MarkdownAstNode,
  nextChild: MarkdownAstNode | undefined,
): { remote: string; rest: string } | null {
  if (nextChild?.type !== "text" || typeof nextChild.value !== "string") return null;

  const mailText = getMailtoAutolinkText(child);
  if (!mailText) return null;

  const suffix = splitSshRemoteSuffix(nextChild.value);
  return suffix ? { remote: `${mailText}${suffix.suffix}`, rest: suffix.rest } : null;
}

function linkifyMatches(value: string, matches: InlineAutoLinkMatch[]): MarkdownAstNode[] {
  const nodes: MarkdownAstNode[] = [];
  let offset = 0;
  for (const match of matches) {
    if (match.start < offset) continue;
    if (match.start > offset) {
      nodes.push({ type: "text", value: value.slice(offset, match.start) });
    }
    if (match.type === "path") {
      nodes.push({
        type: "link",
        url: encodeInlinePathHref(match.kind, match.path),
        title: null,
        children: [{ type: "text", value: match.text ?? match.path }],
      });
    } else {
      nodes.push({
        type: "link",
        url: match.url,
        title: null,
        children: [{ type: "text", value: match.text }],
      });
    }
    offset = match.end;
  }
  if (offset < value.length) nodes.push({ type: "text", value: value.slice(offset) });
  return nodes;
}

function linkifyInlinePathNodes(node: MarkdownAstNode, insideTableCell = false): void {
  if (!node.children) return;
  const nextChildren: MarkdownAstNode[] = [];
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index];
    const sshRemote = splitGfmSshRemoteAutolink(child, node.children[index + 1]);
    if (sshRemote) {
      nextChildren.push({ type: "text", value: sshRemote.remote });
      if (sshRemote.rest) nextChildren.push(...linkifyTextNode(sshRemote.rest));
      index += 1;
      continue;
    }

    if (child.type === "text" && typeof child.value === "string") {
      nextChildren.push(...linkifyTextNode(child.value));
      continue;
    }
    if (child.type === "inlineCode" && typeof child.value === "string") {
      const matches = inlineCodePathMatches(child.value, insideTableCell);
      if (matches.length) {
        nextChildren.push(...linkifyMatches(child.value, matches));
        continue;
      }
    }
    if (
      !["link", "linkReference", "definition", "inlineCode", "code", "html", "yaml"].includes(
        child.type,
      )
    ) {
      linkifyInlinePathNodes(child, insideTableCell || child.type === "tableCell");
    }
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

function remarkInlinePathLinks(paths: string[] = []) {
  return (tree: MarkdownAstNode) => {
    const list = tree.children?.[1];
    if (paths.length && list?.type === "list") {
      paths.forEach((path, i) => {
        const item = list.children?.[i];
        if (item?.type !== "listItem") return;
        const children = linkifyMatches(path, [
          {
            type: "path",
            kind: getMediaPreviewKind(path) ?? "file",
            path,
            start: 0,
            end: path.length,
          },
        ]);
        item.children = [{ type: "paragraph", children }];
      });
    }
    linkifyInlinePathNodes(tree);
  };
}

type HtmlNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  value?: string;
  children?: HtmlNode[];
};

const MAX_ASSISTANT_IMAGES = 12;

// Reuse already parsed and linkified Markdown, including resolved references.
// Never regex-scan the raw message, where code fences and widget JSON live.
function rehypeAssistantImages() {
  return (tree: HtmlNode) => {
    const mentioned = new Set<string>();
    const inline = new Set<string>();
    let remaining = MAX_ASSISTANT_IMAGES;
    function visit(node: HtmlNode, inLink = false) {
      const tag = node.tagName;
      if (tag === "pre" || tag === "samp") return;
      if (tag === "a" || tag === "img") {
        const url = node.properties?.[tag === "a" ? "href" : "src"];
        if (typeof url === "string") {
          const asset = decodeInlinePathHref(url) ?? decodeLocalPathHref(url);
          if (
            asset?.kind === "image" &&
            isLocalAssetPath(asset.path) &&
            getMediaPreviewKind(asset.path) === "image"
          ) {
            if (tag === "a") mentioned.add(asset.path);
            else {
              // Spend the per-message budget on intentional Markdown images
              // first. Excess images remain ordinary clickable path actions.
              inline.add(asset.path);
              if (remaining && node.properties) {
                node.properties.dataAssistantImage = true;
                remaining--;
              }
            }
          }
        }
      } else if (tag === "code" && !inLink) {
        const value = node.children?.[0]?.value;
        if (
          value &&
          !/[\s"'<>]/u.test(value) &&
          isLocalAssetPath(value) &&
          getMediaPreviewKind(value) === "image"
        ) {
          mentioned.add(value);
        }
        return;
      }
      node.children?.forEach((child) => visit(child, inLink || tag === "a"));
    }
    visit(tree);
    const paths = [...mentioned].filter((path) => !inline.has(path)).slice(0, remaining);
    if (paths.length)
      tree.children?.push({
        type: "element",
        tagName: "samp",
        properties: { dataMentionedImages: paths },
        children: [],
      });
  };
}

const pathGraphemes =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

function renderInlinePathLabel(icon: ReactNode, children: ReactNode) {
  const [first, ...rest] = Children.toArray(children);
  if (typeof first !== "string" || !first) {
    return (
      <>
        {icon}
        {children}
      </>
    );
  }
  const head = pathGraphemes?.segment(first).containing(0)?.segment ?? Array.from(first)[0];
  return (
    <>
      <span className="whitespace-nowrap">
        {icon}
        {head}
      </span>
      {first.slice(head.length)}
      {rest}
    </>
  );
}

function InlinePathAction({
  href,
  children,
  tone,
}: {
  href: string;
  children: ReactNode;
  tone: "default" | "on-primary";
}) {
  const decoded = decodeInlinePathHref(href) ?? decodeLocalPathHref(href);
  const { download } = useFileDownload();
  const { openMediaPreview } = useMediaPreview();

  if (!decoded) {
    if (!href.trim()) return <span>{children}</span>;
    const isExternalWebLink = /^https?:\/\//i.test(href);
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        data-slot={isExternalWebLink ? "inline-web-link" : undefined}
        data-wrap={isExternalWebLink ? "anywhere" : undefined}
        title="移动端点按打开；桌面端按 Cmd/Ctrl 点击打开"
        className={cn(
          "inline [overflow-wrap:anywhere]",
          isExternalWebLink && "break-words",
          tone === "on-primary" &&
            "text-[var(--dev-primary-ink)] underline decoration-[color-mix(in_srgb,var(--dev-primary-ink)_55%,transparent)] underline-offset-2 hover:bg-foreground/[0.06]",
        )}
        onClick={(event) => {
          if (!shouldOpenExternalLink(event)) event.preventDefault();
        }}
      >
        {isExternalWebLink && (
          <ExternalLink className="mr-1 inline size-3 align-[-0.125em]" aria-hidden="true" />
        )}
        {children}
      </a>
    );
  }

  const isMedia = decoded.kind !== "file";
  const Icon = { image: ImageIcon, video: Film, audio: Music, file: Download }[decoded.kind];
  const activate = () => {
    if (isMedia) openMediaPreview(decoded.path);
    else download(decoded.path);
  };
  // Native buttons form atomic boxes even with display:inline. Let filenames wrap with the prose.
  return (
    <span
      role="button"
      tabIndex={0}
      data-slot={isMedia ? `inline-${decoded.kind}-preview-link` : "inline-file-download-link"}
      title={decoded.path}
      aria-label={`${isMedia ? "预览" : "下载"} ${decoded.path}`}
      className={cn(
        "inline cursor-pointer text-left align-baseline rounded-sm font-mono text-[0.95em] underline decoration-dotted underline-offset-2 transition-colors [overflow-wrap:anywhere]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        tone === "on-primary"
          ? "text-[var(--dev-primary-ink)] decoration-[color-mix(in_srgb,var(--dev-primary-ink)_55%,transparent)] hover:bg-foreground/[0.06]"
          : "text-[var(--color-status-working)] hover:bg-accent/70",
      )}
      onClick={activate}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        activate();
      }}
    >
      {renderInlinePathLabel(
        <Icon className="mr-1 inline size-3 align-[-0.125em]" aria-hidden="true" />,
        children,
      )}
    </span>
  );
}

function isCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse), (hover: none)").matches;
}

function shouldOpenExternalLink(event: ReactMouseEvent<HTMLAnchorElement>): boolean {
  if (!/^https?:\/\//i.test(event.currentTarget.href)) return true;
  if (event.metaKey || event.ctrlKey) return true;
  return isCoarsePointer();
}

// 仅在存在右侧可横滑内容时设置 data-scroll-right="true"，驱动 CSS 渐隐遮罩提示。
function useHorizontalScrollHint() {
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);
  return useCallback((el: HTMLDivElement | null) => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    if (!el) return;
    const update = () => {
      if (el.scrollWidth - el.scrollLeft - el.clientWidth > 2) {
        el.dataset.scrollRight = "true";
      } else {
        delete el.dataset.scrollRight;
      }
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    if (observer) {
      observer.observe(el);
      if (el.firstElementChild) observer.observe(el.firstElementChild);
    }
    cleanupRef.current = () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, []);
}

function MarkdownTable({ children, ...rest }: ComponentPropsWithoutRef<"table">) {
  const scrollRef = useHorizontalScrollHint();
  return (
    <div className="not-prose my-3.5 w-fit min-w-[min(100%,34rem)] max-w-full overflow-hidden rounded-[10px] border border-[var(--border)]">
      <div
        ref={scrollRef}
        data-slot="markdown-table-wrapper"
        data-overflow="horizontal"
        className="dev-render-scroll dev-table-scroll w-full overflow-x-auto [&_code]:break-normal [&_code]:whitespace-nowrap [&_code]:border-transparent [&_code]:bg-foreground/[0.05]"
      >
        <table
          className="w-full border-collapse text-[0.9em] [&_tbody_tr:last-child_td]:border-b-0"
          {...rest}
        >
          {children}
        </table>
      </div>
    </div>
  );
}

// 代码块: 顶栏语言标签 + 固定右侧复制按钮，与横向滚动区分离避免长行滚走按钮
// 直接在 <pre> 上加 overflow-x 会被 prose / highlight.js 注入样式干扰, 分层更稳
function CodeBlock({ language, children, ...rest }: { language?: string; children?: ReactNode }) {
  const codeRef = useRef<HTMLElement>(null);
  const timerRef = useRef<number | null>(null);
  const scrollRef = useHorizontalScrollHint();
  const [copied, setCopied] = useState(false);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(() => {
    const text = codeRef.current?.textContent ?? "";
    if (!text) return;
    const markCopied = () => {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1600);
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(markCopied, () => {});
    }
  }, []);

  return (
    <div
      data-slot="markdown-code-block"
      data-overflow="horizontal"
      className="dev-code-block not-prose my-3.5 max-w-full overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--dev-code-bg)]"
    >
      <div className="flex h-9 items-center justify-between border-b border-[var(--border)] bg-[var(--dev-code-header)] px-3.5">
        <span
          className="truncate font-mono text-xs lowercase text-muted-foreground"
          data-slot="markdown-code-language"
        >
          {language ?? ""}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copied ? "已复制代码" : "复制代码"}
          data-slot="markdown-code-copy"
          className="relative flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-[var(--duration-press)] ease-[var(--ease-out)] active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-fine:hover:bg-foreground/[0.06] pointer-fine:hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-2 pointer-coarse:after:content-['']"
        >
          <span
            className={cn(
              "dev-icon-swap absolute inset-0 flex items-center justify-center",
              copied ? "opacity-0 scale-90" : "opacity-100 scale-100",
            )}
            aria-hidden="true"
          >
            <Copy className="size-3.5" />
          </span>
          <span
            className={cn(
              "dev-icon-swap absolute inset-0 flex items-center justify-center text-[var(--color-status-success)]",
              copied ? "opacity-100 scale-100" : "opacity-0 scale-90",
            )}
            aria-hidden="true"
          >
            <Check className="size-3.5" />
          </span>
        </button>
      </div>
      <div
        ref={scrollRef}
        className="dev-render-scroll dev-code-scroll overflow-x-auto px-3 py-3 sm:px-4 sm:py-3.5"
      >
        <pre className="m-0 bg-transparent p-0 font-mono text-[12.5px] leading-[1.6] [font-variant-ligatures:none] sm:text-[0.84em]">
          <code ref={codeRef} {...rest}>
            {children}
          </code>
        </pre>
      </div>
    </div>
  );
}

function reactNodeText(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => (typeof child === "string" || typeof child === "number" ? String(child) : ""))
    .join("");
}

export const MarkdownView = memo(function MarkdownView({
  text,
  assistantMessageId,
  isPartial = false,
  tone = "default",
  trailingInline,
  preserveSoftBreaks = false,
}: MarkdownViewProps) {
  const assistant = assistantMessageId !== undefined && tone === "default";
  const showImages = assistant && !isPartial;
  const placeholder = (
    <span data-slot="visualize-pending" className="my-2 block text-xs text-muted-foreground">
      正在生成可视化组件…
    </span>
  );
  return (
    <div
      data-slot="markdown-view"
      data-tone={tone}
      className={cn(
        "dev-markdown prose prose-sm max-w-none",
        tone === "on-primary" && "dev-markdown-on-primary",
      )}
      style={{ fontSize: "inherit" }}
    >
      <Markdown
        remarkPlugins={[
          [remarkGfm, { singleTilde: false }],
          [remarkMath, { singleDollarTextMath: false }],
          remarkChatMath,
          remarkCjkFriendly,
          ...(assistant ? [remarkVisualize] : []),
          [remarkInlinePathLinks, tone === "on-primary" ? delegatedPaths(text) : []],
          ...(preserveSoftBreaks ? [remarkPreserveSoftBreaks] : []),
          ...(trailingInline ? [remarkTrailingInline] : []),
        ]}
        rehypePlugins={[
          ...(showImages ? [rehypeAssistantImages] : []),
          [rehypeKatex, KATEX_OPTIONS],
          [rehypeHighlight, { detect: true, ignoreMissing: true }],
        ]}
        urlTransform={markdownUrlTransform}
        skipHtml
        disallowedElements={["script", "iframe", "object", "embed"]}
        components={{
          // react-markdown 默认把 fenced code 包成 <pre><code>, 外层 <pre> 落在 .not-prose 之外
          // 会吃上 prose 默认的 rgba(0,0,0,.5) 黑底, 与 CodeBlock 内部 wrapper 形成两层
          // 这里让 <pre> 透传, 由 code 分支的 CodeBlock 独占包装
          pre: ({ children }) => <>{children}</>,
          wbr: () => <>{trailingInline}</>,
          samp: ({ node }) => {
            if (!assistant) return null;
            const paths = node?.properties.dataMentionedImages;
            if (Array.isArray(paths)) return <AssistantImageStrip paths={paths.map(String)} />;
            const raw = node?.properties.dataVisualize;
            if (typeof raw !== "string") return null;
            if (isPartial && !raw.endsWith("\ue201")) return placeholder;
            const widget = parseVisualization(raw);
            if (!widget)
              return <span className="text-xs text-muted-foreground">无法解析可视化组件</span>;
            if (isPartial) return placeholder;
            const instance = JSON.stringify([assistantMessageId, node?.properties.dataOffset]);
            return (
              <Suspense fallback={<VisualizeLazyFallback spec={widget} instance={instance} />}>
                <VisualizeWidget spec={widget} instance={instance} />
              </Suspense>
            );
          },
          a: ({ href = "", children }) => (
            <InlinePathAction href={href} tone={tone}>
              {children}
            </InlinePathAction>
          ),
          img: ({ src, alt, title, node }) => {
            if (!src || typeof src !== "string") return <span>{alt}</span>;
            const local = decodeInlinePathHref(src);
            if (local) {
              const fallback = (
                <InlinePathAction href={src} tone={tone}>
                  {alt || local.path}
                </InlinePathAction>
              );
              if (showImages && local.kind === "image" && node?.properties.dataAssistantImage)
                return <InlineAssistantImage path={local.path} alt={alt} fallback={fallback} />;
              return fallback;
            }
            return <img src={src} alt={alt} title={title} />;
          },
          code: ({ className, children, ...rest }) => {
            const codeText = reactNodeText(children);
            const isBlock =
              (typeof className === "string" && className.includes("language-")) ||
              codeText.includes("\n");
            if (isBlock) {
              const rawLang =
                typeof className === "string"
                  ? className.match(/\blanguage-([a-z0-9_+-]+)\b/i)?.[1]
                  : undefined;
              const language =
                rawLang && !["text", "plaintext", "txt"].includes(rawLang.toLowerCase())
                  ? rawLang
                  : undefined;
              return (
                <CodeBlock language={language} {...rest}>
                  <span className={className}>{children}</span>
                </CodeBlock>
              );
            }
            return (
              <code
                data-slot="markdown-inline-code"
                data-wrap="break-all"
                data-tone={tone}
                className={cn(
                  "rounded-[5px] border px-[0.38em] py-[0.14em] font-mono text-[0.88em] break-all whitespace-normal",
                  tone === "on-primary"
                    ? "border-foreground/[0.08] bg-foreground/[0.07] text-foreground"
                    : "border-foreground/[0.06] bg-muted text-foreground",
                )}
                {...rest}
              >
                {children}
              </code>
            );
          },
          // GFM 表格: 去掉Excel式四面网格，仅留横向发丝底线与轻淡表头；外框固定，内层横滑淡出
          table: ({ children, ...rest }) => <MarkdownTable {...rest}>{children}</MarkdownTable>,
          thead: ({ children, ...rest }) => (
            <thead className="bg-foreground/[0.03]" {...rest}>
              {children}
            </thead>
          ),
          th: ({ children, style, ...rest }) => (
            <th
              className="border-b border-[var(--border)] px-3.5 py-2 text-left text-[0.95em] font-medium text-muted-foreground whitespace-nowrap"
              style={style}
              {...rest}
            >
              {children}
            </th>
          ),
          td: ({ children, style, ...rest }) => (
            <td
              className="border-b border-[var(--border)] px-3.5 py-2 whitespace-nowrap align-top tabular-nums"
              style={style}
              {...rest}
            >
              {children}
            </td>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
});
