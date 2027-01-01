import { Check, Circle, LoaderCircle, X } from "lucide-react";
import type { CursorTodo } from "@dev-anywhere/shared";
import { cn } from "@/lib/utils";

interface CursorTodoListProps {
  todos: CursorTodo[];
}

function StatusIcon({ status }: { status: CursorTodo["status"] }) {
  return (
    <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
      {status === "completed" ? (
        <Check className="size-3.5 text-[var(--color-status-success)]" />
      ) : status === "in_progress" ? (
        <LoaderCircle className="size-3.5 text-[var(--color-status-working)] motion-safe:animate-spin" />
      ) : status === "cancelled" ? (
        <X className="size-3.5 text-muted-foreground" />
      ) : (
        <Circle className="size-3 text-muted-foreground/70" />
      )}
    </span>
  );
}

export function CursorTodoList({ todos }: CursorTodoListProps) {
  if (todos.length === 0) return null;
  const completedCount = todos.filter((todo) => todo.status === "completed").length;
  return (
    <div
      data-slot="cursor-todo-list"
      className="rounded-[12px] border border-[var(--border)] bg-muted/75 px-3.5 py-2.5 text-xs"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">任务</span>
        <span className="tabular-nums text-muted-foreground">
          {completedCount}/{todos.length}
        </span>
      </div>
      <ul className="space-y-1.5">
        {todos.map((todo) => (
          <li
            key={todo.id}
            className={cn(
              "flex items-start gap-2 leading-relaxed",
              todo.status === "completed" &&
                "text-muted-foreground line-through decoration-muted-foreground/55",
              todo.status === "cancelled" && "text-muted-foreground",
              todo.status === "in_progress" && "text-foreground",
            )}
          >
            <StatusIcon status={todo.status} />
            <span className="min-w-0">{todo.content}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
