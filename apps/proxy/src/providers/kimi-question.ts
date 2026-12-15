import { IdSchema, type CursorAnswer, type CursorPrompt } from "@dev-anywhere/shared";
import type { AcpPermissionDecision, AcpPermissionOption } from "./acp-session.js";

export function kimiQuestion(
  input: Record<string, unknown>,
  options: AcpPermissionOption[],
  toolCallId?: unknown,
) {
  const useNativeIds =
    options.every(({ optionId }) => IdSchema.safeParse(optionId).success) &&
    new Set(options.map(({ optionId }) => optionId)).size === options.length;
  const question = {
    id: "q-0",
    prompt:
      typeof input.question === "string" && input.question.trim() ? input.question : "请选择一项",
    allowMultiple: false,
    options: options.map(({ optionId, name }, i) => ({
      id: useNativeIds ? optionId : "opt-" + i,
      label: name,
    })),
  };
  const prompt: CursorPrompt = {
    type: "ask_question",
    ...(IdSchema.safeParse(toolCallId).success ? { toolCallId: String(toolCallId) } : {}),
    title: "需要你选择",
    questions: [question],
  };
  return {
    prompt,
    result(answer?: CursorAnswer): AcpPermissionDecision {
      if (answer?.type !== "ask_question" || answer.outcome === "cancelled")
        return { cancelled: true };
      const selected = answer.answers?.find((a) => a.questionId === question.id)
        ?.selectedOptionIds[0];
      const option =
        answer.outcome === "skipped"
          ? (options.find((o) => o.kind.startsWith("reject")) ??
            options.find((o) => /skip|cancel|decline/i.test(o.name)))
          : options[question.options.findIndex((o) => o.id === selected)];
      return option
        ? {
            behavior: option.kind.startsWith("reject") ? "deny" : "allow_once",
            optionId: option.optionId,
          }
        : { cancelled: true };
    },
  };
}
