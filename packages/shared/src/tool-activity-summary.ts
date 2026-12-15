const SECRET_VALUE_PATTERN =
  /((?:authorization|api[_-]?key|token|password|secret)\s*[:=]\s*)(?:bearer\s+)?[^\s'"]+/giu;
const SECRET_FLAG_PATTERN = /(--(?:api-key|token|password|secret)(?:=|\s+))[^\s'"]+/giu;

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function compact(value: string, max = 140): string {
  const text = value.replace(/\s+/gu, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function redact(value: string): string {
  return value
    .replace(SECRET_VALUE_PATTERN, "$1[redacted]")
    .replace(SECRET_FLAG_PATTERN, "$1[redacted]");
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

export function summarizeToolActivity(toolName: string, input: Record<string, unknown>): string {
  const questions = getToolQuestions(toolName, input);
  if (questions) return summarizeQuestions(questions);
  switch (toolName) {
    case "Bash":
    case "run_command": {
      const command = compact(redact(commandText(input)));
      return command ? `运行命令：${command}` : "运行命令";
    }
    case "BashBatch": {
      const commands = Array.isArray(input.commands)
        ? input.commands.filter((item) => typeof item === "string")
        : [];
      return commands.length > 0 ? `批量运行命令：${commands.length} 条` : "批量运行命令";
    }
    case "ProcessWait":
    case "manage_task":
      return "等待命令完成";
    case "ProcessInput": {
      const value = compact(redact(asString(input.input) || asString(input.Input)), 80);
      return value ? `发送终端输入：${value}` : "发送终端输入";
    }
    case "Read":
    case "read_file": {
      const path = filePath(input);
      return path ? `读取文件：${path}` : "读取文件";
    }
    case "Write":
    case "write_file": {
      const path = filePath(input);
      return path ? `写入文件：${path}` : "写入文件";
    }
    case "Edit":
    case "MultiEdit":
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content": {
      const path = filePath(input);
      return path ? `编辑文件：${path}` : "编辑文件";
    }
    case "Delete": {
      const path = filePath(input);
      return path ? `删除文件：${path}` : "删除文件";
    }
    case "Move": {
      const path = filePath(input);
      return path ? `移动文件：${path}` : "移动文件";
    }
    case "LS":
    case "list_dir": {
      const path = filePath(input);
      return path ? `列出目录：${path}` : "列出目录";
    }
    case "Grep":
    case "Search":
    case "grep_search": {
      const pattern = compact(
        redact(
          asString(input.pattern) ||
            asString(input.query) ||
            asString(input.Query) ||
            asString(input.title),
        ),
        80,
      );
      const path = filePath(input);
      if (pattern && path) return `搜索：${pattern} in ${path}`;
      return pattern ? `搜索：${pattern}` : "搜索文本";
    }
    case "Glob":
    case "find_by_name": {
      const pattern = compact(
        redact(asString(input.pattern) || asString(input.Pattern) || asString(input.title)),
        80,
      );
      return pattern ? `查找文件：${pattern}` : "查找文件";
    }
    case "WebFetch":
    case "Fetch":
    case "read_url_content": {
      const url = compact(
        redact(asString(input.url) || asString(input.Url) || asString(input.title)),
        100,
      );
      return url ? `读取网页：${url}` : "读取网页";
    }
    case "WebSearch":
    case "search_web": {
      const query = compact(redact(asString(input.query) || asString(input.title)), 100);
      return query ? `网页搜索：${query}` : "网页搜索";
    }
    case "ViewImage": {
      const path = filePath(input);
      return path ? `查看图片：${path}` : "查看图片";
    }
    case "ViewImageBatch": {
      const paths = Array.isArray(input.paths)
        ? input.paths.filter((item) => typeof item === "string")
        : [];
      return paths.length > 0 ? `批量查看图片：${paths.length} 张` : "批量查看图片";
    }
    case "Web":
      return "访问网页";
    case "Think":
      return "深度思考";
    case "ToolScript":
      return "执行工具编排";
    case "TodoWrite":
      return "更新任务列表";
    case "update_steps":
      return "更新执行步骤";
    case "invoke_subagent": {
      const role = compact(redact(asString(input.Role) || asString(input.TypeName)), 60);
      return role ? `调用子代理：${role}` : "调用子代理";
    }
    case "Patch": {
      const path = filePath(input);
      if (path) return `应用补丁：${path}`;
      const paths = Array.isArray(input.paths)
        ? input.paths.filter((item) => typeof item === "string")
        : [];
      if (paths.length === 1) return `应用补丁：${paths[0]}`;
      if (paths.length > 1) return `应用补丁：${paths[0]} 等 ${paths.length} 个文件`;
      return "应用补丁";
    }
    default: {
      const title = compact(redact(asString(input.title)), 80);
      if (title && title !== toolName) return `使用工具：${title}`;
      return `使用工具：${toolName}`;
    }
  }
}
