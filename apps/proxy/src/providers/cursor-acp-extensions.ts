import { validToolCallId, type CursorPrompt } from "@dev-anywhere/shared";
import type { ExtensionDecision, Interaction } from "./interactive-requests.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseAskQuestionPrompt(params: Record<string, unknown>): CursorPrompt | null {
  if (!Array.isArray(params.questions)) return null;
  const questions = params.questions.flatMap((candidate) => {
    if (
      !isRecord(candidate) ||
      typeof candidate.id !== "string" ||
      typeof candidate.prompt !== "string"
    ) {
      return [];
    }
    if (!Array.isArray(candidate.options)) return [];
    const options = candidate.options.flatMap((option) => {
      if (!isRecord(option) || typeof option.id !== "string" || typeof option.label !== "string") {
        return [];
      }
      return [{ id: option.id, label: option.label }];
    });
    if (options.length === 0) return [];
    return [
      {
        id: candidate.id,
        prompt: candidate.prompt,
        options,
        ...(candidate.allowMultiple === true ? { allowMultiple: true } : {}),
      },
    ];
  });
  if (questions.length === 0) return null;
  const toolCallId = validToolCallId(params.toolCallId);
  return {
    type: "ask_question",
    ...(toolCallId ? { toolCallId } : {}),
    ...(typeof params.title === "string" ? { title: params.title } : {}),
    questions,
  };
}

type CursorTodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

function parseTodoStatus(value: unknown): CursorTodoStatus {
  if (
    value === "pending" ||
    value === "in_progress" ||
    value === "completed" ||
    value === "cancelled"
  ) {
    return value;
  }
  return "pending";
}

function parseTodos(
  value: unknown,
): Array<{ id: string; content: string; status: CursorTodoStatus }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const todos = value.flatMap((candidate) => {
    if (
      !isRecord(candidate) ||
      typeof candidate.id !== "string" ||
      typeof candidate.content !== "string"
    ) {
      return [];
    }
    return [
      { id: candidate.id, content: candidate.content, status: parseTodoStatus(candidate.status) },
    ];
  });
  return todos.length ? todos : undefined;
}

function parseCreatePlanPrompt(params: Record<string, unknown>): CursorPrompt | null {
  if (typeof params.plan !== "string") return null;
  const todos = parseTodos(params.todos);
  const phases = Array.isArray(params.phases)
    ? params.phases.flatMap((candidate) => {
        if (!isRecord(candidate) || typeof candidate.name !== "string") return [];
        const phaseTodos = parseTodos(candidate.todos);
        return phaseTodos ? [{ name: candidate.name, todos: phaseTodos }] : [];
      })
    : undefined;
  const toolCallId = validToolCallId(params.toolCallId);
  return {
    type: "create_plan",
    ...(toolCallId ? { toolCallId } : {}),
    ...(typeof params.name === "string" ? { name: params.name } : {}),
    ...(typeof params.overview === "string" ? { overview: params.overview } : {}),
    plan: params.plan,
    ...(todos ? { todos } : {}),
    ...(typeof params.isProject === "boolean" ? { isProject: params.isProject } : {}),
    ...(phases?.length ? { phases } : {}),
  };
}

function extensionResult(
  method: "cursor/ask_question" | "cursor/create_plan",
  decision: ExtensionDecision,
): Record<string, unknown> {
  if (decision.cancelled) {
    return { outcome: { outcome: "cancelled" } };
  }
  const answer = decision.answer;
  if (method === "cursor/ask_question") {
    if (answer?.type !== "ask_question") return { outcome: { outcome: "cancelled" } };
    if (answer.outcome === "answered") {
      return {
        outcome: {
          outcome: "answered",
          answers: answer.answers ?? [],
        },
      };
    }
    return {
      outcome: {
        outcome: answer.outcome,
        ...(answer.reason ? { reason: answer.reason } : {}),
      },
    };
  }
  if (answer?.type !== "create_plan") return { outcome: { outcome: "cancelled" } };
  return {
    outcome: {
      outcome: answer.outcome,
      ...(answer.reason ? { reason: answer.reason } : {}),
    },
  };
}

export function cursorExtension(
  method: "cursor/ask_question" | "cursor/create_plan",
  params: Record<string, unknown>,
): Interaction | null {
  const prompt =
    method === "cursor/ask_question"
      ? parseAskQuestionPrompt(params)
      : parseCreatePlanPrompt(params);
  return prompt && { prompt, result: (decision) => extensionResult(method, decision) };
}
