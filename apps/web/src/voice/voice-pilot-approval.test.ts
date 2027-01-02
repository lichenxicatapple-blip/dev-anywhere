import { describe, expect, it } from "vitest";
import { extractSpeakableSegment, summarizeAgentResult } from "./voice-pilot-approval";

describe("extractSpeakableSegment", () => {
  it("flushes complete Chinese sentences while holding the unfinished tail", () => {
    const first = extractSpeakableSegment("先检查配置文件。然后正在看", 0, false);
    expect(first.spoken).toBe("先检查配置文件。");
    expect(first.nextCursor).toBe("先检查配置文件。".length);

    const second = extractSpeakableSegment(
      "先检查配置文件。然后正在看日志，没有报错。",
      first.nextCursor,
      false,
    );
    expect(second.spoken).toBe("然后正在看日志，没有报错。");

    const final = extractSpeakableSegment(
      "先检查配置文件。然后正在看日志，没有报错。收尾完成",
      second.nextCursor,
      true,
    );
    expect(final.spoken).toBe("收尾完成");
  });

  it("holds unclosed code fences, replaces closed blocks, and keeps short commands", () => {
    const open = "修复好了。\n```ts\nconst x = 1;";
    const step1 = extractSpeakableSegment(open, 0, false);
    expect(step1.spoken).toBe("修复好了。");

    const step2 = extractSpeakableSegment(open, step1.nextCursor, false);
    expect(step2.spoken).toBe("");
    expect(step2.nextCursor).toBe(step1.nextCursor);

    const closed = open + "\n```\n验证通过。";
    const step3 = extractSpeakableSegment(closed, step1.nextCursor, false);
    expect(step3.spoken).toBe("（代码段已略过）\n验证通过。");

    const shortCmd = "运行：\n```sh\npnpm test\n```\n结束。";
    expect(extractSpeakableSegment(shortCmd, 0, false).spoken).toBe("运行：\npnpm test\n结束。");
  });

  it("holds unclosed inline backticks and markdown links until closed", () => {
    const partialCode = "请运行 `echo 你好。";
    expect(extractSpeakableSegment(partialCode, 0, false)).toEqual({
      nextCursor: 0,
      spoken: "",
    });
    const closedCode = "请运行 `echo 你好。` 然后继续。";
    expect(extractSpeakableSegment(closedCode, 0, false).spoken).toBe(
      "请运行 echo 你好。 然后继续。",
    );

    const partialLink = "见 [说明](https://example.com/a?x=1；";
    expect(extractSpeakableSegment(partialLink, 0, false)).toEqual({
      nextCursor: 0,
      spoken: "",
    });
    const closedLink = "见 [说明](https://example.com/a?x=1)。";
    expect(extractSpeakableSegment(closedLink, 0, false).spoken).toBe("见 说明。");
  });

  it("does not truncate long replies", () => {
    const longText = "非常详细的说明。".repeat(600);
    expect(summarizeAgentResult(longText)).toBe(longText);
  });
});
