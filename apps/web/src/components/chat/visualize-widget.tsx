import { useEffect, useRef, useState } from "react";
import { Download, Expand, RefreshCw, X } from "lucide-react";
import { useRelayInteractionBlocked } from "@/components/shell/relay-interaction-boundary";
import { toast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { useNearViewport } from "@/hooks/use-near-viewport";
import type { VisualizeSource } from "@/lib/visualize-file";
import { useAppStore } from "@/stores/app-store";
import { useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { useFileDownload } from "./file-download-link";
import { useMediaPreview } from "./media-preview";
import type { Visualization } from "./remark-visualize";
import { submitChatInput } from "./submit-chat-input";
import { VisualizeFrame, type FollowUp } from "./visualize-frame";
import {
  DEFAULT_VISUALIZE_HEIGHT,
  VisualizeCardShell,
  visualizeHeightKey,
  VisualizeSkeleton,
} from "./visualize-shell";

type Session = NonNullable<ReturnType<typeof useMediaPreview>["visualize"]>;
type Props = { spec: Visualization; instance: string };

function submitFollowUp({ sessionId, cache, isCurrent }: Session, prompt: string) {
  const relay = relayClientRef;
  const app = useAppStore.getState();
  const session = useSessionStore.getState().sessions.find((s) => s.sessionId === sessionId);
  const chat = useChatStore.getState().bySessionId[sessionId];
  if (
    !isCurrent() ||
    !relay ||
    !cache.current(relay) ||
    !app.connected ||
    !app.proxyOnline ||
    app.selectedProxyId !== cache.scope.proxyId ||
    app.proxySwitchTarget ||
    session?.kind !== "agent" ||
    session.mode !== "json" ||
    session.state === "terminated" ||
    session.state === "waiting_approval" ||
    session.state === "compacting" ||
    !chat ||
    chat.pendingApprovals.some((a) => a.status === "pending") ||
    chat.pendingAttachmentUploads
  )
    return false;
  const queued = session.state === "working";
  // An earlier queued batch must flush before a new turn can be sent directly.
  if (!queued && chat.messages.some((message) => message.deliveryStatus === "queued")) return false;
  return submitChatInput(sessionId, prompt, queued);
}

function WidgetContent({
  file,
  stateKey,
  owner,
  title,
  initialHeight,
  onHeightCommit,
  expanded,
  onExpandedChange,
}: {
  file: VisualizeSource;
  stateKey: string;
  owner: Session;
  title: string;
  initialHeight: number;
  onHeightCommit: (height: number) => void;
  expanded: boolean;
  onExpandedChange: (open: boolean) => void;
}) {
  const [state, setState] = useState(() => owner.cache.state(stateKey));
  const [question, setQuestion] = useState<FollowUp>();
  const pending = useRef<FollowUp | null>(null);
  const blocked = useRelayInteractionBlocked();

  function ask(request: FollowUp, fromDialog: boolean) {
    if (
      pending.current ||
      expanded !== fromDialog ||
      blocked ||
      document.visibilityState === "hidden"
    ) {
      request.respond(false);
      return;
    }
    pending.current = request;
    setQuestion(request);
  }
  function resolve(confirmed: boolean) {
    if (!question || pending.current !== question) return;
    pending.current = null;
    setQuestion(undefined);
    const sent = confirmed && !blocked && submitFollowUp(owner, question.prompt);
    question.respond(sent);
    if (confirmed && !sent) toast.error("当前会话暂时无法发送");
  }
  const shared = {
    html: file.html,
    title,
    state,
    onState(json: string) {
      owner.cache.saveState(stateKey, json);
      setState(json);
    },
  };
  return (
    <>
      <span className="block min-w-0">
        <VisualizeFrame
          {...shared}
          initialHeight={initialHeight}
          onHeightCommit={onHeightCommit}
          onFollowUp={(request) => ask(request, false)}
        />
      </span>
      <Dialog open={expanded} onOpenChange={onExpandedChange}>
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="not-prose h-[100dvh] w-screen max-w-full grid-rows-[auto_minmax(0,1fr)] gap-2 rounded-none border-0 bg-card p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:max-w-full"
        >
          <div className="flex items-center justify-between gap-3">
            <DialogTitle className="truncate text-sm font-medium">{title}</DialogTitle>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="max-sm:size-11"
              aria-label="退出全屏"
              onClick={() => onExpandedChange(false)}
            >
              <X />
            </Button>
          </div>
          <VisualizeFrame
            {...shared}
            expanded
            onEscape={() => onExpandedChange(false)}
            onFollowUp={(request) => ask(request, true)}
          />
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!question}
        onOpenChange={(open) => {
          if (!open) resolve(false);
        }}
      >
        <DialogContent showCloseButton={false} aria-describedby={undefined} className="not-prose">
          <DialogTitle>发送到当前会话？</DialogTitle>
          <div className="max-h-[52dvh] overflow-auto text-sm [overflow-wrap:anywhere]">
            {question?.title && <p className="mb-2 font-medium">{question.title}</p>}
            <p className="whitespace-pre-wrap" data-slot="visualize-prompt">
              {question?.prompt}
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => resolve(false)}>
              取消
            </Button>
            <Button type="button" onClick={() => resolve(true)}>
              确认发送
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function Widget({ spec, instance, owner }: Props & { owner?: Session }) {
  const { ref, near } = useNearViewport();
  const contentRef = useRef<HTMLSpanElement | null>(null);
  const slotWidthRef = useRef(0);
  const { download } = useFileDownload();
  const [revision, refresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [file, setFile] = useState<VisualizeSource>();
  const [error, setError] = useState("");
  const title = spec.title ?? spec.path.split(/[\\/]/).at(-1)!;
  const hintKey = owner
    ? visualizeHeightKey(owner.sessionId, spec.path, instance, spec.mode)
    : undefined;
  const [placeholderHeight, setPlaceholderHeight] = useState(
    () =>
      (hintKey ? owner?.cache.heightHint(hintKey)?.height : undefined) ?? DEFAULT_VISUALIZE_HEIGHT,
  );
  useEffect(() => {
    const node = contentRef.current;
    if (!node) return;
    const updateWidth = () => {
      const nextWidth = Math.round(node.getBoundingClientRect().width);
      slotWidthRef.current = nextWidth;
      if (!hintKey || !owner || nextWidth <= 0) return;
      const hint = owner.cache.heightHint(hintKey);
      if (hint && hint.width > 0 && Math.abs(hint.width - nextWidth) > 16 && !file) {
        setPlaceholderHeight(DEFAULT_VISUALIZE_HEIGHT);
      }
    };
    updateWidth();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(node);
    return () => observer.disconnect();
  }, [file, hintKey, owner]);
  useEffect(() => {
    if (!near) return;
    const relay = relayClientRef;
    if (!relay || !owner) {
      setError("请先连接开发机");
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void owner.cache
      .load(relay, owner.sessionId, spec.path, signal, revision > 0)
      .then((result) => {
        if (!signal.aborted) setFile(result);
      })
      .catch((err: unknown) => {
        if (!signal.aborted) setError(err instanceof Error ? err.message : "无法加载可视化组件");
      });
    return () => controller.abort();
  }, [near, owner, spec.path, revision]);
  const loading = !error && !file;
  const handleHeightCommit = (height: number) => {
    setPlaceholderHeight(height);
    if (owner && hintKey && file) {
      owner.cache.saveHeight(hintKey, {
        width: slotWidthRef.current,
        height,
        fileKey: file.key,
      });
    }
  };
  return (
    <VisualizeCardShell
      shellRef={ref}
      contentRef={contentRef}
      mode={spec.mode}
      title={title}
      actions={
        <>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="col-start-2 row-start-1 max-sm:size-11"
            aria-label={error ? "重试" : "刷新"}
            title={error ? "重试" : "刷新"}
            disabled={loading || !owner}
            onClick={() => {
              setError("");
              setExpanded(false);
              setFile(undefined);
              refresh((value) => value + 1);
            }}
          >
            <RefreshCw />
          </Button>
          {owner && file && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="col-start-3 row-start-1 max-sm:size-11"
              aria-label="全屏查看"
              title="全屏查看"
              onClick={() => setExpanded(true)}
            >
              <Expand />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="col-start-4 row-start-1 max-sm:size-11"
            aria-label="下载 HTML"
            title="下载 HTML"
            disabled={!owner}
            onClick={() => download(spec.path)}
          >
            <Download />
          </Button>
        </>
      }
    >
      {owner && file ? (
        <WidgetContent
          owner={owner}
          file={file}
          title={title}
          initialHeight={placeholderHeight}
          onHeightCommit={handleHeightCommit}
          expanded={expanded}
          onExpandedChange={setExpanded}
          stateKey={JSON.stringify([file.key, instance])}
        />
      ) : loading ? (
        <VisualizeSkeleton height={placeholderHeight} label="正在加载可视化组件" />
      ) : (
        <span className="flex min-w-0 items-center text-xs text-muted-foreground">{error}</span>
      )}
    </VisualizeCardShell>
  );
}

export default function VisualizeWidget(props: Props) {
  const { visualize } = useMediaPreview();
  const scope = visualize?.cache.scope;
  // Drop the previous document synchronously, including open portal dialogs.
  return (
    <Widget
      key={JSON.stringify([
        scope?.proxyId,
        scope?.bindingId,
        visualize?.sessionId,
        props.spec.path,
        props.instance,
      ])}
      {...props}
      owner={visualize}
    />
  );
}
