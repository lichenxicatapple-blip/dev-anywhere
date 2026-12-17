import { test, expect, type Locator } from "@playwright/test";
import { BASE_URL, gotoWithFakeProxy, installFakeRelay, sentFakeRelayMessages } from "../helpers";
import { installVisualViewportMock } from "../mobile-helpers";
import { installWakeLockMock, wakeLockTestCount } from "../wake-lock-test-helper";

const codexShortcutNames = [
  "查看记录 Ctrl+T",
  "搜索历史 Ctrl+R",
  "问题/队列 Shift+←",
  "返回输入 Shift+→",
  "跳过问题 Ctrl+]",
  "提高推理 Shift+↑",
  "降低推理 Shift+↓",
  "主/侧切换 Ctrl+/",
];

async function expectCodexShortcuts(shortcuts: Locator): Promise<void> {
  const items = shortcuts.getByRole("menuitem");
  await expect(items).toHaveCount(codexShortcutNames.length);
  for (const [index, name] of codexShortcutNames.entries()) {
    await expect(items.nth(index)).toHaveAccessibleName(name);
  }
}

async function expectWithinVisualViewport(locator: Locator): Promise<void> {
  await expect
    .poll(() =>
      locator.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const viewport = window.visualViewport;
        const left = viewport?.offsetLeft ?? 0;
        const top = viewport?.offsetTop ?? 0;
        if (box.width <= 0 || box.height <= 0) return Number.POSITIVE_INFINITY;
        return Math.max(
          left - box.left,
          top - box.top,
          box.right - left - (viewport?.width ?? window.innerWidth),
          box.bottom - top - (viewport?.height ?? window.innerHeight),
        );
      }),
    )
    .toBeLessThanOrEqual(0);
}

