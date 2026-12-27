import { describe, expect, it } from "vitest";
import { toolErrorOutput } from "../tool-output.js";
import { describeToolActivity, summarizeToolActivity } from "../tool-activity-summary.js";

describe("question tool summaries", () => {
  it.each([
    "ask_question",
    "Run ask_question",
    "AskQuestion",
    "AskUserQuestion",
    "request_user_input",
    "requestUserInput",
  ])("recognizes %s even before its input arrives", (name) => {
    expect(summarizeToolActivity(name, {})).toBe("提问");
    expect(summarizeToolActivity(name, { question: "  选哪一种？ " })).toBe("提问：选哪一种？");
  });

  it("uses the first valid question without serializing the rest of the input", () => {
    expect(
      summarizeToolActivity("Other", {
        questions: [null, { question: "选哪种\n方案？" }, { prompt: "预算？" }],
        answers: { token: "hidden" },
      }),
    ).toBe("提问：选哪种 方案？（共 2 题）");
    expect(summarizeToolActivity("Other", { title: "Run ask_question" })).toBe("提问");
    expect(summarizeToolActivity("Read", { questions: [{}], path: "file.ts" })).toBe(
      "读取文件：file.ts",
    );
  });

  it("keeps the full first question, including its last clause, in single and multi-question titles", () => {
    const first = "如果每次提交之前都要手动确认所有改动，".repeat(5);
    const question = { prompt: `  ${first}\r\n\n  这么折腾图什么？  ` };
    const expected = `提问：${first} 这么折腾图什么？`;
    expect(summarizeToolActivity("Run ask_question", { questions: [question] })).toBe(expected);
    expect(
      summarizeToolActivity("AskQuestion", { questions: [question, { question: "还有呢？" }] }),
    ).toBe(expected + "（共 2 题）");
  });
});

describe("tool descriptions and safe error details", () => {
  it("uses the same kind, verb and target for structured calls and ACP titles", () => {
    const command = {
      kind: "command",
      verb: "运行命令",
      target: "git status",
      text: "运行命令：git status",
    };
    expect(describeToolActivity("git status", {})).toEqual(command);
    expect(describeToolActivity("Tool", { title: "git status" })).toEqual(command);
    expect(describeToolActivity("cat file", { kind: "read", path: "file" })).toMatchObject({
      kind: "read",
      target: "file",
    });
    expect(describeToolActivity("git status", { kind: "execute" })).toEqual(command);
    expect(describeToolActivity("Bash", { title: "git status" })).toEqual(command);
    expect(describeToolActivity("exec_command", { command: "git status" })).toEqual(command);
    expect(describeToolActivity("Edit", { file_path: "a.ts" })).toMatchObject({
      kind: "edit",
      verb: "编辑文件",
      target: "a.ts",
    });
    expect(summarizeToolActivity("Permissions", {})).toBe("权限请求");
  });
  it("never serializes unrelated provider fields and limits UTF-8 error text", () => {
    expect(
      toolErrorOutput({ input: { message: "private" }, args: ["private"], data: "private" }),
    ).toBeUndefined();
    expect(
      toolErrorOutput([
        { type: "content", content: { type: "text", text: "EACCES" } },
        { type: "image", data: "private" },
      ]),
    ).toBe("EACCES");
    const output = toolErrorOutput({ stderr: "错".repeat(3000) })!;
    expect(new TextEncoder().encode(output).length).toBeLessThanOrEqual(2048);
    expect(output).toMatch(/^错+…$/u);
  });
  it.each([
    "curl https://me:hidden@example.com/path?token=hidden&more=ok",
    "Authorization: Bearer hidden",
    'Bearer "hidden"',
    "curl --api-key=\"hidden token\" --token 'hidden value'",
    'API_KEY=hidden MY_API_TOKEN=hidden apiKey: "hidden"',
    '{"password":"hidden","token": "hidden","secret":"hidden"}',
    "Cookie: name=hidden; two=hidden",
    "-----BEGIN OPENSSH PRIVATE KEY-----\nhidden\n-----END OPENSSH PRIVATE KEY-----",
    "\x1b]8;;https://hidden.com\x07text\x1b]8;;\x07\x1b[31m--password hidden\x1b[0m\x00",
  ])("redacts %j in live and historical text", (line) => {
    for (const text of [toolErrorOutput(line), summarizeToolActivity("Bash", { command: line })]) {
      expect(text).not.toContain("hidden");
      expect(text).not.toContain("\x1b");
    }
  });
});
