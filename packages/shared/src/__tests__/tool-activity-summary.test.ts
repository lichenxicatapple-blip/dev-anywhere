import { describe, expect, it } from "vitest";
import { summarizeToolActivity } from "../tool-activity-summary.js";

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