test.describe("ChatHeader compact navigation controls", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test.beforeEach(async ({ page }) => {
    await installFakeRelay(page);
    await gotoWithFakeProxy(page, "/#/chat/d51-sess?mode=json");
  });

  test("mobile header aligns side actions to the JSON user bubble rail", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByLabel("输入聊天消息").fill("标题栏边距测量");
    await page.locator('[data-slot="send-button"][data-variant="send"]').click();

    const back = page.locator('[data-slot="chat-back-button"]');
    const overflow = page.locator('[data-slot="chat-overflow-trigger"]');
    const userBubble = page
      .locator('[data-slot="message-bubble"][data-role="user"]', {
        hasText: "标题栏边距测量",
      })
      .locator('[data-slot="message-row"] > div');
    await expect(back).toBeVisible();
    await expect(overflow).toBeVisible();
    await expect(userBubble).toBeVisible();

    const [backBox, overflowBox, userBubbleBox, viewportWidth] = await Promise.all([
      back.boundingBox(),
      overflow.boundingBox(),
      userBubble.boundingBox(),
      page.evaluate(() => window.innerWidth),
    ]);

    expect(backBox).not.toBeNull();
    expect(overflowBox).not.toBeNull();
    expect(userBubbleBox).not.toBeNull();
    if (!backBox || !overflowBox || !userBubbleBox) return;

    const bubbleRightGap = viewportWidth - (userBubbleBox.x + userBubbleBox.width);
    const overflowRightGap = viewportWidth - (overflowBox.x + overflowBox.width);
    expect(Math.abs(overflowRightGap - bubbleRightGap)).toBeLessThanOrEqual(1);
    expect(Math.abs(backBox.x - bubbleRightGap)).toBeLessThanOrEqual(1);
  });

  test("font controls are aligned without overlap", async ({ page }) => {
    await page.locator('[data-slot="chat-overflow-trigger"]').click();

    const row = page.locator('[data-slot="chat-menu-font-row"]');
    const stepper = page.locator('[data-slot="chat-menu-font-stepper"]');
    const smaller = page.locator('[data-slot="chat-menu-font-smaller"]');
    const value = page.locator('[data-slot="chat-menu-font-size"]');
    const larger = page.locator('[data-slot="chat-menu-font-larger"]');
    const reset = page.locator('[data-slot="chat-menu-font-reset"]');
    const resetLabel = page.locator('[data-slot="chat-menu-font-reset-label"]');

    await expect(stepper).toBeVisible();
    await expect(page.locator('[data-slot="chat-menu-font-label"]')).toHaveCount(0);

    // Radix exposes the menu as visible at the start of its zoom-in animation. Measuring both
    // rows in that transformed frame produced a 1.527px transient x delta in Linux CI even
    // though the settled layout (and the automatic retry) was aligned. Poll the real <=1px
    // contract so the assertion still fails on a persistent layout regression without coupling
    // the test to a fixed animation duration.
    await expect
      .poll(async () => {
        const [stepperBox, resetLabelBox] = await Promise.all([
          stepper.boundingBox(),
          resetLabel.boundingBox(),
        ]);
        if (!stepperBox || !resetLabelBox) return Number.POSITIVE_INFINITY;
        return Math.abs(stepperBox.x - resetLabelBox.x);
      })
      .toBeLessThanOrEqual(1);

    const [rowBox, stepperBox, smallerBox, valueBox, largerBox, resetBox, resetLabelBox] =
      await Promise.all([
        row.boundingBox(),
        stepper.boundingBox(),
        smaller.boundingBox(),
        value.boundingBox(),
        larger.boundingBox(),
        reset.boundingBox(),
        resetLabel.boundingBox(),
      ]);
    const valueFontSize = await value.evaluate((node) =>
      parseFloat(getComputedStyle(node).fontSize),
    );

    expect(rowBox).not.toBeNull();
    expect(stepperBox).not.toBeNull();
    expect(smallerBox).not.toBeNull();
    expect(valueBox).not.toBeNull();
    expect(largerBox).not.toBeNull();
    expect(resetBox).not.toBeNull();
    expect(resetLabelBox).not.toBeNull();

    if (
      !rowBox ||
      !stepperBox ||
      !smallerBox ||
      !valueBox ||
      !largerBox ||
      !resetBox ||
      !resetLabelBox
    ) {
      return;
    }

    expect(Math.abs(smallerBox.width - largerBox.width)).toBeLessThanOrEqual(1);
    expect(smallerBox.width).toBeGreaterThanOrEqual(20.5);
    expect(smallerBox.width).toBeLessThanOrEqual(23);
    expect(valueBox.x - (smallerBox.x + smallerBox.width)).toBeGreaterThanOrEqual(6);
    expect(largerBox.x - (valueBox.x + valueBox.width)).toBeGreaterThanOrEqual(6);
    expect(valueBox.width).toBeGreaterThanOrEqual(40);
    expect(valueFontSize).toBeGreaterThanOrEqual(14);
    expect(
      Math.abs(valueBox.y + valueBox.height / 2 - (stepperBox.y + stepperBox.height / 2)),
    ).toBeLessThanOrEqual(3);
    expect(stepperBox.y).toBeGreaterThanOrEqual(rowBox.y - 1);
    expect(Math.abs(stepperBox.x - resetLabelBox.x)).toBeLessThanOrEqual(1);
    expect(stepperBox.x + stepperBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
    expect(resetBox.y).toBeGreaterThan(rowBox.y + rowBox.height - 1);
  });

  for (const width of [1280, 390, 320]) {
    test.describe(`shortcut menu at ${width}px`, () => {
      test.use({ viewport: { width, height: 844 }, hasTouch: width < 768 });
      test("PTY shortcut submenu stays within desktop and phone viewports", async ({
        page,
      }, testInfo) => {
        // Match the wider disabled wake-lock label shown on a phone over LAN HTTP.
        await page.addInitScript(() => {
          Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
        });
        await page.emulateMedia({ colorScheme: "dark" });
        await page.reload();
        await gotoWithFakeProxy(page, "/#/chat/codex-pty?mode=pty");

        await expect(page.locator('[data-slot="chat-pty-view"]')).toHaveAttribute(
          "data-connection-ready",
          "true",
        );
        await page.locator('[data-slot="chat-overflow-trigger"]').click();
        const menu = page.locator('[data-slot="chat-overflow-menu"]');
        const trigger = menu.getByRole("menuitem", { name: "发送快捷键" });
        await expect(menu).toBeVisible();
        await expect(trigger).toBeVisible();
        await expect(page.getByRole("menuitemcheckbox", { name: /Always yes/ })).toHaveCount(0);
        await expect(page.locator('[data-slot="chat-menu-send-ctrl-o"]')).toHaveCount(0);
        await expect(page.locator('[data-slot="chat-menu-permission-mode"]')).toHaveCount(0);
        await expect(page.locator('[data-slot="chat-menu-send-ctrl-t"]')).toHaveCount(0);
        await expect(page.locator('[data-slot="chat-menu-send-ctrl-c"]')).toHaveCount(0);
        await expect(page.locator('[data-slot="chat-menu-send-shift-tab"]')).toHaveCount(0);
        await expect(page.locator('[data-slot="chat-menu-send-ctrl-b"]')).toHaveCount(0);
        await expect(menu.getByText("会话", { exact: true })).toBeVisible();
        await expect(page.locator('[data-slot="chat-menu-font-control"]')).toBeVisible();
        await expect(
          menu.getByRole("menuitemcheckbox", { name: "屏幕常亮（需要 HTTPS）" }),
        ).toBeVisible();

        if (width >= 768) await trigger.hover();
        else await trigger.tap();
        const shortcuts = page.locator('[data-slot="chat-menu-shortcuts"]');
        await expect(shortcuts).toBeVisible();
        await expect(shortcuts).toHaveCSS("opacity", "1");
        await expectCodexShortcuts(shortcuts);
        await expect(menu).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: "重命名" })).toBeVisible();
        await expect
          .poll(async () => {
            const box = await shortcuts.boundingBox();
            return (
              box !== null &&
              box.x >= 0 &&
              box.y >= 0 &&
              box.x + box.width <= width &&
              box.y + box.height <= 844
            );
          })
          .toBe(true);

        const wakePaddingLeft = await page
          .locator('[data-slot="chat-menu-screen-wake-lock-item"]')
          .evaluate((node) => getComputedStyle(node).paddingLeft);
        const shortcutPaddingLeft = await page
          .locator('[data-slot="chat-menu-send-ctrl-t"]')
          .evaluate((node) => getComputedStyle(node).paddingLeft);
        expect(wakePaddingLeft).toBe(shortcutPaddingLeft);
        await page.screenshot({
          path: testInfo.outputPath(`shortcuts-${width}.png`),
          animations: "disabled",
        });

        if (width >= 768) await trigger.click();
        else await trigger.tap();
        await expect(shortcuts).toHaveCount(0);
        await expect(menu).toBeVisible();
        await trigger.press("ArrowRight");
        await expect(shortcuts).toBeVisible();
        await shortcuts.getByRole("menuitem").first().press("ArrowLeft");
        await expect(shortcuts).toHaveCount(0);
        await expect(menu).toBeVisible();
        await trigger.press("ArrowRight");
        await expect(shortcuts).toBeVisible();

        const inputCount = (await sentFakeRelayMessages(page)).filter(
          (message) => message.type === "remote_input_raw",
        ).length;
        const ctrlR = shortcuts.getByRole("menuitem", { name: "搜索历史 Ctrl+R" });
        if (width >= 768) await ctrlR.click();
        else await ctrlR.tap();
        await expect(page.getByRole("menu")).toHaveCount(0);
        const inputs = (await sentFakeRelayMessages(page)).filter(
          (message) => message.type === "remote_input_raw",
        );
        expect(inputs).toHaveLength(inputCount + 1);
        expect(inputs.at(-1)).toMatchObject({ sessionId: "codex-pty", data: "\x12" });
      });
    });
  }

  for (const scenario of ["short screen", "software keyboard"] as const) {
    test.describe(`shortcut menu with ${scenario}`, () => {
      test.use({
        viewport: { width: 320, height: scenario === "short screen" ? 480 : 844 },
        hasTouch: true,
      });

      test("stays within the visual viewport and sends the last shortcut once after scrolling", async ({
        page,
      }, testInfo) => {
        await installVisualViewportMock(page);
        await page.addInitScript(() => {
          Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
        });
        await page.emulateMedia({ colorScheme: "dark" });
        await page.reload();
        await gotoWithFakeProxy(page, "/#/chat/codex-pty?mode=pty");
        await expect(page.locator('[data-slot="chat-pty-view"]')).toHaveAttribute(
          "data-connection-ready",
          "true",
        );
        await page.locator('[data-slot="chat-overflow-trigger"]').tap();
        const menu = page.locator('[data-slot="chat-overflow-menu"]');
        await expect(menu).toBeVisible();
        await expectWithinVisualViewport(menu);

        if (scenario === "short screen") {
          // The parent menu can extend beyond a 480px screen.
          expect(
            await menu.evaluate((node) => node.scrollHeight - node.clientHeight),
          ).toBeGreaterThan(0);
          await menu.getByRole("menuitem", { name: "恢复默认" }).scrollIntoViewIfNeeded();
          expect(await menu.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
        }

        const trigger = menu.getByRole("menuitem", { name: "发送快捷键" });
        await trigger.tap();
        const shortcuts = page.locator('[data-slot="chat-menu-shortcuts"]');
        await expect(shortcuts).toBeVisible();
        await expectCodexShortcuts(shortcuts);

        if (scenario === "software keyboard") {
          // Keep the layout viewport unchanged, like a phone keyboard opening under a menu.
          await page.evaluate(() => window.__devAnywhereSetVisualViewport?.({ height: 260 }));
          await expect.poll(() => page.evaluate(() => window.visualViewport?.height)).toBe(260);
          await expect
            .poll(() => shortcuts.evaluate((node) => node.scrollHeight - node.clientHeight))
            .toBeGreaterThan(0);
        }

        await expectWithinVisualViewport(menu);
        await expectWithinVisualViewport(shortcuts);
        // Native menu keyboard navigation scrolls the final item into view without selecting it.
        await shortcuts.getByRole("menuitem").first().press("End");
        const lastShortcut = shortcuts.getByRole("menuitem", {
          name: "主/侧切换 Ctrl+/",
          exact: true,
        });
        await expect(lastShortcut).toBeFocused();
        await expectWithinVisualViewport(lastShortcut);
        if (scenario === "software keyboard") {
          expect(await shortcuts.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
        }
        await page.screenshot({
          path: testInfo.outputPath(`shortcuts-${scenario.replaceAll(" ", "-")}.png`),
          animations: "disabled",
        });

        const inputCount = (await sentFakeRelayMessages(page)).filter(
          (message) => message.type === "remote_input_raw",
        ).length;
        await lastShortcut.tap();
        await expect(page.getByRole("menu")).toHaveCount(0);
        const inputs = (await sentFakeRelayMessages(page)).filter(
          (message) => message.type === "remote_input_raw",
        );
        expect(inputs).toHaveLength(inputCount + 1);
        expect(inputs.at(-1)).toMatchObject({ sessionId: "codex-pty", data: "\x1b[47;5u" });
      });
    });
  }
});

