import { useEffect, useRef, useState } from "react";
import { Download, Expand, LoaderCircle, RefreshCw, X } from "lucide-react";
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
}: {
  file: VisualizeSource;
  stateKey: string;
  owner: Session;
  title: string;
}) {
  const [expanded, setExpanded] = useState(false);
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
      <span className="col-span-full block min-w-0 px-3 pb-3">
        <VisualizeFrame {...shared} onFollowUp={(request) => ask(request, false)} />
      </span>
      <Dialog open={expanded} onOpenChange={setExpanded}>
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
              onClick={() => setExpanded(false)}
            >
              <X />
            </Button>
          </div>
          <VisualizeFrame
            {...shared}
            expanded
            onEscape={() => setExpanded(false)}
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
  const { download } = useFileDownload();
  const [revision, refresh] = useState(0);
  const [file, setFile] = useState<VisualizeSource>();
  const [error, setError] = useState("");
  const title = spec.title ?? spec.path.split(/[\\/]/).at(-1)!;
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
  return (
    <span
      ref={ref}
      data-slot="visualize-widget"
      data-mode={spec.mode}
      className="not-prose my-2 grid min-w-0 max-w-full grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-0.5 overflow-hidden rounded-xl border border-border/70 bg-card text-sm font-normal"
    >
      <span
        className="min-w-0 truncate px-3 py-2.5 text-xs font-medium text-muted-foreground"
        title={title}
      >
        {title}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="max-sm:size-11"
        aria-label={error ? "重试" : "刷新"}
        title={error ? "重试" : "刷新"}
        disabled={loading || !owner}
        onClick={() => {
          setError("");
          setFile(undefined);
          refresh((value) => value + 1);
        }}
      >
        <RefreshCw />
      </Button>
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
      {owner && file ? (
        <WidgetContent
          owner={owner}
          file={file}
          title={title}
          stateKey={JSON.stringify([file.key, instance])}
        />
      ) : (
        <span className="col-span-full flex min-w-0 items-center gap-2 px-3 pb-3 text-xs text-muted-foreground">
          {loading ? (
            <LoaderCircle aria-label="正在加载可视化组件" className="size-4 animate-spin" />
          ) : (
            error
          )}
        </span>
      )}
    </span>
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
