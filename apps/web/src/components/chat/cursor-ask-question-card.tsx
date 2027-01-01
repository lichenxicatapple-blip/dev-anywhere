import { useId, useState } from "react";
import type { CursorPrompt } from "@dev-anywhere/shared";
import type { ToolApprovalRequest } from "@/stores/chat-store";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { usePromptAnswer } from "./use-prompt-answer";

interface CursorAskQuestionCardProps {
  approval: ToolApprovalRequest;
  sessionId: string;
}

type Question = Extract<CursorPrompt, { type: "ask_question" }>["questions"][number];
type Selection = { ids: string[]; text: string };
const EMPTY: Selection = { ids: [], text: "" };

function QuestionField({
  question,
  value,
  disabled,
  onChange,
}: {
  question: Question;
  value: Selection;
  disabled: boolean;
  onChange: (value: Selection) => void;
}) {
  const id = useId();
  const multiple = question.allowMultiple;
  const { ids, text } = value;

  function choose(optionId: string) {
    if (!multiple) return onChange({ ids: [optionId], text: "" });
    onChange({
      ids: ids.includes(optionId) ? ids.filter((item) => item !== optionId) : [...ids, optionId],
      text,
    });
  }

  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2">
      <legend className="mb-2 w-full">
        {(question.header || question.optional) && (
          <span className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {question.header && (
              <span className="rounded-md bg-muted px-2 py-0.5">{question.header}</span>
            )}
            {question.optional && <span>可选</span>}
          </span>
        )}
        <span id={id} className="whitespace-pre-wrap font-medium leading-relaxed text-foreground">
          {question.prompt}
        </span>
      </legend>
      {question.options.length > 0 && (
        <div
          role={multiple ? "group" : "radiogroup"}
          aria-labelledby={id}
          className="flex flex-col gap-2"
        >
          {question.options.map((option) => {
            const active = ids.includes(option.id);
            return (
              <label
                key={option.id}
                className={cn(
                  "flex min-h-11 w-full cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left whitespace-normal transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                  disabled && "cursor-default opacity-60",
                  active ? "border-primary bg-primary/5" : "border-border hover:bg-muted/60",
                )}
              >
                <input
                  type={multiple ? "checkbox" : "radio"}
                  name={id}
                  value={option.id}
                  checked={active}
                  onChange={() => choose(option.id)}
                  className="mt-0.5 size-4 shrink-0 cursor-[inherit] accent-primary focus-visible:outline-hidden"
                />
                <span className="min-w-0 flex-1">
                  <span className="font-medium leading-5">{option.label}</span>
                  {option.recommended && (
                    <span className="ml-2 inline-block rounded-md bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
                      推荐
                    </span>
                  )}
                  {option.description && (
                    <span className="mt-1 block whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                      {option.description}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </div>
      )}
      {(question.allowOther || !question.options.length) && (
        <input
          type={question.secret ? "password" : "text"}
          aria-labelledby={id}
          autoComplete="off"
          placeholder={question.otherPlaceholder || "输入其他回答…"}
          value={text}
          onChange={(event) => {
            const next = event.target.value;
            onChange({ ids: !multiple && next.trim() ? [] : ids, text: next });
          }}
          className="min-h-11 w-full min-w-0 rounded-xl border border-input bg-transparent px-3 text-base outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 md:text-sm"
        />
      )}
    </fieldset>
  );
}

export function CursorAskQuestionCard({ approval, sessionId }: CursorAskQuestionCardProps) {
  const prompt = approval.cursorPrompt;
  const [selections, setSelections] = useState(new Map<string, Selection>());
  const { disabled, resolved, send } = usePromptAnswer(approval, sessionId);
  if (prompt?.type !== "ask_question") return null;

  if (resolved) {
    const approved = approval.status === "approved";
    return (
      <div
        data-slot="cursor-ask-question-card"
        data-status={approval.status}
        className="rounded-[14px] border border-border bg-card px-3.5 py-2.5 text-xs [overflow-wrap:anywhere]"
      >
        <div
          className={cn(
            "font-medium",
            approved ? "text-[var(--color-status-success)]" : "text-destructive",
          )}
        >
          {approved ? "已回答" : "已跳过"}：{prompt.title || "提问"}
        </div>
      </div>
    );
  }

  const answers = prompt.questions.map((q) => {
    const choice = selections.get(q.id) ?? EMPTY;
    const freeText = choice.text.trim();
    return {
      questionId: q.id,
      selectedOptionIds: choice.ids,
      ...(freeText ? { freeText } : {}),
    };
  });
  const canSubmit =
    answers.length > 0 &&
    answers.every(
      (answer, i) =>
        prompt.questions[i].optional ||
        answer.selectedOptionIds.length > 0 ||
        Boolean(answer.freeText),
    );

  return (
    <div
      data-slot="cursor-ask-question-card"
      data-status="pending"
      className="dev-chat-floating-card min-w-0 rounded-xl border border-border p-3 text-sm [overflow-wrap:anywhere]"
    >
      <div className="mb-3 font-medium">{prompt.title || "需要你选择"}</div>
      <div className="space-y-4">
        {prompt.questions.map((question) => (
          <QuestionField
            key={question.id}
            question={question}
            value={selections.get(question.id) ?? EMPTY}
            disabled={disabled}
            onChange={(next) => setSelections((prev) => new Map(prev).set(question.id, next))}
          />
        ))}
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          className="h-11 text-muted-foreground md:h-8"
          disabled={disabled}
          onClick={() => send({ type: "ask_question", outcome: "skipped" })}
        >
          跳过
        </Button>
        <Button
          size="sm"
          className="h-11 md:h-8"
          disabled={disabled || !canSubmit}
          onClick={() => send({ type: "ask_question", outcome: "answered", answers })}
        >
          提交
        </Button>
      </div>
    </div>
  );
}
