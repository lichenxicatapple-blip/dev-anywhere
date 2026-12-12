import { describe, expect, it } from "vitest";
import { prepareSpeechText, speakableReply } from "./speech-text";

describe("prepareSpeechText", () => {
  it("keeps Markdown link labels without speaking destinations", () => {
    expect(
      prepareSpeechText(
        "来源：[国务院办公厅关于 2026 年部分节假日安排的通知](https://www.gov.cn/zhengce/content/2025-11/04/content_7047098.htm)",
      ),
    ).toBe("来源：国务院办公厅关于 2026 年部分节假日安排的通知");
  });

  it("handles destinations containing balanced parentheses", () => {
    expect(prepareSpeechText("查看 [说明](https://example.com/a_(b)?x=1) 了解详情。")).toBe(
      "查看 说明 了解详情。",
    );
  });

  it("replaces bare URLs and autolinks with a spoken link marker", () => {
    expect(
      prepareSpeechText("来源：https://example.com/a?x=1。备用：<https://example.org/b>"),
    ).toBe("来源：链接。备用：链接");
  });

  it("keeps image descriptions without speaking image URLs", () => {
    expect(prepareSpeechText("结果如下：![构建结果](https://example.com/result.png)")).toBe(
      "结果如下：图片：构建结果",
    );
    expect(prepareSpeechText("结果如下：![](https://example.com/result.png)")).toBe(
      "结果如下：图片",
    );
  });

  it("removes reference definitions and presentation-only Markdown", () => {
    expect(
      prepareSpeechText(
        "## 结果\n\n**已经完成**，请运行 `pnpm test`。\n\n[详情]: https://example.com/report",
      ),
    ).toBe("结果，已经完成，请运行 pnpm test。");
  });

  it("leaves ordinary prose unchanged", () => {
    expect(prepareSpeechText("可以，我来处理。")).toBe("可以，我来处理。");
  });
});

describe("speakableReply", () => {
  it("speaks complete sentences but leaves the unfinished tail for the next snapshot", () => {
    expect(speakableReply("现在可以了。下一步", true)).toBe("现在可以了。");
    expect(speakableReply("现在可以了。下一步", false)).toBe("现在可以了。下一步");
    expect(speakableReply("Version 3.14 works. More", true)).toBe("Version 3.14 works.");
  });
  it("never voices a split code fence, raw logs, or an inline command", () => {
    expect(speakableReply("已处理。\n```js\nthrow Error('不应该播放。');", true)).toBe("已处理。");
    expect(
      speakableReply(
        "已处理。\n```js\nthrow Error()\n```\nERROR: text\n检查 `npm test` 完成。",
        false,
      ),
    ).toBe("已处理。检查 完成。");
    expect(speakableReply("~~~js\nsecret();\n~~~", false)).toBe("");
  });
});
