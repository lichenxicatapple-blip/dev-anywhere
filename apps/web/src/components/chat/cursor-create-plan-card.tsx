import { usePromptAnswer } from "./use-prompt-answer";
import type { CursorPrompt } from "@dev-anywhere/shared";
import type { ToolApprovalRequest } from "@/stores/chat-store";
import { Button } from "@/components/ui/button";
import { MarkdownView } from "./markdown-view";
import { cn } from "@/lib/utils";

interface CursorCreatePlanCardProps {
  approval: ToolApprovalRequest;
  sessionId: string;
}

function isCreatePlan(
  prompt: CursorPrompt | undefined,
): prompt is Extract<CursorPrompt, { type: "create_plan" }> {
  return prompt?.type === "create_plan";
}

export function CursorCreatePlanCard({ approval, sessionId }: CursorCreatePlanCardProps) {
  const prompt = isCreatePlan(approval.cursorPrompt) ? approval.cursorPrompt : null;
  const { disabled, resolved, send } = usePromptAnswer(approval, sessionId);

  if (!prompt) return null;

  if (resolved) {
    const color =
      approval.status === "approved" ? "text-[var(--color-status-success)]" : "text-destructive";
    return (
      <div
        data-slot="cursor-create-plan-card"
        data-status={approval.status}
        className="rounded-md border border-border bg-card px-3 py-2 text-xs [overflow-wrap:anywhere]"
      >
        <div className={cn("font-medium", color)}>
          {approval.status === "approved" ? "已接受计划" : "已拒绝计划"}
          {prompt.name ? `：${prompt.name}` : ""}
        </div>
      </div>
    );
  }

  return (
    <div
      data-slot="cursor-create-plan-card"
      className="dev-chat-floating-card min-w-0 rounded-xl border border-border p-3 text-sm [overflow-wrap:anywhere]"
    >
      <div className="mb-1 font-medium">{prompt.name || "执行计划"}</div>
      {prompt.overview ? (
        <div className="mb-2 text-xs text-muted-foreground">{prompt.overview}</div>
      ) : null}
      <div className="max-h-[50vh] overflow-auto rounded-md bg-muted/40 p-2">
        <MarkdownView text={prompt.plan} />
      </div>
      {prompt.todos?.length ? (
        <ul className="mt-3 space-y-1 text-xs text-muted-foreground">
          {prompt.todos.map((todo) => (
            <li key={todo.id}>
              {todo.status === "completed" ? "✓" : "○"} {todo.content}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-4 flex justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          className="h-11 text-destructive hover:bg-destructive/10 hover:text-destructive md:h-8"
          disabled={disabled}
          onClick={() => send({ type: "create_plan", outcome: "rejected" })}
        >
          拒绝
        </Button>
        <Button
          size="sm"
          className="h-11 md:h-8"
          disabled={disabled}
          onClick={() => send({ type: "create_plan", outcome: "accepted" })}
        >
          接受计划
        </Button>
      </div>
    </div>
  );
}
