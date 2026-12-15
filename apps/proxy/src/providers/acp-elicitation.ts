import { IdSchema, type CursorPrompt } from "@dev-anywhere/shared";
import { z } from "zod";
import type { Interaction } from "./interactive-requests.js";

const metadata = { title: z.string().optional(), description: z.string().optional() };
const choice = z.object({ const: z.string(), ...metadata });
const choices = z.array(choice).min(1);
const values = z.array(z.string()).min(1);
const stringField = z.strictObject({
  type: z.literal("string"),
  ...metadata,
  oneOf: choices.optional(),
  enum: values.optional(),
  default: z.string().optional(),
  format: z.enum(["text", "password"]).optional(),
});
const arrayField = z.strictObject({
  type: z.literal("array"),
  ...metadata,
  items: z.strictObject({
    type: z.literal("string").optional(),
    anyOf: choices.optional(),
    enum: values.optional(),
  }),
  default: z.array(z.string()).optional(),
  uniqueItems: z.boolean().optional(),
});
const schema = z.strictObject({
  type: z.literal("object"),
  ...metadata,
  $schema: z.string().optional(),
  properties: z.record(z.string(), z.union([stringField, arrayField])),
  required: z.array(z.string()).optional(),
  additionalProperties: z.literal(false).optional(),
});

type Field = z.infer<typeof stringField> | z.infer<typeof arrayField>;

function getChoices(field: Field): z.infer<typeof choice>[] | undefined {
  const options = field.type === "array" ? field.items.anyOf : field.oneOf;
  const literals = field.type === "array" ? field.items.enum : field.enum;
  if (options && literals) return;
  return (
    options ??
    literals?.map((value) => ({ const: value })) ??
    (field.type === "string" ? [] : undefined)
  );
}

// Accept only forms we can represent in full. A JSON-RPC error for other
// schemas lets the CLI fall back to asking in the chat.
export function parseElicitation(params: Record<string, unknown>): Interaction | null {
  if (params.mode !== undefined && params.mode !== "form") return null;
  const parsed = schema.safeParse(params.requestedSchema);
  if (!parsed.success) return null;
  const { properties, required = [] } = parsed.data;
  const fields = new Map(Object.entries(properties));
  if (!fields.size || required.some((key) => !fields.has(key))) return null;

  const pairs = new Map<string, string>();
  for (const [key, field] of fields) {
    if (!/^q\d+$/u.test(key) || !getChoices(field)?.length) continue;
    const other = fields.get(key + "_other");
    if (
      other?.type === "string" &&
      !other.oneOf &&
      !other.enum &&
      !required.includes(key + "_other")
    ) {
      pairs.set(key, key + "_other");
    }
  }

  const title = typeof params.message === "string" ? params.message.trim() : "";
  const genericTitle = /^the agent has (?:a question|(?:\d+ )?questions?)\.?$/iu.test(title);
  const prompt: Extract<CursorPrompt, { type: "ask_question" }> = {
    type: "ask_question",
    ...(IdSchema.safeParse(params.toolCallId).success
      ? { toolCallId: String(params.toolCallId) }
      : {}),
    ...(title && !genericTitle ? { title } : {}),
    questions: [],
  };
  const bindings = new Map<
    string,
    { key: string; otherKey?: string; options: Map<string, string> }
  >();
  const otherKeys = new Set(pairs.values());
  for (const [key, field] of fields) {
    if (otherKeys.has(key)) continue;
    const entries = getChoices(field);
    if (!entries) return null;
    const otherKey = pairs.get(key);
    const other = otherKey ? fields.get(otherKey) : undefined;
    const otherPlaceholder = [other?.title, other?.description]
      .map((text) => text?.trim())
      .find(
        (text) => text && !/^other$/iu.test(text) && !/^optional free-form answer\b/iu.test(text),
      );
    const id = "q-" + prompt.questions.length;
    const options = new Map<string, string>();
    bindings.set(id, { key, otherKey, options });
    prompt.questions.push({
      id,
      prompt: field.title || field.description || key,
      options: entries.map((entry, i) => {
        const optionId = "opt-" + i;
        options.set(optionId, entry.const);
        const title = entry.title || entry.const;
        const label = title.replace(/^\(recommended\)\s+/iu, "");
        return {
          id: optionId,
          label,
          ...(title !== label ? { recommended: true } : {}),
          ...(entry.description ? { description: entry.description } : {}),
        };
      }),
      allowMultiple: field.type === "array",
      allowOther: Boolean(other || !entries.length),
      ...(otherPlaceholder ? { otherPlaceholder } : {}),
      // The two wire fields are alternatives for one required answer.
      optional: !otherKey && !required.includes(key),
      ...((field.type === "string" && field.format === "password") ||
      (other?.type === "string" && other.format === "password")
        ? { secret: true }
        : {}),
    });
  }
  return {
    prompt,
    result({ answer, cancelled }) {
      if (cancelled || answer?.type !== "ask_question" || answer.outcome === "cancelled")
        return { action: "cancel" };
      if (answer.outcome === "skipped") return { action: "decline" };
      const content = new Map<string, string | string[]>();
      for (const q of prompt.questions) {
        const binding = bindings.get(q.id)!;
        const selection = answer.answers?.find((a) => a.questionId === q.id);
        const selected =
          selection?.selectedOptionIds.flatMap((id) => binding.options.get(id) ?? []) ?? [];
        const text = q.allowOther && selection?.freeText?.trim();
        if (selected.length) content.set(binding.key, q.allowMultiple ? selected : selected[0]);
        if (text && (!selected.length || q.allowMultiple))
          content.set(binding.otherKey ?? binding.key, text);
        if (!q.optional && !selected.length && !text) return { action: "decline" };
      }
      return { action: "accept", content: Object.fromEntries(content) };
    },
  };
}
