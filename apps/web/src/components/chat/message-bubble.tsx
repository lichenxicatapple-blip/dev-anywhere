import { Ban, ChevronDown, CircleAlert, Clock3 } from "lucide-react";
import { memo, useState } from "react";
import type { ReactNode } from "react";
import type { ChatMessage } from "@/stores/chat-store";
import { extractUserMessageAttachments } from "@/lib/user-message-attachments";
import { ActivityDetailView } from "./activity-detail-view";
import { MarkdownView } from "./markdown-view";
import { UserMessageAttachments } from "./user-message-attachments";

interface MessageBubbleProps {
  message: ChatMessage;
  contentFontSize?: number;
  turnControl?: ReactNode;
  waitingApproval?: boolean;
  findState?: "match" | "active";
}

export const MessageBubble = memo(function MessageBubble({
  message,
  contentFontSize,
  turnControl,
  waitingApproval,
  findState,
}: MessageBubbleProps) {
  const role = message.role;
  const contentStyle = contentFontSize ? { fontSize: contentFontSize } : undefined;
  const [activityDetailsOpen, setActivityDetailsOpen] = useState(false);

  const streamingCursor =
    role === "user" && message.isPartial ? (
      <span
        className="inline-block w-2 h-4 ml-1 bg-[var(--color-status-working)] dev-cursor-blink align-middle"
        aria-label="streaming"
      />
    ) : null;

  if (role === "system") {
    return (
      <article data-slot="message-bubble" data-role="system" className="dev-chat-rail-inset py-2">
        <div
          data-slot="message-row"
          data-align="center"
          data-find-match={findState ? "true" : undefined}
          data-find-active={findState === "active" ? "true" : undefined}
          className="dev-message-rail mx-auto flex w-full min-w-0 max-w-full items-center"
        >
          <div className="h-px flex-1 bg-border" />
          <div
            data-slot="message-system-marker"
            className="mx-3 min-w-0 max-w-[calc(100%_-_3rem)] whitespace-pre-wrap rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground [overflow-wrap:anywhere]"
          >
            {message.text}
          </div>
          <div className="h-px flex-1 bg-border" />
        </div>
      </article>
    );
  }

  if (role === "activity") {
    const status = waitingApproval
      ? "waiting_approval"
      : message.activity?.denied
        ? "denied"
        : (message.activity?.status ?? (message.isPartial ? "running" : "done"));
    const isActive = status === "running";
    const activityClass =
      status === "denied"
        ? "border-destructive/30 bg-destructive/[0.08] text-foreground"
        : status === "waiting_approval"
          ? "border-[var(--color-status-warning)]/50 bg-muted/60 text-foreground"
          : "border-border bg-muted/60 text-muted-foreground";
    const activityDetails = message.activity?.details?.filter((item) => item.content.length) ?? [];
    if (status === "error" && message.activity?.output)
      activityDetails.unshift({ title: "错误输出", content: message.activity.output });
    const detailsId = `${message.id}-activity-details`;
    return (
      <article data-slot="message-bubble" data-role="activity" className="dev-chat-rail-inset py-1">
        <div
          data-slot="message-row"
          data-align="start"
          data-find-match={findState ? "true" : undefined}
          data-find-active={findState === "active" ? "true" : undefined}
          className="dev-message-rail mx-auto flex w-full min-w-0 max-w-full justify-start"
        >
          <div
            data-slot="activity-bubble"
            data-status={status}
            data-tone={
              status === "waiting_approval"
                ? "warning"
                : status === "denied"
                  ? "destructive"
                  : "neutral"
            }
            className={`w-fit max-w-[88%] min-w-0 rounded-md border px-3 py-1.5 text-xs ${activityClass}`}
            aria-live={isActive ? "polite" : undefined}
            style={contentStyle}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                data-slot="activity-status-indicator"
                data-state={isActive ? "running" : "settled"}
                className="relative flex size-3 shrink-0 items-center justify-center text-current"
                aria-hidden="true"
              >
                {status === "denied" ? (
                  <Ban className="size-3 text-destructive" />
                ) : status === "error" ? (
                  <CircleAlert className="size-3 text-destructive" />
                ) : (
                  <span
                    data-slot="activity-dot"
                    className={`size-1.5 rounded-full ${isActive ? "bg-[var(--color-status-working)] motion-safe:animate-pulse" : status === "waiting_approval" ? "bg-[var(--color-status-warning)]" : "bg-current opacity-50"}`}
                  />
                )}
              </span>
              <span className="sr-only">
                {
                  {
                    running: "执行中",
                    waiting_approval: "待审批",
                    done: "已完成",
                    error: "工具执行失败",
                    denied: "用户拒绝了操作",
                  }[status]
                }
              </span>
              <span
                data-slot="activity-text"
                data-wrap="anywhere"
                className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {message.text}
              </span>
              {activityDetails.length > 0 ? (
                <button
                  type="button"
                  className="-mr-1 flex size-6 shrink-0 items-center justify-center rounded text-current/80 hover:bg-current/10 hover:text-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={activityDetailsOpen ? "收起工具详情" : "展开工具详情"}
                  aria-expanded={activityDetailsOpen}
                  aria-controls={detailsId}
                  onClick={() => setActivityDetailsOpen((open) => !open)}
                >
                  <ChevronDown
                    className={`size-3.5 transition-transform ${activityDetailsOpen ? "" : "-rotate-90"}`}
                    aria-hidden="true"
                  />
                </button>
              ) : null}
              {turnControl ? (
                <span
                  data-slot="activity-turn-control"
                  className="ml-1 flex shrink-0 items-center border-l border-current/15 pl-1"
                >
                  {turnControl}
                </span>
              ) : null}
            </div>
            {activityDetailsOpen && activityDetails.length > 0 ? (
              <div
                id={detailsId}
                data-slot="activity-details"
                className="mt-2 space-y-2 border-t border-current/15 pt-2"
              >
                {activityDetails.map((item, index) => (
                  <ActivityDetailView key={`${item.title}-${index}`} detail={item} />
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </article>
    );
  }

  if (role === "user") {
    const isQueued = message.deliveryStatus === "queued";
    const content = extractUserMessageAttachments(message.text);
    const hasAttachments = content.attachments.length > 0;
    const userBodyClass = message.isPartial
      ? "min-w-0 rounded-md border border-dashed border-primary-foreground/40 bg-primary/60 text-primary-foreground/90"
      : isQueued
        ? "min-w-0 rounded-md border border-dashed border-primary/50 bg-primary/70 text-primary-foreground/90"
        : "min-w-0 rounded-md bg-primary text-primary-foreground";
    return (
      <article
        data-slot="message-bubble"
        data-role="user"
        data-partial={message.isPartial ? "true" : undefined}
        className="dev-chat-rail-inset py-2"
      >
        <div
          data-slot="message-row"
          data-align="end"
          data-find-match={findState ? "true" : undefined}
          data-find-active={findState === "active" ? "true" : undefined}
          className="dev-message-rail mx-auto flex w-full min-w-0 max-w-full justify-end"
        >
          <div
            data-slot="message-body"
            data-variant={message.isPartial ? "partial" : isQueued ? "queued" : "sent"}
            className={`${userBodyClass} ${hasAttachments ? "max-w-[88%] overflow-hidden px-2 py-2" : "max-w-[80%] px-4 py-2"} w-fit [overflow-wrap:anywhere]`}
            style={contentStyle}
          >
            {content.bodyText ? (
              <div className={hasAttachments ? "px-2" : undefined}>
                <MarkdownView
                  text={content.bodyText}
                  tone="on-primary"
                  trailingInline={streamingCursor}
                  preserveSoftBreaks
                />
              </div>
            ) : null}
            {hasAttachments ? (
              <div className={content.bodyText ? "mt-2" : undefined}>
                <UserMessageAttachments attachments={content.attachments} />
              </div>
            ) : null}
            {isQueued ? (
              <div
                data-slot="queued-message-status"
                className="mt-1 flex items-center justify-end gap-1 text-[11px] text-primary-foreground/75"
              >
                <Clock3 className="size-3" aria-hidden="true" />
                <span>已排队</span>
              </div>
            ) : null}
          </div>
        </div>
      </article>
    );
  }

  return (
    <article data-slot="message-bubble" data-role={role} className="dev-chat-rail-inset py-2">
      <div
        data-slot="message-row"
        data-align="start"
        data-find-match={findState ? "true" : undefined}
        data-find-active={findState === "active" ? "true" : undefined}
        className="dev-message-rail mx-auto flex w-full min-w-0 max-w-full justify-start"
      >
        <div
          data-slot="message-body"
          className="w-fit max-w-[88%] min-w-0 rounded-md bg-card text-foreground px-4 py-2 [overflow-wrap:anywhere]"
          style={contentStyle}
        >
          <MarkdownView
            text={message.text}
            assistantMessageId={role === "assistant" ? message.id : undefined}
            isPartial={message.isPartial}
            trailingInline={streamingCursor}
          />
          {turnControl ? (
            <div data-slot="assistant-turn-control" className="mt-2 flex justify-end">
              {turnControl}
            </div>
          ) : null}
        </div>
      </div>
    </article>
  );
});
