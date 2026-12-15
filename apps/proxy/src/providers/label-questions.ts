import { IdSchema, type CursorAnswer, type CursorPrompt } from "@dev-anywhere/shared";
import { z } from "zod";
import type { Interaction } from "./interactive-requests.js";

type QuestionPrompt = Extract<CursorPrompt, { type: "ask_question" }>;

const option = z.object({ label: z.string().min(1), description: z.string().optional() });
const question = z.object({ header: z.string().optional(), question: z.string().min(1) });
const codexParams = z.object({
  itemId: z.string().optional(),
  questions: z
    .array(
      question.extend({
        id: z.string().min(1),
        isOther: z.boolean().optional(),
        isSecret: z.boolean().optional(),
        options: z.array(option).nullish(),
      }),
    )
    .min(1),
});
const claudeInput = z.object({
  questions: z
    .array(
      question.extend({
        multiSelect: z.boolean().optional(),
        options: z.array(option).min(1),
      }),
    )
    .min(1),
});

// Labels are neither bounded nor unique. Only the positional IDs cross the
// approval protocol; the provider receives the exact original labels.
function toQuestion(
  q: z.infer<typeof question> & { options?: z.infer<typeof option>[] | null },
  index: number,
) {
  return {
    id: "q-" + index,
    prompt: q.question,
    ...(q.header ? { header: q.header } : {}),
    options: (q.options ?? []).map((entry, i) => ({ id: "opt-" + i, ...entry })),
  };
}

function selectedLabels(
  q: QuestionPrompt["questions"][number],
  answer: Extract<CursorAnswer, { type: "ask_question" }>,
): string[] {
  const selection = answer.answers?.find((a) => a.questionId === q.id);
  if (!selection) return [];
  const labels = new Map(q.options.map((item) => [item.id, item.label]));
  const chosen = selection.selectedOptionIds.flatMap((id) => labels.get(id) ?? []);
  const other = selection.freeText?.trim();
  if (q.allowOther && other) chosen.push(other);
  return chosen;
}

export function codexUserInput(params: unknown): Interaction | null {
  const parsed = codexParams.safeParse(params);
  if (!parsed.success) return null;
  const { itemId, questions } = parsed.data;
  const prompt: QuestionPrompt = {
    type: "ask_question",
    ...(IdSchema.safeParse(itemId).success ? { toolCallId: itemId } : {}),
    questions: questions.map((q, i) => ({
      ...toQuestion(q, i),
      allowOther: Boolean(q.isOther || !q.options?.length),
      secret: Boolean(q.isSecret),
    })),
  };
  return {
    prompt,
    result({ answer, cancelled }) {
      if (cancelled || answer?.type !== "ask_question" || answer.outcome !== "answered") {
        return { answers: {} };
      }
      const answers = new Map<string, { answers: string[] }>();
      prompt.questions.forEach((q, i) => {
        const id = questions[i].id;
        const entry = answers.get(id) ?? { answers: [] };
        entry.answers.push(...selectedLabels(q, answer));
        answers.set(id, entry);
      });
      return { answers: Object.fromEntries(answers) };
    },
  };
}

export function parseClaudeAskQuestionInput(
  toolName: string,
  input: unknown,
  toolUseId?: unknown,
): QuestionPrompt | undefined {
  if (toolName !== "AskUserQuestion") return;
  const parsed = claudeInput.safeParse(input);
  if (!parsed.success) return;
  return {
    type: "ask_question",
    ...(IdSchema.safeParse(toolUseId).success ? { toolCallId: String(toolUseId) } : {}),
    questions: parsed.data.questions.map((q, i) => ({
      ...toQuestion(q, i),
      allowMultiple: Boolean(q.multiSelect),
      allowOther: true,
    })),
  };
}

export function claudeQuestionDecision(
  input: Record<string, unknown>,
  prompt: QuestionPrompt,
  answer?: CursorAnswer,
) {
  if (answer?.type !== "ask_question" || answer.outcome !== "answered") {
    return { behavior: "deny" as const, message: "User skipped the question." };
  }
  const answers = Object.fromEntries(
    prompt.questions.map((q) => [q.prompt, selectedLabels(q, answer).join(", ")]),
  );
  return { behavior: "allow" as const, updatedInput: { ...input, answers } };
}
