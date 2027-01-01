import { useRef, useState, type ComponentType, type ReactNode } from "react";
import {
  ChevronDown,
  Eye,
  FilePen,
  Globe,
  LoaderCircle,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { useChatStore, type ToolApprovalRequest } from "@/stores/chat-store";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { Button } from "@/components/ui/button";
import { describeToolActivity } from "@dev-anywhere/shared";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";
import { toast } from "@/components/toast";
import { getClaudeToolActivityDetails } from "@/lib/claude-activity-summary";
import { ActivityDetailView } from "./activity-detail-view";

const TOOL_ICONS: Record<
  ReturnType<typeof describeToolActivity>["kind"],
  ComponentType<{ className?: string }>
> = {
  edit: FilePen,
  read: Eye,
  command: Terminal,
  search: Search,
  web: Globe,
  question: Wrench,
  tool: Wrench,
};

interface ToolApprovalCardProps {
  approval: ToolApprovalRequest;
  sessionId: string;
  container: "inline" | "floating";
  queuePosition?: number;
  queueSize?: number;
  exiting?: boolean;
}

function DecisionLabel({ pending, children }: { pending: boolean; children: ReactNode }) {
  return (
    <span className="relative inline-flex items-center justify-center">
      <span
        className={cn("transition-opacity duration-150", pending ? "opacity-0" : "opacity-100")}
      >
        {children}
      </span>
      {pending ? (
        <LoaderCircle className="absolute size-3.5 motion-safe:animate-spin" aria-hidden="true" />
      ) : null}
    </span>
  );
}

export function ToolApprovalCard({
  approval,
  sessionId,
  container,
  queuePosition,
  queueSize,
  exiting = false,
}: ToolApprovalCardProps) {
  const [submittedState, setSubmittedState] = useState<{
    approval: ToolApprovalRequest;
    requestId: string;
    decisionKey: string;
  }>();
  const activeDecision =
    submittedState?.approval === approval ||
    ((approval.submitted || exiting) && submittedState?.requestId === approval.requestId)
      ? submittedState.decisionKey
      : null;
  const acted = approval.submitted || activeDecision !== null || exiting;
  const [expanded, setExpanded] = useState(false);
  const transportReady = useAppStore((state) => state.connected && state.proxyOnline);
  const cardRef = useRef<HTMLDivElement>(null);

  if (approval.status !== "pending" && !exiting) return null;
  const action = describeToolActivity(approval.toolName, approval.input);
  const hasInput = Object.keys(approval.input).some((key) => key !== "kind");
  const summaryText = action.target;
  const previewDetails = hasInput
    ? getClaudeToolActivityDetails(approval.toolName, approval.input).filter(
        (item) => item.content.length,
      )
    : [];
  const showFullToolNameInDetails =
    hasInput &&
    (approval.toolName.length > 48 || /[\r\n]/u.test(approval.toolName)) &&
    !Object.values(approval.input).some((value) => value === approval.toolName);
  const Icon = TOOL_ICONS[action.kind];
  const queueLabel =
    queueSize && queueSize > 1 && queuePosition ? `${queuePosition}/${queueSize}` : null;

  function renderContainer(content: ReactNode) {
    if (container === "floating") return content;
    return (
      <div
        data-slot="tool-approval-row"
        className="dev-message-rail pointer-events-auto mx-auto w-full min-w-0"
      >
        {content}
      </div>
    );
  }

  function send(
    decision: "allow" | "deny",
    decisionKey: string,
    whitelistTool = false,
    optionId?: string,
  ) {
    if (acted) return;
    const relay = relayClientRef;
    if (!relay) return;
    if (!transportReady) {
      toast.warning("连接恢复后再审批");
      return;
    }
    const sent =
      decision === "allow"
        ? relay.sendControl({
            type: "tool_approve",
            sessionId,
            payload: {
              toolId: approval.requestId,
              whitelistTool,
              ...(optionId ? { optionId } : {}),
            },
          })
        : relay.sendControl({
            type: "tool_deny",
            sessionId,
            payload: { toolId: approval.requestId, ...(optionId ? { optionId } : {}) },
          });
    if (!sent) {
      toast.warning("连接恢复后再审批");
      return;
    }
    setSubmittedState({ approval, requestId: approval.requestId, decisionKey });
    useChatStore.getState().markApprovalSubmitted(sessionId, approval.requestId);
    // 状态由 proxy 的 permission_decision_result 回写，避免 UI 本地假定 provider/worker 已收到决策。
  }

  const buttonDimClass = (key: string) =>
    activeDecision !== null
      ? activeDecision === key
        ? "disabled:opacity-100"
        : "disabled:opacity-30"
      : "disabled:opacity-45";

  return renderContainer(
    <div
      ref={cardRef}
      tabIndex={-1}
      data-slot="tool-approval-card"
      data-status={exiting ? "exiting" : "pending"}
      data-exiting={exiting ? "true" : undefined}
      aria-hidden={exiting ? "true" : undefined}
      inert={exiting ? true : undefined}
      className={cn(
        "dev-approval-card overflow-hidden rounded-[18px] p-4 flex flex-col gap-3",
        exiting && "pointer-events-none",
        container === "inline" && "w-full min-w-0 max-w-full",
        container === "floating" && "fixed bottom-4 right-4 w-[360px] max-w-[90vw] z-20",
      )}
      role="region"
      aria-label={`工具审批：${action.text}`}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex min-h-9 min-w-0 w-full flex-col gap-2 rounded-[10px] text-left transition-[opacity,transform] duration-[var(--duration-press)] ease-[var(--ease-out)] active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-7"
      >
        <div className="flex w-full min-w-0 items-center gap-2">
          <Icon className="size-4 shrink-0 text-[var(--color-status-warning)]" aria-hidden="true" />
          <span
            data-slot="tool-approval-name"
            className="min-w-0 truncate text-[14px] font-medium text-foreground"
          >
            {action.verb}
          </span>
          {queueLabel && (
            <span
              className="shrink-0 text-xs tabular-nums text-muted-foreground"
              aria-label={`第 ${queuePosition} 个审批，共 ${queueSize} 个`}
            >
              {queueLabel}
            </span>
          )}
          <ChevronDown
            className={cn(
              "ml-auto size-4 shrink-0 text-muted-foreground transition-transform duration-[var(--duration-micro)] ease-[var(--ease-out)]",
              expanded && "rotate-180",
            )}
            aria-hidden="true"
          />
        </div>
        {summaryText && !expanded ? (
          <div
            data-slot="tool-approval-summary"
            className="w-full min-w-0 rounded-[10px] bg-muted/80 px-3 py-2 font-mono text-[12.5px] leading-[1.5] text-foreground/90 break-words line-clamp-2 dark:bg-black/25"
          >
            {summaryText}
          </div>
        ) : null}
      </button>
      {expanded &&
        (previewDetails.length > 0 ? (
          <div
            data-slot="tool-approval-preview"
            className="dev-activity-expand-body min-w-0 space-y-2 border-t border-[var(--border)] pt-2.5 text-xs"
          >
            {showFullToolNameInDetails ? (
              <pre
                data-slot="tool-approval-command"
                className="max-h-[50vh] overflow-auto overscroll-contain rounded-[10px] bg-[var(--dev-code-bg)] p-2.5 font-mono text-xs whitespace-pre-wrap break-words"
              >
                {approval.toolName}
              </pre>
            ) : null}
            {previewDetails.map((item, index) => (
              <ActivityDetailView key={`${item.title}-${index}`} detail={item} />
            ))}
          </div>
        ) : (
          <pre
            data-slot="tool-approval-json"
            className="dev-activity-expand-body max-h-[50vh] overflow-auto overscroll-contain rounded-[10px] bg-[var(--dev-code-bg)] p-2.5 font-mono text-xs whitespace-pre-wrap break-words"
          >
            {hasInput ? JSON.stringify(approval.input, null, 2) : approval.toolName}
          </pre>
        ))}
      {approval.options?.length ? (
        <div className="flex flex-wrap justify-end gap-2.5">
          {approval.options.map((option) => {
            const isAllow = option.kind === "allow_once" || option.kind === "allow_always";
            const isAlways = option.kind === "allow_always";
            const isPending = activeDecision === option.optionId;
            return (
              <Button
                key={option.optionId}
                variant={isAllow ? "default" : "ghost"}
                size="sm"
                className={cn(
                  "h-10 rounded-[10px] px-3.5 text-[13.5px] font-medium transition-[opacity,background-color,transform] duration-[var(--duration-micro)] ease-[var(--ease-out)] active:not-disabled:scale-[0.97] md:h-8 md:text-sm",
                  isAllow && "bg-foreground text-background pointer-fine:hover:bg-foreground/90",
                  !isAllow &&
                    "border border-destructive/20 bg-destructive/[0.12] text-[var(--dev-err-ink)] pointer-fine:hover:bg-destructive/[0.18]",
                  buttonDimClass(option.optionId),
                )}
                disabled={acted || !transportReady}
                aria-busy={isPending ? "true" : undefined}
                onClick={() =>
                  send(isAllow ? "allow" : "deny", option.optionId, isAlways, option.optionId)
                }
                data-action={option.kind}
              >
                <DecisionLabel pending={isPending}>{option.name}</DecisionLabel>
              </Button>
            );
          })}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <Button
            variant="ghost"
            size="sm"
            className={cn(
              "relative h-10 rounded-[10px] px-1.5 text-[13px] font-normal text-foreground/75 transition-[opacity,color,transform] duration-[var(--duration-micro)] ease-[var(--ease-out)] active:not-disabled:scale-[0.97] pointer-fine:hover:bg-transparent pointer-fine:hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-1 pointer-coarse:after:content-[''] md:h-8",
              buttonDimClass("always"),
            )}
            disabled={acted || !transportReady}
            aria-busy={activeDecision === "always" ? "true" : undefined}
            onClick={() => send("allow", "always", true)}
            data-action="always"
          >
            <DecisionLabel pending={activeDecision === "always"}>始终允许</DecisionLabel>
          </Button>
          <div className="flex gap-3">
            <Button
              variant="ghost"
              size="sm"
              className={cn(
                "relative h-10 min-w-[68px] rounded-[10px] border border-destructive/20 bg-destructive/[0.12] px-3.5 text-[13.5px] font-medium text-[var(--dev-err-ink)] transition-[opacity,background-color,transform] duration-[var(--duration-micro)] ease-[var(--ease-out)] active:not-disabled:scale-[0.97] pointer-fine:hover:bg-destructive/[0.18] pointer-coarse:after:absolute pointer-coarse:after:-inset-y-1 pointer-coarse:after:-inset-x-0.5 pointer-coarse:after:content-[''] md:h-8 md:text-sm",
                buttonDimClass("deny"),
              )}
              disabled={acted || !transportReady}
              aria-busy={activeDecision === "deny" ? "true" : undefined}
              onClick={() => send("deny", "deny")}
              data-action="deny"
            >
              <DecisionLabel pending={activeDecision === "deny"}>拒绝</DecisionLabel>
            </Button>
            <Button
              size="sm"
              className={cn(
                "relative h-10 min-w-[68px] rounded-[10px] bg-foreground px-4 text-[13.5px] font-medium text-background transition-[opacity,background-color,transform] duration-[var(--duration-micro)] ease-[var(--ease-out)] active:not-disabled:scale-[0.97] pointer-fine:hover:bg-foreground/90 pointer-coarse:after:absolute pointer-coarse:after:-inset-y-1 pointer-coarse:after:-inset-x-0.5 pointer-coarse:after:content-[''] md:h-8 md:text-sm",
                buttonDimClass("allow"),
              )}
              disabled={acted || !transportReady}
              aria-busy={activeDecision === "allow" ? "true" : undefined}
              onClick={() => send("allow", "allow")}
              data-action="allow"
            >
              <DecisionLabel pending={activeDecision === "allow"}>允许</DecisionLabel>
            </Button>
          </div>
        </div>
      )}
    </div>,
  );
}
