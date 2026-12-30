import { describe, expect, it } from "vitest";
import {
  getClaudeToolActivityDetails,
  getQuestionActivity,
  summarizeClaudeToolActivity,
} from "./claude-activity-summary";

describe("summarizeClaudeToolActivity", () => {
  it("keeps the entire single question in the title and only the answer in the expanded view", () => {
    const prompt = "这是一个需要完整阅读的提问。".repeat(6) + "你会怎么选？";
    const question = { id: "q0", prompt, header: "方案", options: [{ id: "a", label: "继续" }] };
    expect(getClaudeToolActivityDetails("AskQuestion", { questions: [question] })).toEqual([
      { title: "选项", content: "1. 继续" },
    ]);
    expect(
      getQuestionActivity(
        { type: "ask_question", questions: [question] },
        {
          type: "ask_question",
          outcome: "answered",
          answers: [{ questionId: "q0", selectedOptionIds: ["a"] }],
        },
      ),
    ).toEqual({ text: "提问：" + prompt, details: [{ title: "你的回答", content: "继续" }] });
  });

  it("shows the actual prompts and options without dumping tool input", () => {
    expect(getClaudeToolActivityDetails("Run ask_question", { title: "Run ask_question" })).toEqual(
      [],
    );
    expect(
      getClaudeToolActivityDetails("Tool", {
        questions: [
          {
            header: "配色",
            question: "选哪种？",
            options: [{ label: "蓝色", description: "冷色调" }, "红色"],
          },
          { prompt: "补充要求？", options: null },
        ],
        answers: { password: "hidden" },
      }),
    ).toEqual([
      { title: "问题 1（配色）", content: "选哪种？" },
      { title: "选项", content: "1. 蓝色  冷色调\n2. 红色" },
      { title: "问题 2", content: "补充要求？" },
    ]);
  });

  it("summarizes Bash commands without leaking obvious secrets", () => {
    const summary = summarizeClaudeToolActivity("Bash", {
      command: "curl https://api.example.test -H 'Authorization: Bearer abc123' --token=secret",
    });

    expect(summary).toContain("运行命令");
    expect(summary).toContain("curl https://api.example.test");
    expect(summary).not.toContain("abc123");
    expect(summary).not.toContain("secret");
  });

  it("summarizes file tools by file path without dumping content into the summary line", () => {
    const summary = summarizeClaudeToolActivity("Write", {
      file_path: "/tmp/result.txt",
      content: "very long private content",
    });

    expect(summary).toBe("写入文件：/tmp/result.txt");
    expect(summary).not.toContain("very long private content");
  });

  it("exposes Write content as an added diff detail", () => {
    expect(
      getClaudeToolActivityDetails("Write", {
        file_path: "/tmp/result.txt",
        content: "line 1\nline 2",
      }),
    ).toEqual([
      {
        kind: "diff",
        title: "新增内容",
        content: "line 1\nline 2",
        oldContent: "",
        newContent: "line 1\nline 2",
      },
    ]);
  });

  it("exposes raw Edit replacement text as a collapsed diff detail", () => {
    expect(
      getClaudeToolActivityDetails("Edit", {
        file_path: "/tmp/result.txt",
        old_string: "before\ntext",
        new_string: "after\ntext",
      }),
    ).toEqual([
      {
        kind: "diff",
        title: "变更预览",
        content: "before\ntext\nafter\ntext",
        oldContent: "before\ntext",
        newContent: "after\ntext",
      },
    ]);
  });

  it("exposes raw MultiEdit replacement text as per-edit diff details", () => {
    expect(
      getClaudeToolActivityDetails("MultiEdit", {
        file_path: "/tmp/result.txt",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "d" },
        ],
      }),
    ).toEqual([
      {
        kind: "diff",
        title: "第 1 处变更",
        content: "a\nb",
        oldContent: "a",
        newContent: "b",
      },
      {
        kind: "diff",
        title: "第 2 处变更",
        content: "c\nd",
        oldContent: "c",
        newContent: "d",
      },
    ]);
  });

  it("summarizes Codex patch activity and exposes it as a diff detail", () => {
    const input = {
      file_path: "/tmp/project/a.txt",
      content: "@@ -1 +1 @@\n-old\n+new\n",
      changes: [
        {
          path: "/tmp/project/a.txt",
          kind: "update",
          diff: "@@ -1 +1 @@\n-old\n+new\n",
        },
      ],
    };

    expect(summarizeClaudeToolActivity("Patch", input)).toBe("应用补丁：/tmp/project/a.txt");
    expect(getClaudeToolActivityDetails("Patch", input)).toEqual([
      {
        kind: "diff",
        title: "更新：/tmp/project/a.txt",
        content: "@@ -1 +1 @@\n-old\n+new\n",
        oldContent: "old",
        newContent: "new",
      },
    ]);
  });

  it("renders Codex added files as all-added diff details", () => {
    const diff = [
      "diff --git a/hello_world.rs b/hello_world.rs",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/hello_world.rs",
      "@@ -0,0 +1,3 @@",
      "+fn main() {",
      '+    println!("Hello, world!");',
      "+}",
      "",
    ].join("\n");

    expect(
      getClaudeToolActivityDetails("Patch", {
        file_path: "/tmp/hello_world.rs",
        changes: [
          {
            path: "/tmp/hello_world.rs",
            kind: "add",
            diff,
          },
        ],
      }),
    ).toEqual([
      {
        kind: "diff",
        title: "新增：/tmp/hello_world.rs",
        content: diff,
        oldContent: "",
        newContent: 'fn main() {\n    println!("Hello, world!");\n}',
      },
    ]);
  });

  it("renders Codex added files sent as plain content as all-added diff details", () => {
    const content = "# Rust Hello World Feature Demo Design\n\n## Goal\n\nCreate a demo.\n";

    expect(
      getClaudeToolActivityDetails("Patch", {
        file_path: "/tmp/design.md",
        changes: [
          {
            path: "/tmp/design.md",
            kind: "add",
            diff: content,
          },
        ],
      }),
    ).toEqual([
      {
        kind: "diff",
        title: "新增：/tmp/design.md",
        content,
        oldContent: "",
        newContent: content,
      },
    ]);
  });

  it("normalizes historical apply_patch text into per-file diff details", () => {
    const content = [
      "*** Begin Patch",
      "*** Update File: /tmp/app.ts",
      "@@",
      " const stable = true;",
      "-const mode = 'old';",
      "+const mode = 'new';",
      "*** Add File: /tmp/new.ts",
      "+export const created = true;",
      "*** End Patch",
    ].join("\n");

    expect(getClaudeToolActivityDetails("Patch", { content })).toEqual([
      {
        kind: "diff",
        title: "更新：/tmp/app.ts",
        content: "@@\n const stable = true;\n-const mode = 'old';\n+const mode = 'new';",
        oldContent: "const stable = true;\nconst mode = 'old';",
        newContent: "const stable = true;\nconst mode = 'new';",
      },
      {
        kind: "diff",
        title: "新增：/tmp/new.ts",
        content: "+export const created = true;",
        oldContent: "",
        newContent: "export const created = true;",
      },
    ]);
  });

  it("keeps malformed historical patch text as a readable fallback", () => {
    expect(getClaudeToolActivityDetails("Patch", { content: "unstructured patch output" })).toEqual(
      [{ title: "补丁内容", content: "unstructured patch output" }],
    );
  });

  it("uses a generic native tool label for unknown tools", () => {
    expect(summarizeClaudeToolActivity("CustomTool", { token: "abc" })).toBe(
      "使用工具：CustomTool",
    );
  });

  it("summarizes ACP and Antigravity tool payloads cleanly in Chinese", () => {
    expect(
      summarizeClaudeToolActivity("read_file", {
        Path: "/Users/demo/docs/report.md",
      }),
    ).toBe("读取文件：/Users/demo/docs/report.md");
    expect(
      summarizeClaudeToolActivity("Read", {
        locations: [{ path: "/Users/demo/notes/summary.md" }],
      }),
    ).toBe("读取文件：/Users/demo/notes/summary.md");
    expect(
      summarizeClaudeToolActivity("search_web", {
        query: "Minima M4 technical report",
      }),
    ).toBe("网页搜索：Minima M4 technical report");
    expect(
      summarizeClaudeToolActivity("run_command", {
        CommandLine: "pnpm test",
      }),
    ).toBe("运行命令：pnpm test");
    expect(
      summarizeClaudeToolActivity("Fetch", {
        url: "https://example.com/report",
      }),
    ).toBe("读取网页：https://example.com/report");
  });

  it("formats Bash commands and ToolScript snippets cleanly in the detail disclosure", () => {
    expect(
      getClaudeToolActivityDetails("Bash", {
        command: "git status --short",
        workdir: "/tmp/repo",
      }),
    ).toEqual([
      { title: "命令", content: "git status --short" },
      { title: "工作目录", content: "/tmp/repo" },
    ]);

    expect(
      summarizeClaudeToolActivity("ToolScript", {
        summary: "gather2(wiring2)",
        script: 'await eval(load("gather2"))("wiring2")',
      }),
    ).toBe("执行工具编排：gather2(wiring2)");
    expect(
      getClaudeToolActivityDetails("ToolScript", {
        summary: "gather2(wiring2)",
        script: 'await eval(load("gather2"))("wiring2")',
      }),
    ).toEqual([{ title: "执行脚本", content: 'await eval(load("gather2"))("wiring2")' }]);
  });

  it("keeps generic tool parameters available behind the shared detail disclosure", () => {
    expect(
      getClaudeToolActivityDetails("wait", {
        ids: ["job-1"],
        timeout_ms: 10_000,
      }),
    ).toEqual([
      {
        title: "工具参数",
        content: '{\n  "ids": [\n    "job-1"\n  ],\n  "timeout_ms": 10000\n}',
      },
    ]);
  });
});
