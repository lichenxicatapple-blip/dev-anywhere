import {
  getToolQuestions,
  summarizeQuestions,
  type CursorAnswer,
  type CursorPrompt,
} from "@dev-anywhere/shared";
import type { ChatActivityDetail } from "./chat-activity-detail";
export { summarizeToolActivity as summarizeClaudeToolActivity } from "@dev-anywhere/shared";

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asOriginalText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

type ClaudeToolActivityDetail = ChatActivityDetail;

function patchKindLabel(kind: unknown): string {
  switch (kind) {
    case "add":
      return "新增";
    case "delete":
      return "删除";
    case "update":
      return "更新";
    default:
      return "变更";
  }
}

function detail(title: string, value: unknown): ClaudeToolActivityDetail | null {
  const content = asOriginalText(value);
  return content ? { title, content } : null;
}

function detailContent(oldContent: string, newContent: string): string {
  if (!oldContent) return newContent;
  if (!newContent) return oldContent;
  return `${oldContent}\n${newContent}`;
}

function replacementDetail(
  title: string,
  oldValue: unknown,
  newValue: unknown,
): ClaudeToolActivityDetail | null {
  const oldContent = asOriginalText(oldValue);
  const newContent = asOriginalText(newValue);
  if (!oldContent && !newContent) return null;
  return {
    kind: "diff",
    title,
    content: detailContent(oldContent, newContent),
    oldContent,
    newContent,
  };
}

function parseUnifiedDiffContent(diff: string): { oldContent: string; newContent: string } | null {
  const lines = diff.replace(/\r\n?/gu, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();

  const oldLines: string[] = [];
  const newLines: string[] = [];
  let inHunk = false;
  let sawContent = false;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\ No newline")) continue;

    const marker = line[0];
    const text = line.slice(1);
    if (marker === " ") {
      oldLines.push(text);
      newLines.push(text);
      sawContent = true;
    } else if (marker === "-") {
      oldLines.push(text);
      sawContent = true;
    } else if (marker === "+") {
      newLines.push(text);
      sawContent = true;
    }
  }

  if (!sawContent) return null;
  return { oldContent: oldLines.join("\n"), newContent: newLines.join("\n") };
}

function patchDiffDetail(title: string, diff: string, kind: unknown): ClaudeToolActivityDetail {
  const parsed = parseUnifiedDiffContent(diff);
  if (!parsed) {
    if (kind === "add") {
      return {
        kind: "diff",
        title,
        content: diff,
        oldContent: "",
        newContent: diff,
      };
    }
    if (kind === "delete") {
      return {
        kind: "diff",
        title,
        content: diff,
        oldContent: diff,
        newContent: "",
      };
    }
    return { title, content: diff };
  }
  return {
    kind: "diff",
    title,
    content: diff,
    oldContent: parsed.oldContent,
    newContent: parsed.newContent,
  };
}

function applyPatchDetails(content: string): ClaudeToolActivityDetail[] {
  const lines = content.replace(/\r\n?/gu, "\n").split("\n");
  const details: ClaudeToolActivityDetail[] = [];
  let current: { kind: "add" | "delete" | "update"; path: string; lines: string[] } | null = null;

  const flush = (): void => {
    if (!current) return;
    const body = current.lines.join("\n").replace(/\n+$/u, "");
    if (body) {
      const parseableDiff = current.lines.some((line) => line.startsWith("@@"))
        ? body
        : `@@\n${body}`;
      const detail = patchDiffDetail(
        `${patchKindLabel(current.kind)}：${current.path}`,
        parseableDiff,
        current.kind,
      );
      details.push(detail.kind === "diff" ? { ...detail, content: body } : detail);
    }
    current = null;
  };

  for (const line of lines) {
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/u.exec(line);
    if (header) {
      flush();
      current = {
        kind: header[1] === "Add" ? "add" : header[1] === "Delete" ? "delete" : "update",
        path: header[2],
        lines: [],
      };
      continue;
    }
    if (line === "*** End Patch") {
      flush();
      continue;
    }
    if (current && !line.startsWith("*** Move to:")) current.lines.push(line);
  }
  flush();
  return details;
}

function compactDetails(
  details: Array<ClaudeToolActivityDetail | null>,
): ClaudeToolActivityDetail[] {
  return details.filter((item): item is ClaudeToolActivityDetail => item !== null);
}

type QuestionPrompt = Extract<CursorPrompt, { type: "ask_question" }>;
type QuestionAnswer = Extract<CursorAnswer, { type: "ask_question" }>;

