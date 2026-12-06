import { test, expect } from "@playwright/test";
import { gotoWithFakeProxy, installFakeRelay, selectFakeProxy } from "../helpers";

test.describe("Master-detail — 桌面端即时会话切换", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test.beforeEach(async ({ page }) => {
    await installFakeRelay(page);
  });

  test("点击 session row 更新 URL 而不 reload 文档", async ({ page }) => {
    await selectFakeProxy(page);
    const row = page.locator('[data-slot="session-row"][data-session-id="test-sess"]:visible');
    await row.click();
    await expect(page).toHaveURL(/\/chat\/test-sess/);
    // performance navigation type 校验：同文档切换不是 reload
    const navType = await page.evaluate(() => {
      const entries = performance.getEntriesByType("navigation");
      return entries.length > 0 ? (entries[0] as PerformanceNavigationTiming).type : "unknown";
    });
    expect(navType).not.toBe("reload");
  });

  test("选中 session row 带 data-selected='true'", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/test-sess?mode=json");
    const selectedRow = page.locator(
      '[data-slot="session-row"][data-session-id="test-sess"][data-selected="true"]:visible',
    );
    await expect(selectedRow).toBeVisible();
  });

  test("返回聊天会话时恢复上次的阅读位置", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/hist-sess?mode=json");
    const messages = page.locator('[data-slot="message-list"]');
    const distanceToBottom = () =>
      messages.evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop);
    await expect
      .poll(() => messages.evaluate((list) => list.scrollHeight - list.clientHeight))
      .toBeGreaterThan(300);
    await expect.poll(distanceToBottom).toBeLessThanOrEqual(8);

    await messages.hover();
    await page.mouse.wheel(0, -250);
    await expect.poll(distanceToBottom).toBeGreaterThan(150);
    const readingTop = await messages.evaluate((list) => list.scrollTop);

    await page.locator('[data-session-id="fo-sess"][data-slot="session-row"]:visible').click();
    await expect(page).toHaveURL(/\/chat\/fo-sess/);
    await expect(messages).toHaveCount(0);
    await page.locator('[data-session-id="hist-sess"][data-slot="session-row"]:visible').click();
    await expect(page).toHaveURL(/\/chat\/hist-sess/);

    await expect
      .poll(async () => Math.abs((await messages.evaluate((list) => list.scrollTop)) - readingTop))
      .toBeLessThanOrEqual(8);
    const backToBottom = page.locator('[data-slot="back-to-bottom"]');
    await expect(backToBottom).toHaveJSProperty("inert", false);
    await expect(backToBottom).toHaveAccessibleName("回到底部");
  });
});