test.describe("ChatHeader screen wake lock", () => {
  test("screen wake lock follows the chat page lifecycle", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installWakeLockMock(page);
    await installFakeRelay(page);
    await gotoWithFakeProxy(page, "/#/chat/claude-pty?mode=pty");

    await page.locator('[data-slot="chat-overflow-trigger"]').click();
    const menu = page.locator('[data-slot="chat-overflow-menu"]');
    const item = page.locator('[data-slot="chat-menu-screen-wake-lock-item"]');
    await expect(menu).toHaveAttribute("data-state", "open");
    await expect(item).toBeVisible();
    await expect(item).toHaveAttribute("data-state", "unchecked");

    await item.click();
    await expect.poll(() => wakeLockTestCount(page, "requests")).toBe(1);
    await expect(menu).toBeHidden();

    await page.locator('[data-slot="chat-overflow-trigger"]').click();
    await expect(menu).toBeVisible();
    await expect(item).toHaveAttribute("data-state", "checked");

    await page.locator('[data-slot="chat-back-button"]').click();
    await expect(page).toHaveURL(/\/sessions/);
    await expect.poll(() => wakeLockTestCount(page, "releases")).toBe(1);
  });

  test("screen wake lock is released when switching sessions", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installWakeLockMock(page);
    await installFakeRelay(page);
    await gotoWithFakeProxy(page, "/#/chat/claude-pty?mode=pty");

    await page.locator('[data-slot="chat-overflow-trigger"]').click();
    await page.locator('[data-slot="chat-menu-screen-wake-lock-item"]').click();
    await expect.poll(() => wakeLockTestCount(page, "requests")).toBe(1);

    await page
      .locator('[data-slot="session-row"][data-session-id="codex-pty"]:visible')
      .locator("button")
      .first()
      .click();

    await expect(page).toHaveURL(/\/chat\/codex-pty\?mode=pty/);
    await expect.poll(() => wakeLockTestCount(page, "releases")).toBe(1);
  });

  test("pending screen wake lock request is released after leaving chat", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installWakeLockMock(page);
    await installFakeRelay(page);
    await gotoWithFakeProxy(page, "/#/chat/claude-pty?mode=pty");
    await page.evaluate(() => {
      const state = (
        window as Window & {
          __devAnywhereWakeLockTest?: {
            delayRequest: boolean;
          };
        }
      ).__devAnywhereWakeLockTest;
      if (state) state.delayRequest = true;
    });

    await page.locator('[data-slot="chat-overflow-trigger"]').click();
    await page.locator('[data-slot="chat-menu-screen-wake-lock-item"]').click();
    await expect.poll(() => wakeLockTestCount(page, "requests")).toBe(1);

    await page.goto(`${BASE_URL}/#/sessions`);
    await page.evaluate(() => {
      (
        window as Window & {
          __devAnywhereWakeLockTest?: {
            resolveRequest: (() => void) | null;
          };
        }
      ).__devAnywhereWakeLockTest?.resolveRequest?.();
    });

    await expect.poll(() => wakeLockTestCount(page, "releases")).toBe(1);
  });

  test("screen wake lock is released when the chat page goes to background", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installWakeLockMock(page);
    await installFakeRelay(page);
    await gotoWithFakeProxy(page, "/#/chat/claude-pty?mode=pty");

    await page.locator('[data-slot="chat-overflow-trigger"]').click();
    await page.locator('[data-slot="chat-menu-screen-wake-lock-item"]').click();
    await expect.poll(() => wakeLockTestCount(page, "requests")).toBe(1);

    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));

    await expect.poll(() => wakeLockTestCount(page, "releases")).toBe(1);
  });
});

