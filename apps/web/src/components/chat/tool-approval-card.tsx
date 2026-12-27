import { useRef, useState, type ComponentType, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronUp,
  Eye,
  FilePen,
  Globe,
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
}

export function ToolApprovalCard({
  approval,
  sessionId,
  container,
  queuePosition,
  queueSize,
}: ToolApprovalCardProps) {
  const [submitted, setSubmitted] = useState<ToolApprovalRequest>();
  const acted = approval.submitted || submitted === approval;
  const [expanded, setExpanded] = useState(false);
  const transportReady = useAppStore((state) => state.connected && state.proxyOnline);
  const cardRef = useRef<HTMLDivElement>(null);

  if (approval.status !== "pending") return null;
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

  function send(decision: "allow" | "deny", whitelistTool = false, optionId?: string) {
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
    setSubmitted(approval);
    useChatStore.getState().markApprovalSubmitted(sessionId, approval.requestId);
    // 状态由 proxy 的 permission_decision_result 回写，避免 UI 本地假定 provider/worker 已收到决策。
  }

  return renderContainer(
    <div
      ref={cardRef}
      tabIndex={-1}
      data-slot="tool-approval-card"
      data-status="pending"
      className={cn(
        "dev-chat-floating-card overflow-hidden rounded-xl border border-[var(--color-status-warning)]/45 p-3 flex flex-col gap-3 ring-1 ring-[var(--color-status-warning)]/20",
        container === "inline" && "w-full min-w-0 max-w-full",
        container === "floating" && "fixed bottom-4 right-4 w-[360px] max-w-[90vw] shadow-lg z-20",
      )}
      role="region"
      aria-label={`工具审批：${action.text}`}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        aria-label={expanded ? "收起详情" : "展开详情"}
        className="flex min-h-11 min-w-0 items-center gap-2 rounded p-2 text-left -m-2 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 md:p-1 md:-m-1"
      >
        <Icon className="size-4 shrink-0 text-[var(--color-status-warning)]" aria-hidden="true" />
        <span data-slot="tool-approval-name" className="min-w-0 truncate text-sm font-semibold">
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
        {summaryText ? (
          <span
            data-slot="tool-approval-summary"
            className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
          >
            {summaryText}
          </span>
        ) : null}
        {expanded ? (
          <ChevronUp className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <ChevronDown
            className="ml-auto size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        )}
      </button>
      {expanded &&
        (previewDetails.length > 0 ? (
          <div
            data-slot="tool-approval-preview"
            className="min-w-0 space-y-2 border-t border-border pt-2 text-xs"
          >
            {showFullToolNameInDetails ? (
              <pre
                data-slot="tool-approval-command"
                className="max-h-[50vh] overflow-auto rounded bg-muted p-2 font-mono text-xs whitespace-pre-wrap break-words"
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
            className="text-xs bg-muted rounded p-2 overflow-auto font-mono max-h-[50vh] whitespace-pre-wrap break-words"
          >
            {hasInput ? JSON.stringify(approval.input, null, 2) : approval.toolName}
          </pre>
        ))}
      {approval.options?.length ? (
        <div className="flex flex-wrap justify-end gap-2">
          {approval.options.map((option) => {
            const isAllow = option.kind === "allow_once" || option.kind === "allow_always";
            const isAlways = option.kind === "allow_always";
            return (
              <Button
                key={option.optionId}
                variant={isAllow ? "default" : "ghost"}
                size="sm"
                className={cn(
                  "h-11 md:h-8",
                  !isAllow && "text-destructive hover:bg-destructive/10 hover:text-destructive",
                )}
                disabled={acted || !transportReady}
                onClick={() => send(isAllow ? "allow" : "deny", isAlways, option.optionId)}
                data-action={option.kind}
              >
                {option.name}
              </Button>
            );
          })}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <Button
            variant="ghost"
            size="sm"
            className="h-11 text-muted-foreground md:h-8"
            disabled={acted || !transportReady}
            onClick={() => send("allow", true)}
            data-action="always"
          >
            始终允许
          </Button>
          <div className="flex gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="h-11 text-destructive hover:bg-destructive/10 hover:text-destructive md:h-8"
              disabled={acted || !transportReady}
              onClick={() => send("deny")}
              data-action="deny"
            >
              拒绝
            </Button>
            <Button
              size="sm"
              className="h-11 md:h-8"
              disabled={acted || !transportReady}
              onClick={() => send("allow")}
              data-action="allow"
            >
              允许
            </Button>
          </div>
        </div>
      )}
    </div>,
  );
}
