import { redactToolText as redact } from "./tool-output.js";

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function compact(value: string, max = 140): string {
  const text = value.replace(/\s+/gu, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function firstLocationPath(locations: unknown): string {
  if (!Array.isArray(locations)) return "";
  for (const item of locations) {
    if (typeof item === "string" && item.trim()) return item.trim();
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const candidate = asString(record.path) || asString(record.uri) || asString(record.file);
      if (candidate.trim()) return candidate.trim();
    }
  }
  return "";
}

function filePath(input: Record<string, unknown>): string {
  return (
    asString(input.file_path) ||
    asString(input.path) ||
    asString(input.Path) ||
    asString(input.TargetFile) ||
    asString(input.DirectoryPath) ||
    asString(input.notebook_path) ||
    firstLocationPath(input.locations)
  );
}

function commandText(input: Record<string, unknown>): string {
  return asString(input.command) || asString(input.CommandLine) || asString(input.toolSummary);
}

export function isQuestionToolName(name: unknown): boolean {
  return (
    typeof name === "string" &&
    /^(?:run\s+)?(?:ask_question|AskQuestion|AskUserQuestion|request_user_input|requestUserInput)$/iu.test(
      name.trim(),
    )
  );
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// A tool notification may arrive before the structured prompt. Keep only the
// display fields, never defaults, answers or other raw tool parameters.
export function getToolQuestions(toolName: string, input: Record<string, unknown>) {
  const known = isQuestionToolName(toolName) || isQuestionToolName(input.title);
  if (!known && !Array.isArray(input.questions)) return;
  const items = Array.isArray(input.questions) ? input.questions : [input];
  const questions = items.flatMap((item) => {
    const q = record(item);
    const prompt = (
      asString(item) ||
      asString(q.question) ||
      asString(q.prompt) ||
      asString(q.text)
    ).trim();
    if (!prompt) return [];
    const options = Array.isArray(q.options)
      ? q.options.flatMap((choice) => {
          const option = record(choice);
          const label = (
            asString(choice) ||
            asString(option.label) ||
            asString(option.text)
          ).trim();
          return label ? [{ label, description: asString(option.description).trim() }] : [];
        })
      : [];
    return [{ prompt, header: asString(q.header).trim(), options }];
  });
  return known || questions.length ? questions : undefined;
}

export function summarizeQuestions(questions: readonly { prompt: string }[]): string {
  const first = redact(questions[0]?.prompt ?? "")
    .split(/[\r\n]+/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
  const title = first ? `提问：${first}` : "提问";
  const count = questions.length > 1 ? `（共 ${questions.length} 题）` : "";
  return title + count;
}

type ToolKind = "command" | "read" | "edit" | "search" | "web" | "question" | "tool";

function action(kind: ToolKind, verb: string, target = "") {
  return { kind, verb, target, text: target ? `${verb}：${target}` : verb };
}

export function describeToolActivity(toolName: string, input: Record<string, unknown>) {
  const questions = getToolQuestions(toolName, input);
  if (questions) {
    const text = summarizeQuestions(questions);
    return { ...action("question", "提问"), text };
  }

  const path = redact(filePath(input));
  const title = asString(input.title);
  const command = commandText(input);
  switch (toolName) {
    case "Bash":
    case "run_command":
    case "execute":
    case "exec_command":
    case "shell_command":
      return action("command", "运行命令", compact(redact(command || title)));
    case "BashBatch": {
      const count = Array.isArray(input.commands)
        ? input.commands.filter((item) => typeof item === "string").length
        : 0;
      return action("command", "批量运行命令", count ? `${count} 条` : "");
    }
    case "ProcessWait":
    case "manage_task":
      return action("command", "等待命令完成");
    case "ProcessInput":
      return action(
        "command",
        "发送终端输入",
        compact(redact(asString(input.input) || asString(input.Input)), 80),
      );
    case "Read":
    case "NotebookRead":
    case "read_file":
      return action("read", "读取文件", path);
    case "Write":
    case "write_file":
      return action("edit", "写入文件", path);
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return action("edit", "编辑文件", path);
    case "Delete":
      return action("edit", "删除文件", path);
    case "Move":
      return action("edit", "移动文件", path);
    case "LS":
    case "list_dir":
      return action("read", "列出目录", path);
    case "Grep":
    case "Search":
    case "grep_search": {
      const pattern = compact(
        redact(asString(input.pattern) || asString(input.query) || asString(input.Query) || title),
        80,
      );
      return action(
        "search",
        pattern ? "搜索" : "搜索文本",
        pattern && path ? `${pattern} in ${path}` : pattern,
      );
    }
    case "Glob":
    case "find_by_name":
      return action(
        "search",
        "查找文件",
        compact(redact(asString(input.pattern) || asString(input.Pattern) || title), 80),
      );
    case "WebFetch":
    case "Fetch":
    case "read_url_content":
      return action(
        "web",
        "读取网页",
        compact(redact(asString(input.url) || asString(input.Url) || title), 100),
      );
    case "WebSearch":
    case "search_web":
      return action("web", "网页搜索", compact(redact(asString(input.query) || title), 100));
    case "ViewImage":
      return action("read", "查看图片", path);
    case "ViewImageBatch": {
      const count = Array.isArray(input.paths)
        ? input.paths.filter((item) => typeof item === "string").length
        : 0;
      return action("read", "批量查看图片", count ? `${count} 张` : "");
    }
    case "Web":
      return action("web", "访问网页");
    case "Think":
      return action("tool", "深度思考");
    case "ToolScript":
      return action("tool", "执行工具编排", compact(redact(asString(input.summary) || title), 96));
    case "TodoWrite":
      return action("tool", "更新任务列表");
    case "update_steps":
      return action("tool", "更新执行步骤");
    case "invoke_subagent":
      return action(
        "tool",
        "调用子代理",
        compact(redact(asString(input.Role) || asString(input.TypeName)), 60),
      );
    case "Patch":
    case "apply_patch": {
      const paths = Array.isArray(input.paths)
        ? input.paths.filter((item) => typeof item === "string")
        : [];
      const target =
        path ||
        (paths.length > 1
          ? `${redact(paths[0])} 等 ${paths.length} 个文件`
          : redact(paths[0] ?? ""));
      return action("edit", "应用补丁", target);
    }
    case "Permissions":
      return action("tool", "权限请求");
    default: {
      // Some ACP permission requests use the full command as the tool title.
      if (
        input.kind === "execute" ||
        command ||
        (!input.kind &&
          /(?:\n|&&|\|\||<<|^(?:git|python\d*|pnpm|npm|node|bash|sh|curl|rg|ls|cat|echo)\s)/u.test(
            title || toolName,
          ))
      ) {
        return action("command", "运行命令", compact(redact(command || title || toolName)));
      }
      if (input.kind === "read") return action("read", "读取文件", path);
      if (input.kind === "edit") return action("edit", "编辑文件", path);
      return action("tool", "使用工具", compact(redact(title || toolName), 80));
    }
  }
}

export function summarizeToolActivity(toolName: string, input: Record<string, unknown>): string {
  return describeToolActivity(toolName, input).text;
}
