import { expect, test, type Page } from "@playwright/test";
import { gotoWithFakeProxy, installFakeRelay, sentFakeRelayMessages } from "../helpers";
import { expectNoHorizontalDocumentOverflow, expectTouchTarget } from "../mobile-helpers";

const longLabel = "先检查开发机上的配置、目录和历史数据，再按顺序执行兼容性测试并逐项记录结果";
const description = "保留现有草稿，路径为 packages/example/" + "long_directory_name_".repeat(4);

async function showQuestion(page: Page, requestId: string) {
  await page.evaluate(
    ({ requestId, longLabel, description }) => {
      window.__devAnywhereE2E!.socket!.emitJson({
        type: "pending_approvals_push",
        sessionId: "test-sess",
        approvals: [
          {
            requestId,
            toolName: "AskUserQuestion",
            input: {},
            cursorPrompt: {
              type: "ask_question",
              questions: [
                {
                  id: "where",
                  header: "测试策略",
                  prompt: "准备怎么验证？",
                  allowOther: true,
                  otherPlaceholder: "填写其他策略",
                  options: [
                    { id: "safe", label: longLabel, description, recommended: true },
                    { id: "fast", label: "直接执行" },
                  ],
                },
                {
                  id: "extra",
                  prompt: "补充检查",
                  allowMultiple: true,
                  allowOther: true,
                  optional: true,
                  options: [
                    { id: "mobile", label: "手机端" },
                    { id: "desktop", label: "桌面端" },
                  ],
                },
              ],
            },
          },
        ],
      });
    },
    { requestId, longLabel, description },
  );
}

for (const viewport of [
  { width: 320, height: 568 },
  { width: 390, height: 740 },
  { width: 768, height: 768 },
  { width: 1280, height: 800 },
]) {
  test(
    "interactive questions wrap and support custom answers and skipping at " +
      viewport.width +
      "px",
    async ({ page }) => {
      await page.setViewportSize(viewport);
      await installFakeRelay(page);
      await gotoWithFakeProxy(page, "/#/chat/test-sess?mode=json");
      await expect(page.getByLabel("输入聊天消息")).toBeVisible();
      await showQuestion(page, "question-1");
      const card = page.locator('[data-slot="cursor-ask-question-card"]');
      const submit = card.getByRole("button", { name: "提交" });
      const skip = card.getByRole("button", { name: "跳过" });
      await expect(card.getByText("测试策略")).toBeVisible();
      await expect(card.getByText("推荐")).toBeVisible();
      await expect(card.getByText("可选")).toBeVisible();
      await expect(submit).toBeDisabled();
      await expectNoHorizontalDocumentOverflow(page);
      const rows = card.locator("label");
      await expect(rows).toHaveCount(4);
      for (const row of await rows.all()) await expectTouchTarget(row);
      const layout = await card.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const labels = Array.from(el.querySelectorAll("label"));
        return {
          fits:
            rect.left >= 0 &&
            rect.right <= window.innerWidth + 1 &&
            el.scrollWidth <= el.clientWidth + 1 &&
            labels.every(
              (label) =>
                label.scrollWidth <= label.clientWidth + 1 &&
                label.scrollHeight <= label.clientHeight + 1,
            ),
          stacked:
            labels[1].getBoundingClientRect().top >= labels[0].getBoundingClientRect().bottom,
          wraps: labels[0].querySelector("span > span")!.getClientRects().length > 1,
        };
      });
      expect(layout.fits).toBe(true);
      expect(layout.stacked).toBe(true);
      if (viewport.width < 768) expect(layout.wraps).toBe(true);
      const single = card.getByRole("radio").first();
      await card.getByText(description).tap();
      await expect(single).toBeChecked();
      await expect(submit).toBeEnabled();
      const other = card.getByPlaceholder("填写其他策略");
      await expectTouchTarget(other);
      await other.fill("本地回放");
      await expect(single).not.toBeChecked();
      await card.getByText("手机端").tap();
      await card.getByText("桌面端").tap();
      await card.getByRole("textbox", { name: "补充检查" }).fill("平板端");
      if (viewport.width < 768) {
        await expectTouchTarget(submit);
        await expectTouchTarget(skip);
      }
      await submit.tap();
      await expect(card).toHaveCount(0);
      await showQuestion(page, "question-2");
      await expect(submit).toBeDisabled();
      await skip.tap();
      await expect(card).toHaveCount(0);
      expect(
        (await sentFakeRelayMessages(page)).filter(
          (m) => m.type === "tool_approve" || m.type === "tool_deny",
        ),
      ).toEqual([
        {
          type: "tool_approve",
          sessionId: "test-sess",
          payload: {
            toolId: "question-1",
            cursorAnswer: {
              type: "ask_question",
              outcome: "answered",
              answers: [
                { questionId: "where", selectedOptionIds: [], freeText: "本地回放" },
                {
                  questionId: "extra",
                  selectedOptionIds: ["mobile", "desktop"],
                  freeText: "平板端",
                },
              ],
            },
          },
        },
        {
          type: "tool_deny",
          sessionId: "test-sess",
          payload: {
            toolId: "question-2",
            cursorAnswer: { type: "ask_question", outcome: "skipped" },
          },
        },
      ]);
    },
  );
}