test.describe("AppShell Settings slot", () => {
  test("desktop sidebar bottom actions align with the JSON input bar", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installFakeRelay(page);
    await gotoWithFakeProxy(page, "/#/sessions");

    async function expectMatchingActionHeights() {
      const create = page.locator('[data-slot="create-session-trigger"]:visible');
      const settings = page.locator('[data-slot="sidebar-settings-trigger"]:visible');
      await expect(create).toBeVisible();
      await expect(settings).toBeVisible();

      const [createBox, settingsBox] = await Promise.all([
        create.boundingBox(),
        settings.boundingBox(),
      ]);
      expect(createBox).not.toBeNull();
      expect(settingsBox).not.toBeNull();
      expect(createBox?.height).toBeGreaterThanOrEqual(44);
      expect(settingsBox?.height).toBeGreaterThanOrEqual(44);
      expect(Math.abs((createBox?.height ?? 0) - (settingsBox?.height ?? 0))).toBeLessThanOrEqual(
        0.5,
      );
    }

    await expectMatchingActionHeights();

    await gotoWithFakeProxy(page, "/#/chat/d51-sess?mode=json");
    const input = page.locator('[data-slot="input-card"]');
    const create = page.locator('[data-slot="create-session-trigger"]:visible');
    const settings = page.locator('[data-slot="sidebar-settings-trigger"]:visible');
    await expect(input).toBeVisible();
    await expect(create).toBeVisible();
    await expect(settings).toBeVisible();

    const [inputBox, createBox, settingsBox] = await Promise.all([
      input.boundingBox(),
      create.boundingBox(),
      settings.boundingBox(),
    ]);
    expect(inputBox).not.toBeNull();
    expect(createBox).not.toBeNull();
    expect(settingsBox).not.toBeNull();
    for (const actionBox of [createBox, settingsBox]) {
      expect(Math.abs((actionBox?.height ?? 0) - (inputBox?.height ?? 0))).toBeLessThanOrEqual(0.5);
      expect(Math.abs((actionBox?.y ?? 0) - (inputBox?.y ?? 0))).toBeLessThanOrEqual(0.5);
      expect(
        Math.abs(
          (actionBox?.y ?? 0) +
            (actionBox?.height ?? 0) -
            ((inputBox?.y ?? 0) + (inputBox?.height ?? 0)),
        ),
      ).toBeLessThanOrEqual(0.5);
    }

    await page.locator('[data-slot="sidebar-collapse-trigger"]').click();
    await expect(page.locator('[data-slot="sidebar-rail"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="sidebar"]')).toHaveAttribute("data-collapsed", "true");
    await expect(page.locator('[data-slot="sidebar"]')).toBeHidden();
    const expand = page.locator('[data-slot="chat-header"] [data-slot="sidebar-expand-trigger"]');
    await expect(expand).toBeVisible();
    await expect(expand).toHaveAccessibleName("展开侧边栏");
    await expect
      .poll(() => page.getByRole("main").evaluate((node) => node.clientWidth === window.innerWidth))
      .toBe(true);
    await expand.click();
    await expect(expand).toHaveCount(0);
    await expect(page.locator('[data-slot="sidebar"]')).toHaveAttribute("data-collapsed", "false");
    await expect(page.locator('[data-slot="sidebar"]')).toBeVisible();
    await expectMatchingActionHeights();
  });
});
