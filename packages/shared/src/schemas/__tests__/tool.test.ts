import { describe, it, expect } from "vitest";
import {
  ApprovalOptionSchema,
  CursorPromptSchema,
  CursorAnswerSchema,
  ToolUseRequestPayloadSchema,
  ToolApprovePayloadSchema,
  ToolDenyPayloadSchema,
  ToolResultPayloadSchema,
  validToolCallId,
} from "../tool.js";

describe("interactive questions", () => {
  it("keeps legacy prompts and preserves optional form fields and answers", () => {
    const legacy = { id: "q1", prompt: "Continue?", options: [{ id: "yes", label: "Yes" }] };
    const rich = {
      ...legacy,
      id: "q2",
      header: "Theme",
      options: [{ id: "opt-0", label: "Indigo", description: "Dark", recommended: true }],
      allowOther: true,
      otherPlaceholder: "Other theme",
      allowMultiple: true,
      optional: true,
      secret: false,
    };
    const prompt = {
      type: "ask_question",
      questions: [legacy, rich, { id: "q3", prompt: "Value", secret: true, options: [] }],
    };
    expect(CursorPromptSchema.parse(prompt)).toEqual(prompt);
    const answer = {
      type: "ask_question",
      outcome: "answered",
      answers: [
        { questionId: "q1", selectedOptionIds: ["yes"] },
        { questionId: "q2", selectedOptionIds: ["opt-0"], freeText: "custom" },
        { questionId: "q3", selectedOptionIds: [], freeText: "free" },
      ],
    };
    expect(CursorAnswerSchema.parse(answer)).toEqual(answer);
  });
});

describe("ApprovalOptionSchema", () => {
  it("parses each provider approval option kind", () => {
    for (const kind of ["allow_once", "allow_always", "reject_once", "reject_always"] as const) {
      expect(ApprovalOptionSchema.parse({ optionId: `option-${kind}`, name: kind, kind })).toEqual({
        optionId: `option-${kind}`,
        name: kind,
        kind,
      });
    }
  });

  it("rejects unknown option kinds", () => {
    expect(() =>
      ApprovalOptionSchema.parse({ optionId: "option-1", name: "Maybe", kind: "maybe" }),
    ).toThrow();
  });
});

describe("ToolUseRequestPayloadSchema", () => {
  it("preserves provider-defined approval options", () => {
    expect(
      ToolUseRequestPayloadSchema.parse({
        toolName: "AskUserQuestion",
        toolId: "tool-1",
        parameters: { question: "Continue?" },
        options: [
          { optionId: "yes", name: "Continue once", kind: "allow_once" },
          { optionId: "no", name: "Stop", kind: "reject_once" },
        ],
      }),
    ).toMatchObject({
      options: [
        { optionId: "yes", name: "Continue once", kind: "allow_once" },
        { optionId: "no", name: "Stop", kind: "reject_once" },
      ],
    });
  });

  it("strips nested approval descriptions but preserves arbitrary tool parameters", () => {
    const parameters = { path: "README.md", options: { includeMetadata: true } };
    const option = { optionId: "yes", name: "Continue once", kind: "allow_once" };
    expect(
      ToolUseRequestPayloadSchema.parse({
        toolName: "Read",
        toolId: "tool-1",
        parameters,
        displayHint: "Read a file",
        options: [{ ...option, icon: "file" }],
      }),
    ).toEqual({ toolName: "Read", toolId: "tool-1", parameters, options: [option] });
  });

  it("rejects missing toolName", () => {
    expect(() =>
      ToolUseRequestPayloadSchema.parse({
        toolId: "tool-1",
        parameters: {},
      }),
    ).toThrow();
  });

  it("rejects missing toolId", () => {
    expect(() =>
      ToolUseRequestPayloadSchema.parse({
        toolName: "read_file",
        parameters: {},
      }),
    ).toThrow();
  });

  it("rejects missing parameters", () => {
    expect(() =>
      ToolUseRequestPayloadSchema.parse({
        toolName: "read_file",
        toolId: "tool-1",
      }),
    ).toThrow();
  });
});

describe("ToolApprovePayloadSchema", () => {
  it("preserves an exact provider option id", () => {
    expect(
      ToolApprovePayloadSchema.parse({
        toolId: "tool-1",
        optionId: "allow-session",
        whitelistTool: true,
      }),
    ).toEqual({ toolId: "tool-1", optionId: "allow-session", whitelistTool: true });
  });

  it("rejects missing toolId", () => {
    expect(() => ToolApprovePayloadSchema.parse({})).toThrow();
  });

  it("preserves Cursor question answers", () => {
    expect(
      ToolApprovePayloadSchema.parse({
        toolId: "q-1",
        cursorAnswer: {
          type: "ask_question",
          outcome: "answered",
          answers: [{ questionId: "q1", selectedOptionIds: ["agent"] }],
        },
      }),
    ).toMatchObject({
      cursorAnswer: {
        type: "ask_question",
        outcome: "answered",
      },
    });
  });
});

describe("ToolDenyPayloadSchema", () => {
  it("preserves an exact provider option id", () => {
    expect(ToolDenyPayloadSchema.parse({ toolId: "tool-1", optionId: "reject-once" })).toEqual({
      toolId: "tool-1",
      optionId: "reject-once",
    });
  });

  it("rejects missing toolId", () => {
    expect(() => ToolDenyPayloadSchema.parse({ reason: "no" })).toThrow();
  });
});

describe("ToolResultPayloadSchema", () => {
  it("rejects missing isError", () => {
    expect(() =>
      ToolResultPayloadSchema.parse({
        toolId: "tool-1",
        result: "ok",
      }),
    ).toThrow();
  });
});

it("keeps a valid provider call id separate from the approval request and never truncates", () => {
  const request = { toolId: "request", toolCallId: "call", toolName: "Bash", parameters: {} };
  expect(ToolUseRequestPayloadSchema.parse(request)).toEqual(request);
  for (const invalid of [null, 42, "", "x".repeat(257)])
    expect(validToolCallId(invalid)).toBeUndefined();
  expect(validToolCallId("x".repeat(256))).toHaveLength(256);
  expect(
    ToolResultPayloadSchema.parse({ toolId: "call", result: "", isError: true, denied: true })
      .denied,
  ).toBe(true);
});
