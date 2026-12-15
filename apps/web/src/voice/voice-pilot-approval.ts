import type { RelayControlMessage, VoiceCopilotAction } from "@dev-anywhere/shared";
import type { IndexedQuestionApproval } from "@/services/relay-client";
import type { ToolApprovalRequest } from "@/stores/chat-store";
import { summarizeToolInput } from "@/utils/summarize-tool-input";

const MAX_SPOKEN_RESULT_CHARS = 3600;

export function summarizeAgentResult(text: string) {
  const summary = text
    .replace(/\r\n?/g, "\n")
    .replace(/```[^\n]*\n([\s\S]*?)(?:```|$)/g, (_, code: string) => {
      const trimmed = code.trim();
      if (!trimmed) return "";
      if (trimmed.length <= 48 && !trimmed.includes("\n") && !/[{};]/.test(trimmed)) {
        return ` ${trimmed} `;
      }
      return "\n（代码段已略过）\n";
    })
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, "")
    .replace(/^#{1,6}\s+(.+)$/gm, "\n$1\n")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .replace(/[|*`]+/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return summary.length <= MAX_SPOKEN_RESULT_CHARS
    ? summary
    : summary.slice(0, 2700) + "\n…\n" + summary.slice(-895);
}

const SCREEN_ANSWER = "请在屏幕上直接输入回答，或说跳过。";

function numbered(labels: string[]) {
  return labels.map((label, index) => `第${index + 1}项：${label}`).join("；");
}

export function approvalDescription(approval: ToolApprovalRequest, questionIndex = 0): string {
  const prompt = approval.cursorPrompt;
  if (prompt?.type === "ask_question") {
    const question = prompt.questions[questionIndex];
    if (!question) return "请确认是否跳过这道题。";
    if (question.secret || !question.options.length) return SCREEN_ANSWER;
    return [prompt.title, question.prompt, numbered(question.options.map((option) => option.label))]
      .filter(Boolean)
      .join("。");
  }
  const subject =
    prompt?.type === "create_plan"
      ? "执行计划「" +
        (prompt.name || "开发计划") +
        "」" +
        summarizeAgentResult(prompt.overview || prompt.plan).slice(0, 300)
      : [approval.toolName, summarizeToolInput(approval.toolName, approval.input).summary]
          .filter((value) => value && value !== "{}")
          .join(" ");
  if (approval.options?.length)
    return subject + "。" + numbered(approval.options.map((option) => option.name));
  return "是否允许" + subject + "？可以说允许、始终允许或拒绝。";
}

type Decision = Extract<VoiceCopilotAction, { kind: "resolve_approval" }>;
type ApprovalControl =
  | Extract<RelayControlMessage, { type: "tool_approve" | "tool_deny" }>
  | IndexedQuestionApproval;
type Choice = { selectedOptionIds: string[] };
export type Answers = Record<string, Choice>;
type Resolution = { control: ApprovalControl } | { answers: Answers } | { error: string };

export function resolveSpokenApproval(
  sessionId: string,
  approval: ToolApprovalRequest,
  { decision, optionIndex }: Decision,
  answers: Answers,
): Resolution {
  const toolId = approval.requestId;
  const prompt = approval.cursorPrompt;
  const outOfRange = { error: "没有这一项，请重新选择。" };
  if (prompt?.type === "ask_question") {
    if (decision === "deny")
      return {
        control: {
          type: "tool_deny",
          sessionId,
          payload: { toolId, cursorAnswer: { type: "ask_question", outcome: "skipped" } },
        },
      };
    const question = prompt.questions[Object.keys(answers).length];
    if (question && (question.secret || !question.options.length)) return { error: SCREEN_ANSWER };
    const option = question?.options[(optionIndex ?? 1) - 1];
    if (!question || !option) return outOfRange;
    const next = { ...answers, [question.id]: { selectedOptionIds: [option.id] } };
    if (Object.keys(next).length < prompt.questions.length) return { answers: next };
    return {
      control: {
        type: "tool_approve",
        sessionId,
        payload: {
          toolId,
          cursorAnswer: { type: "ask_question", outcome: "answered", answers: next },
        },
      },
    };
  }

  let deny = decision === "deny";
  let whitelistTool = decision === "approve_always";
  let optionId: string | undefined;
  if (approval.options?.length) {
    const option =
      optionIndex !== undefined
        ? approval.options[optionIndex - 1]
        : approval.options.find(
            (option) =>
              option.kind ===
              (deny ? "reject_once" : whitelistTool ? "allow_always" : "allow_once"),
          );
    if (!option) return outOfRange;
    // A numbered choice arrives as "approve" even when the selected card action rejects.
    // An explicit denial can never grant permission.
    if (deny && option.kind.startsWith("allow")) return outOfRange;
    deny = option.kind.startsWith("reject");
    whitelistTool = option.kind === "allow_always";
    optionId = option.optionId;
  } else if (optionIndex !== undefined) {
    return outOfRange;
  }
  const payload = { toolId, ...(optionId ? { optionId } : {}) };
  return {
    control: deny
      ? { type: "tool_deny", sessionId, payload }
      : { type: "tool_approve", sessionId, payload: { ...payload, whitelistTool } },
  };
}
