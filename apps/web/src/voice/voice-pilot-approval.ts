import type { RelayControlMessage, VoiceCopilotAction } from "@dev-anywhere/shared";
import type { IndexedQuestionApproval } from "@/services/relay-client";
import type { ToolApprovalRequest } from "@/stores/chat-store";
import { summarizeToolActivity } from "@dev-anywhere/shared";

export function summarizeAgentResult(text: string) {
  return text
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
}

function summarizeCodeFenceBody(code: string) {
  const trimmed = code.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 48 && !trimmed.includes("\n") && !/[{};]/.test(trimmed)) return trimmed;
  return "（代码段已略过）";
}

function isInsideCodeFence(prefix: string) {
  const matches = prefix.match(/^[ \t]*```/gm);
  return Boolean(matches && matches.length % 2 === 1);
}

function hasUnclosedInlineSyntax(slice: string) {
  const backticks = slice.match(/`/g)?.length ?? 0;
  if (backticks % 2 === 1) return true;
  const openBracket = slice.lastIndexOf("[");
  if (openBracket !== -1) {
    const closeBracket = slice.lastIndexOf("]");
    if (closeBracket < openBracket) return true;
    if (slice.slice(closeBracket + 1, closeBracket + 2) === "(") {
      if (slice.indexOf(")", closeBracket + 2) === -1) return true;
    }
  }
  return false;
}

export function extractSpeakableSegment(
  rawText: string,
  cursor: number,
  isFinal: boolean,
): { nextCursor: number; spoken: string } {
  let pos = Math.max(0, Math.min(cursor, rawText.length));
  const out: string[] = [];

  while (pos < rawText.length) {
    const tail = rawText.slice(pos);
    if (isInsideCodeFence(rawText.slice(0, pos))) {
      const closeMatch = /(?:^|\n)[ \t]*```[ \t]*(?=\n|$)/.exec(tail);
      if (!closeMatch) {
        if (!isFinal) break;
        const body = rawText.slice(pos);
        const replacement = summarizeCodeFenceBody(body);
        if (replacement) out.push(replacement);
        pos = rawText.length;
        break;
      }
      const codeBody = tail.slice(0, closeMatch.index);
      const replacement = summarizeCodeFenceBody(codeBody);
      if (replacement) out.push(replacement);
      pos += closeMatch.index + closeMatch[0].length;
      if (rawText[pos] === "\n") pos++;
      continue;
    }

    const fenceMatch = /(?:^|\n)[ \t]*```[^\n]*(\n|$)/.exec(tail);
    let segment = tail;
    let segmentFinal = isFinal;
    let advancePastFence = false;
    if (fenceMatch) {
      const fenceStart = fenceMatch.index + (fenceMatch[0].startsWith("\n") ? 1 : 0);
      if (fenceStart === 0) {
        if (!fenceMatch[1] && !isFinal) break;
        pos += fenceMatch[0].length;
        continue;
      }
      segment = tail.slice(0, fenceStart);
      segmentFinal = true;
      advancePastFence = true;
    }

    let cut = segment.length;
    if (!segmentFinal) {
      cut = 0;
      const boundary = /[。！？；]|\n\n|[!?;](?=\s|$|\n)/g;
      for (const match of segment.matchAll(boundary)) {
        const end = match.index + match[0].length;
        const candidate = segment.slice(0, end);
        if (!hasUnclosedInlineSyntax(candidate)) cut = end;
      }
      if (cut === 0) break;
    }

    const cleaned = summarizeAgentResult(segment.slice(0, cut));
    if (cleaned) out.push(cleaned);
    pos += cut;
    if (!segmentFinal && !advancePastFence) break;
  }

  return { nextCursor: pos, spoken: out.join("\n").trim() };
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
      : summarizeToolActivity(approval.toolName, approval.input);
  if (approval.options?.length)
    return subject + "。" + numbered(approval.options.map((option) => option.name));
  return "是否允许" + subject + "？可以说允许或拒绝。";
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
    if (optionIndex === undefined) return { error: "请说明要选第几项。" };
    const option = question?.options[optionIndex - 1];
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
  if (decision === "approve_always") return { error: "永久授权请在屏幕上确认。" };
  let optionId: string | undefined;
  if (approval.options?.length) {
    const option =
      optionIndex !== undefined
        ? approval.options[optionIndex - 1]
        : approval.options.find((item) => item.kind === (deny ? "reject_once" : "allow_once"));
    if (!option) return outOfRange;
    // A numbered choice arrives as "approve" even when the selected card action rejects.
    // An explicit denial can never grant permission, and permanent grants require screen tap.
    if (deny && option.kind.startsWith("allow")) return outOfRange;
    if (option.kind === "allow_always") return { error: "永久授权请在屏幕上确认。" };
    deny = option.kind.startsWith("reject");
    optionId = option.optionId;
  } else if (optionIndex !== undefined) {
    return outOfRange;
  }
  const payload = { toolId, ...(optionId ? { optionId } : {}) };
  return {
    control: deny
      ? { type: "tool_deny", sessionId, payload }
      : { type: "tool_approve", sessionId, payload: { ...payload, whitelistTool: false } },
  };
}
