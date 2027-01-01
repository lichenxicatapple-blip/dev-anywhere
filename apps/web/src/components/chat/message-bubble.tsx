import {
  Ban,
  Check,
  ChevronDown,
  CircleAlert,
  Clock3,
  Copy,
  CornerUpLeft,
  Wrench,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useChatStore, type ChatMessage } from "@/stores/chat-store";
import { extractUserMessageAttachments } from "@/lib/user-message-attachments";
import { ActivityDetailView } from "./activity-detail-view";
import type { ActivityGroupStatus } from "./activity-group";
import { MarkdownView } from "./markdown-view";
import { UserMessageAttachments } from "./user-message-attachments";

interface MessageBubbleProps {
  message: ChatMessage;
  sessionId?: string;
  contentFontSize?: number;
  turnControl?: ReactNode;
  waitingApproval?: boolean;
  findState?: "match" | "active";
  isLatestAssistant?: boolean;
  animateEnter?: boolean;
  nested?: boolean;
}

export const MessageBubble = memo(function MessageBubble({
  message,
  sessionId,
  contentFontSize,
  turnControl,
  waitingApproval,
  findState,
  isLatestAssistant = false,
  animateEnter = false,
  nested = false,
}: MessageBubbleProps) {
  const role = message.role;
  const contentStyle = contentFontSize ? { fontSize: contentFontSize } : undefined;
  const [activityDetailsOpen, setActivityDetailsOpen] = useState(false);

  const streamingCursor =
    role === "user" && message.isPartial ? (
      <span
        className="ml-1 inline-block h-[1.1em] w-0.5 rounded-full bg-[var(--primary)] dev-cursor-blink align-middle"
        aria-label="streaming"
      />
    ) : null;

  if (role === "system") {
    return (
      <article
        data-slot="message-bubble"
        data-role="system"
        className="dev-chat-rail-inset pt-4 pb-3"
      >
        <div
          data-slot="message-row"
          data-align="center"
          data-find-match={findState ? "true" : undefined}
          data-find-active={findState === "active" ? "true" : undefined}
          className="dev-message-rail mx-auto flex w-full min-w-0 max-w-full items-center justify-center"
        >
          <div
            data-slot="message-system-marker"
            className="min-w-0 max-w-full whitespace-pre-wrap text-center text-xs text-muted-foreground [overflow-wrap:anywhere]"
          >
            {message.text}
          </div>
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
    // Nested rows stay borderless/flat on the canvas so error groups never stack red boxes.
    const activityToneClass = nested
      ? status === "denied" || status === "error"
        ? "py-0.5 text-[var(--dev-err-ink)]"
        : status === "waiting_approval"
          ? "py-0.5 text-[var(--dev-warn-ink)]"
          : "py-0.5 text-muted-foreground"
      : status === "denied" || status === "error"
        ? "rounded-[10px] bg-[var(--dev-err-bg)] px-2.5 py-1.5 text-[var(--dev-err-ink)]"
        : status === "waiting_approval"
          ? "rounded-[10px] bg-[var(--dev-warn-bg)] px-2.5 py-1.5 text-[var(--dev-warn-ink)]"
          : "py-1 text-muted-foreground";
    const activityDetails = message.activity?.details?.filter((item) => item.content.length) ?? [];
    if (status === "error" && message.activity?.output)
      activityDetails.unshift({ title: "错误输出", content: message.activity.output });
    const hasDetails = activityDetails.length > 0;
    const detailsId = `${message.id}-activity-details`;
    const rowBody = (
      <>
        <span className="flex h-[20px] shrink-0 items-center justify-center">
          <span
            data-slot="activity-status-indicator"
            data-state={isActive ? "running" : "settled"}
            className="relative flex size-3 shrink-0 items-center justify-center text-current"
            aria-hidden="true"
          >
            {status === "denied" ? (
              <Ban className="size-3 text-[var(--dev-err-ink)]" />
            ) : status === "error" ? (
              <CircleAlert className="size-3 text-[var(--dev-err-ink)]" />
            ) : (
              <span
                data-slot="activity-dot"
                className={cn(
                  "size-1.5 rounded-full",
                  isActive
                    ? "bg-[var(--primary)] motion-safe:animate-pulse"
                    : status === "waiting_approval"
                      ? "bg-[var(--dev-warn-ink)]"
                      : "bg-current opacity-45",
                )}
              />
            )}
          </span>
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
          className="min-w-0 flex-1 whitespace-pre-wrap leading-[20px] [overflow-wrap:anywhere]"
        >
          {message.text}
        </span>
        {hasDetails ? (
          <span className="flex h-[20px] shrink-0 items-center justify-center text-current/60">
            <ChevronDown
              className={cn(
                "size-3.5 transition-transform duration-[var(--duration-micro)] ease-[var(--ease-out)]",
                activityDetailsOpen ? "" : "-rotate-90",
              )}
              aria-hidden="true"
            />
          </span>
        ) : null}
      </>
    );
    return (
      <article
        data-slot="message-bubble"
        data-role="activity"
        className={nested ? "py-0.5" : "dev-chat-rail-inset py-0.5"}
      >
        <div
          data-slot="message-row"
          data-align="start"
          data-find-match={findState ? "true" : undefined}
          data-find-active={findState === "active" ? "true" : undefined}
          className={cn(
            "flex w-full min-w-0 max-w-full justify-start",
            !nested && "dev-message-rail mx-auto",
          )}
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
            className={cn(
              nested ? "w-full" : "w-fit max-w-full",
              "min-w-0 text-[13px] leading-[20px]",
              activityToneClass,
            )}
            aria-live={isActive ? "polite" : undefined}
            style={
              contentStyle
                ? { fontSize: Math.max(12, Math.min(contentFontSize ?? 14, 14)) }
                : undefined
            }
          >
            <div className="flex min-w-0 items-start gap-2">
              {hasDetails ? (
                <button
                  type="button"
                  data-slot="activity-toggle"
                  className={cn(
                    "flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded-md py-1 text-left transition-[background-color,transform] duration-[var(--duration-press)] ease-[var(--ease-out)] active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-7 md:py-0.5",
                    nested
                      ? "-mx-1.5 px-1.5 pointer-fine:hover:bg-foreground/[0.04]"
                      : "pointer-fine:hover:opacity-90",
                  )}
                  aria-expanded={activityDetailsOpen}
                  aria-controls={detailsId}
                  onClick={() => setActivityDetailsOpen((open) => !open)}
                >
                  {rowBody}
                </button>
              ) : (
                <div className="flex min-w-0 flex-1 items-start gap-2 py-1 md:py-0.5">
                  {rowBody}
                </div>
              )}
              {turnControl ? (
                <span
                  data-slot="activity-turn-control"
                  className="ml-1 mt-1 flex h-[20px] shrink-0 items-center self-start pl-1 md:mt-0.5"
                >
                  {turnControl}
                </span>
              ) : null}
            </div>
            {activityDetailsOpen && hasDetails ? (
              <div
                id={detailsId}
                data-slot="activity-details"
                className={cn(
                  "dev-activity-expand-body mt-2 space-y-2 border-t pt-2",
                  status === "error" || status === "denied"
                    ? "border-current/15"
                    : "border-[var(--border)]",
                )}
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
      ? "min-w-0 rounded-[20px] border border-dashed border-[var(--border)] bg-[var(--dev-user-bg)]/85 text-foreground"
      : isQueued
        ? "min-w-0 rounded-[20px] border border-dashed border-primary/45 bg-[color-mix(in_srgb,var(--dev-user-bg)_72%,transparent)] text-foreground"
        : "min-w-0 rounded-[20px] border border-foreground/[0.05] bg-[var(--dev-user-bg)] text-foreground";
    return (
      <article
        data-slot="message-bubble"
        data-role="user"
        data-partial={message.isPartial ? "true" : undefined}
        className="dev-chat-rail-inset pt-5 pb-2"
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
            className={cn(
              userBodyClass,
              hasAttachments
                ? "max-w-[min(88%,38rem)] overflow-hidden p-2"
                : "max-w-[min(78%,38rem)] px-4 py-2.5",
              "w-fit leading-[1.55] [overflow-wrap:anywhere]",
              animateEnter && "dev-msg-enter-user",
            )}
            style={contentStyle}
          >
            {content.bodyText ? (
              <div className={hasAttachments ? "px-2 pt-1" : undefined}>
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
                className="mt-1 flex items-center justify-end gap-1 text-[11px] text-muted-foreground"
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
    <article
      data-slot="message-bubble"
      data-role={role}
      className="dev-chat-rail-inset pt-2.5 pb-1"
    >
      <div
        data-slot="message-row"
        data-align="start"
        data-find-match={findState ? "true" : undefined}
        data-find-active={findState === "active" ? "true" : undefined}
        className="dev-message-rail mx-auto flex w-full min-w-0 max-w-full justify-start"
      >
        <div
          data-slot="message-body"
          className={cn(
            "w-full min-w-0 bg-transparent px-0 py-0 leading-[1.65] text-foreground [overflow-wrap:anywhere]",
            animateEnter && "dev-msg-enter-assistant",
          )}
          style={contentStyle}
        >
          <MarkdownView
            text={message.text}
            assistantMessageId={role === "assistant" ? message.id : undefined}
            isPartial={message.isPartial}
            trailingInline={streamingCursor}
          />
          {role === "assistant" && !message.isPartial && message.text.trim() ? (
            <AssistantMessageActions
              text={message.text}
              sessionId={sessionId}
              pinned={isLatestAssistant}
            />
          ) : (
            <div className="h-2" aria-hidden="true" />
          )}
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

function AssistantMessageActions({
  text,
  sessionId,
  pinned,
}: {
  text: string;
  sessionId?: string;
  pinned: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(() => {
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
  }, [text]);

  const handleQuote = useCallback(() => {
    if (!sessionId) return;
    useChatStore.getState().setQuotedMessage(sessionId, { from: "assistant", text });
  }, [sessionId, text]);

  return (
    <div
      data-slot="message-actions"
      data-pinned={pinned ? "true" : undefined}
      className="dev-msg-actions mt-1.5 flex h-7 items-center gap-0.5"
    >
      <button
        type="button"
        onClick={handleCopy}
        aria-label={copied ? "已复制回复" : "复制回复"}
        data-slot="message-copy-button"
        className="relative flex size-7 items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-[var(--duration-press)] ease-[var(--ease-out)] active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-fine:hover:bg-muted pointer-fine:hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-2 pointer-coarse:after:content-['']"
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
      {sessionId ? (
        <button
          type="button"
          onClick={handleQuote}
          aria-label="引用回复"
          data-slot="message-quote-button"
          className="relative flex size-7 items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-[var(--duration-press)] ease-[var(--ease-out)] active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-fine:hover:bg-muted pointer-fine:hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-2 pointer-coarse:after:content-['']"
        >
          <CornerUpLeft className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

interface ActivityGroupRowProps {
  messages: ChatMessage[];
  status: ActivityGroupStatus;
  summary: string;
  expanded: boolean;
  lockExpanded?: boolean;
  onToggle: () => void;
  sessionId?: string;
  contentFontSize?: number;
  pendingApprovalToolCallIds: ReadonlySet<string>;
  findMatchIdSet: ReadonlySet<string>;
  activeFindMessageId: string | null;
  turnControlMessageId: string | null;
  turnControl: ReactNode;
}

export const ActivityGroupRow = memo(function ActivityGroupRow({
  messages,
  status,
  summary,
  expanded,
  lockExpanded = false,
  onToggle,
  sessionId,
  contentFontSize,
  pendingApprovalToolCallIds,
  findMatchIdSet,
  activeFindMessageId,
  turnControlMessageId,
  turnControl,
}: ActivityGroupRowProps) {
  const isRunning = status === "running";
  const isCollapsedAlert =
    !expanded && (status === "error" || status === "denied" || status === "waiting_approval");
  const toneClass =
    status === "error" || status === "denied"
      ? isCollapsedAlert
        ? "rounded-full bg-[var(--dev-err-bg)] px-2.5 text-[var(--dev-err-ink)]"
        : "text-[var(--dev-err-ink)]"
      : status === "waiting_approval"
        ? isCollapsedAlert
          ? "rounded-full bg-[var(--dev-warn-bg)] px-2.5 text-[var(--dev-warn-ink)]"
          : "text-[var(--dev-warn-ink)]"
        : "text-muted-foreground pointer-fine:hover:text-foreground";
  const groupTurnControl =
    !expanded && turnControlMessageId && messages.some((m) => m.id === turnControlMessageId)
      ? turnControl
      : null;

  const headerContent = (
    <>
      <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
        {status === "error" ? (
          <CircleAlert className="size-3.5 text-[var(--dev-err-ink)]" />
        ) : status === "denied" ? (
          <Ban className="size-3.5 text-[var(--dev-err-ink)]" />
        ) : (
          <Wrench className={cn("size-3.5", isRunning && "text-[var(--primary)]")} />
        )}
      </span>
      <span className="min-w-0 truncate">
        {isRunning ? <span className="dev-thinking-shimmer">{summary}</span> : summary}
      </span>
      {!lockExpanded ? (
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 opacity-70 transition-transform duration-[var(--duration-micro)] ease-[var(--ease-out)]",
            expanded ? "" : "-rotate-90",
          )}
          aria-hidden="true"
        />
      ) : null}
    </>
  );

  return (
    <section
      data-slot="activity-group"
      data-status={status}
      data-expanded={expanded ? "true" : "false"}
      className="dev-chat-rail-inset py-1"
    >
      <div className="dev-message-rail mx-auto flex w-full min-w-0 max-w-full flex-col">
        <div className="flex min-w-0 items-center gap-2">
          {lockExpanded ? (
            <div
              data-slot="activity-group-toggle"
              className={cn(
                "flex min-h-9 w-fit max-w-full min-w-0 items-center gap-2 py-1 text-left text-[13px] md:min-h-8",
                toneClass,
              )}
            >
              {headerContent}
            </div>
          ) : (
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={expanded}
              data-slot="activity-group-toggle"
              className={cn(
                "group flex min-h-11 w-fit max-w-full min-w-0 items-center gap-2 py-1 text-left text-[13px] transition-[color,background-color,transform] duration-[var(--duration-press)] ease-[var(--ease-out)] active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8",
                toneClass,
              )}
            >
              {headerContent}
            </button>
          )}
          {groupTurnControl ? (
            <span data-slot="activity-turn-control" className="flex shrink-0 items-center">
              {groupTurnControl}
            </span>
          ) : null}
        </div>
        {expanded ? (
          <div
            data-slot="activity-group-items"
            className="dev-activity-expand-body ml-[6.5px] mt-0.5 space-y-0.5 border-l border-[var(--border)] pl-3.5"
          >
            {messages.map((message) => (
              <MessageBubble
                key={message.id}
                message={message}
                sessionId={sessionId}
                nested
                waitingApproval={
                  !!message.activity &&
                  !message.activity.receiptOnly &&
                  pendingApprovalToolCallIds.has(message.activity.id)
                }
                contentFontSize={contentFontSize}
                findState={
                  message.id === activeFindMessageId
                    ? "active"
                    : findMatchIdSet.has(message.id)
                      ? "match"
                      : undefined
                }
                turnControl={message.id === turnControlMessageId ? turnControl : undefined}
              />
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
});