function questionDetails(
  questions: readonly {
    prompt: string;
    header?: string;
    options: readonly { label: string; description?: string }[];
  }[],
  answers?: string[],
): ChatActivityDetail[] {
  return questions.flatMap(({ prompt, header, options }, index) => {
    const details: ChatActivityDetail[] = [];
    if (questions.length > 1) {
      const title = `问题 ${index + 1}${header ? `（${header}）` : ""}`;
      details.push({ title, content: prompt });
    }
    if (answers) {
      details.push({ title: "你的回答", content: answers[index] });
    } else if (options.length) {
      const content = options
        .map(
          ({ label, description }, i) =>
            `${i + 1}. ${label}${description ? `  ${description}` : ""}`,
        )
        .join("\n");
      details.push({ title: "选项", content });
    }
    return details;
  });
}

export function getQuestionActivity(prompt: QuestionPrompt, answer?: QuestionAnswer) {
  const answers =
    answer &&
    prompt.questions.map((question) => {
      if (answer.outcome !== "answered") return "已跳过";
      const entry = answer.answers?.find((item) => item.questionId === question.id);
      if (!entry || (!entry.selectedOptionIds.length && !entry.freeText?.trim())) return "已跳过";
      if (question.secret) return "••••••";
      const labels = entry.selectedOptionIds.flatMap(
        (id) => question.options.find((option) => option.id === id)?.label ?? [],
      );
      if (entry.freeText?.trim()) labels.push(entry.freeText.trim());
      return labels.join("、") || "已跳过";
    });
  return {
    text: summarizeQuestions(prompt.questions),
    details: questionDetails(prompt.questions, answers),
  };
}

export function getClaudeToolActivityDetails(
  toolName: string,
  input: Record<string, unknown>,
): ClaudeToolActivityDetail[] {
  const questions = getToolQuestions(toolName, input);
  if (questions) return questionDetails(questions);
  switch (toolName) {
    case "Write":
      return compactDetails([replacementDetail("新增内容", "", input.content)]);
    case "Edit":
      return compactDetails([replacementDetail("变更预览", input.old_string, input.new_string)]);
    case "MultiEdit": {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      return edits.flatMap((editInput, index) => {
        const edit = editInput && typeof editInput === "object" ? editInput : {};
        const record = edit as Record<string, unknown>;
        return compactDetails([
          replacementDetail(`第 ${index + 1} 处变更`, record.old_string, record.new_string),
        ]);
      });
    }
    case "NotebookEdit":
      return compactDetails([detail("新的单元格内容", input.new_source)]);
    case "Patch": {
      const changes = Array.isArray(input.changes) ? input.changes : [];
      const changeDetails = changes.flatMap((changeInput) => {
        const change = changeInput && typeof changeInput === "object" ? changeInput : {};
        const record = change as Record<string, unknown>;
        const diff = asOriginalText(record.diff);
        if (!diff) return [];
        const path = asString(record.path);
        const title = path
          ? `${patchKindLabel(record.kind)}：${path}`
          : patchKindLabel(record.kind);
        return [patchDiffDetail(title, diff, record.kind)];
      });
      if (changeDetails.length > 0) return changeDetails;
      const content = asString(input.content);
      const historicalDetails = content ? applyPatchDetails(content) : [];
      if (historicalDetails.length > 0) return historicalDetails;
      return compactDetails([detail("补丁内容", content)]);
    }
    case "ToolScript":
      return compactDetails([detail("执行脚本", input.script)]);
    case "Bash":
    case "exec_command":
    case "run_command":
    case "shell_command": {
      const command = asString(input.command) || asString(input.CommandLine);
      if (!command) {
        const entries = Object.entries(input);
        return entries.length === 0 ? [] : compactDetails([detail("工具参数", input)]);
      }
      const cwd = asString(input.cwd) || asString(input.workdir);
      return compactDetails([detail("命令", command), cwd ? detail("工作目录", cwd) : null]);
    }
    case "BashBatch": {
      const commands = Array.isArray(input.commands)
        ? input.commands.filter((item): item is string => typeof item === "string")
        : [];
      if (commands.length > 0) return compactDetails([detail("命令列表", commands.join("\n"))]);
      return compactDetails([detail("工具参数", input)]);
    }
    default: {
      const entries = Object.entries(input);
      if (entries.length === 0) return [];
      return compactDetails([detail("工具参数", input)]);
    }
  }
}
