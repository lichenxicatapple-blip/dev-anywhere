import { expect, it } from "vitest";
import { CursorPromptSchema } from "@dev-anywhere/shared";
import { parseElicitation } from "#src/providers/acp-elicitation.js";

const long = "key".repeat(100);
const properties = {
  q1_other: { type: "string", title: "Other" },
  q1: {
    type: "string",
    title: "Theme?",
    oneOf: [
      { const: long, title: "(Recommended) Indigo" },
      { const: "2", title: "Amber" },
    ],
  },
  q2: {
    type: "array",
    title: "Features?",
    items: {
      anyOf: [
        { const: "1", title: "Chart" },
        { const: "2", title: "Chart" },
      ],
    },
  },
  q2_other: { type: "string", description: "Anything else?" },
  [long]: { type: "string", title: "Note" },
};
const form = {
  message: "The agent has 3 questions.",
  mode: "form",
  toolCallId: long,
  requestedSchema: { type: "object", properties, required: ["q1"] },
};

it("maps the agy single/multi schema in both directions with short IDs and paired Other fields", () => {
  const interaction = parseElicitation(form)!;
  expect(interaction.prompt).not.toHaveProperty("title");
  if (interaction.prompt.type !== "ask_question") throw new Error("Expected question form");
  expect(interaction.prompt.questions[0]).not.toHaveProperty("otherPlaceholder");
  expect(CursorPromptSchema.parse(interaction.prompt)).toMatchObject({
    type: "ask_question",
    questions: [
      {
        id: "q-0",
        prompt: "Theme?",
        allowOther: true,
        optional: false,
        options: [
          { id: "opt-0", label: "Indigo", recommended: true },
          { id: "opt-1", label: "Amber" },
        ],
      },
      {
        id: "q-1",
        prompt: "Features?",
        allowMultiple: true,
        optional: false,
        otherPlaceholder: "Anything else?",
      },
      { id: "q-2", prompt: "Note", allowOther: true, options: [], optional: true },
    ],
  });
  expect(
    interaction.result({
      answer: {
        type: "ask_question",
        outcome: "answered",
        answers: [
          { questionId: "q-0", selectedOptionIds: ["opt-0"] },
          { questionId: "q-1", selectedOptionIds: ["opt-1", "opt-0"], freeText: " other " },
          { questionId: "q-2", selectedOptionIds: [], freeText: " note " },
        ],
      },
    }),
  ).toEqual({
    action: "accept",
    content: { q1: long, q2: ["2", "1"], q2_other: "other", [long]: "note" },
  });
  expect(
    interaction.result({
      answer: {
        type: "ask_question",
        outcome: "answered",
        answers: [{ questionId: "q-0", selectedOptionIds: [], freeText: "violet" }],
      },
    }),
  ).toEqual({ action: "decline" });
  expect(interaction.result({ answer: { type: "ask_question", outcome: "skipped" } })).toEqual({
    action: "decline",
  });
  expect(interaction.result({ cancelled: true })).toEqual({ action: "cancel" });
});

it.each([
  [" The agent has a question. ", " OtHeR "],
  ["the AGENT has questions.", "Optional free-form answer to: Which project?"],
  ["The agent has a question.", "  OPTIONAL FREE-FORM ANSWER  "],
])(
  "omits the generic title %s and requires a choice or a written answer for a paired field",
  (message, description) => {
    const interaction = parseElicitation({
      message,
      requestedSchema: {
        type: "object",
        properties: {
          q0: properties.q1,
          q0_other: { type: "string", title: "Other", description },
        },
      },
    })!;
    if (interaction.prompt.type !== "ask_question") throw new Error("Expected question form");
    expect(interaction.prompt).not.toHaveProperty("title");
    expect(interaction.prompt.questions[0]).not.toHaveProperty("otherPlaceholder");
    expect(interaction.prompt.questions[0]).toMatchObject({ optional: false, allowOther: true });
    const submit = (freeText: string, selectedOptionIds: string[] = []) =>
      interaction.result({
        answer: {
          type: "ask_question",
          outcome: "answered",
          answers: [{ questionId: "q-0", selectedOptionIds, freeText }],
        },
      });
    expect(submit("  ")).toEqual({ action: "decline" });
    expect(submit(" violet ")).toEqual({ action: "accept", content: { q0_other: "violet" } });
    expect(submit("", ["opt-1"])).toEqual({ action: "accept", content: { q0: "2" } });
  },
);

it("keeps meaningful titles, other prompts and independent optional fields", () => {
  const result = parseElicitation({
    message: "Which project should we use?",
    requestedSchema: {
      type: "object",
      properties: {
        q0: properties.q1,
        q0_other: { type: "string", title: "Other", description: "项目名称" },
        notes: { type: "string", title: "备注" },
      },
    },
  });
  expect(result?.prompt).toMatchObject({
    title: "Which project should we use?",
    questions: [
      { optional: false, otherPlaceholder: "项目名称" },
      { prompt: "备注", optional: true },
    ],
  });
});

it("rejects URL forms and partially supported schemas before asking any questions", () => {
  expect(parseElicitation({ ...form, mode: "url" })).toBeNull();
  for (const extra of [
    { type: "object" },
    { type: "array", items: {} },
    { type: "string", anyOf: [] },
    { type: "number" },
  ]) {
    expect(
      parseElicitation({
        requestedSchema: { type: "object", properties: { ...properties, bad: extra } },
      }),
    ).toBeNull();
  }
});
