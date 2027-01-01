import { Check, Circle } from "lucide-react";
import { usePromptAnswer } from "./use-prompt-answer";
import type { CursorPrompt } from "@dev-anywhere/shared";
import type { ToolApprovalRequest } from "@/stores/chat-store";
import { Button } from "@/components/ui/button";
import { MarkdownView } from "./markdown-view";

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
  const { disabled, send } = usePromptAnswer(approval, sessionId);

  if (!prompt || approval.status !== "pending") return null;

  return (
    <div
      data-slot="cursor-create-plan-card"
      className="dev-chat-floating-card min-w-0 rounded-[16px] p-3.5 text-sm [overflow-wrap:anywhere]"
    >
      <div className="mb-1 font-medium">{prompt.name || "执行计划"}</div>
      {prompt.overview ? (
        <div className="mb-2 text-xs text-muted-foreground">{prompt.overview}</div>
      ) : null}
      <div className="max-h-[50vh] overflow-auto rounded-[12px] bg-[var(--dev-code-bg)] p-3">
        <MarkdownView text={prompt.plan} />
      </div>
      {prompt.todos?.length ? (
        <ul className="mt-3 space-y-1.5 text-xs text-muted-foreground">
          {prompt.todos.map((todo) => (
            <li key={todo.id} className="flex items-start gap-2">
              {todo.status === "completed" ? (
                <Check
                  className="mt-0.5 size-3.5 shrink-0 text-[var(--color-status-success)]"
                  aria-hidden="true"
                />
              ) : (
                <Circle
                  className="mt-0.5 size-3 shrink-0 text-muted-foreground/70"
                  aria-hidden="true"
                />
              )}
              <span>{todo.content}</span>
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
