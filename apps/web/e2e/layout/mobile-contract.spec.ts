import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  gotoWithFakeProxy,
  installFakeRelay,
  selectFakeProxy,
  sentFakeRelayMessages,
} from "../helpers";
import {
  MOBILE_VIEWPORTS,
  expectAllVisibleTouchTargets,
  expectNoHorizontalDocumentOverflow,
  expectTouchTarget,
  installVisualViewportMock,
} from "../mobile-helpers";

async function waitForAnimationFrames(page: Page, count = 2): Promise<void> {
  await page.evaluate(
    (frameCount) =>
      new Promise<void>((resolve) => {
        let frames = 0;
        const tick = () => {
          frames += 1;
          if (frames >= frameCount) {
            resolve();
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count,
  );
}

async function openMobileCreateTypeSheet(page: Page): Promise<Locator> {
  await page.locator('[data-slot="create-session-mobile-trigger"]:visible').click();
  const sheet = page.locator('[data-slot="create-session-type-sheet"]');
  await expect(sheet).toBeVisible();
  return sheet;
}

async function expectMobileInsetSurface(
  page: Page,
  surface: Locator,
  options: { minInset?: number; requireTopInset?: boolean } = {},
): Promise<void> {
  const minInset = options.minInset ?? 7;
  await expect(surface).toBeVisible();
  await expect
    .poll(async () => {
      return surface.evaluate(
        (node, { minInset: expectedInset, requireTopInset }) => {
          const rect = node.getBoundingClientRect();
          return (
            rect.left >= expectedInset &&
            rect.right <= window.innerWidth - expectedInset &&
            rect.width <= window.innerWidth - expectedInset * 2 + 1 &&
            rect.top >= (requireTopInset ? expectedInset : -1) &&
            rect.bottom <= window.innerHeight + 1
          );
        },
        { minInset, requireTopInset: options.requireTopInset ?? false },
      );
    })
    .toBe(true);
  await expectNoHorizontalDocumentOverflow(page);
}

test.describe("mobile UX contract", () => {
  test.use({ viewport: MOBILE_VIEWPORTS.standard, hasTouch: true });

  test.beforeEach(async ({ page }) => {
    await installVisualViewportMock(page);
    await installFakeRelay(page);
  });

  test("proxy and session browsing are touch-safe without horizontal overflow", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.locator('[data-slot="app-shell-header"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="mobile-brand-hero"]')).toHaveCount(1);
    await expect(page.locator('[data-slot="mobile-brand-hero"]')).toBeVisible();
    await expect(
      page.locator('[data-slot="mobile-brand-hero"] [data-slot="brand-typewriter"]'),
    ).toBeVisible();
    await expectTouchTarget(page.locator('[data-slot="mobile-settings-trigger"]'));
    await expectNoHorizontalDocumentOverflow(page);
    await expectTouchTarget(page.locator('[data-slot="proxy-item"]').first());

    await selectFakeProxy(page);
    await expect(page).toHaveURL(/\/sessions/);
    await expect(page.locator('[data-slot="mobile-brand-hero"]')).toHaveCount(1);
    await expect(page.locator('[data-slot="mobile-brand-hero"]')).toBeVisible();
    await expect(page.locator('[data-slot="mobile-brand-hero"]')).not.toContainText("左侧");
    await expectTouchTarget(page.locator('[data-slot="mobile-switch-proxy"]'));
    await expectNoHorizontalDocumentOverflow(page);
    await expectTouchTarget(page.locator('[data-slot="create-session-mobile-trigger"]'));
    await expectAllVisibleTouchTargets(
      page,
      '[data-slot="session-row"] button, [data-slot="history-row"]',
    );

    await page.locator('[data-slot="mobile-switch-proxy"]').click();
    await expect(page).toHaveURL(/\/#\/?$/);
    await expect(page.locator('[data-slot="mobile-brand-hero"]')).toHaveCount(1);
    await expect(page.locator('[data-slot="proxy-item"]').first()).toBeVisible();
    await expect(page.locator('[data-slot="mobile-switch-proxy"]')).toHaveCount(0);
    await expectNoHorizontalDocumentOverflow(page);
  });

  test("mobile brand command fits the narrow phone header without shrinking the settings touch target", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 667 });
    await page.goto("/");

    const typewriter = page.locator(
      '[data-slot="mobile-brand-hero"] [data-slot="brand-typewriter"]',
    );
    await expect(typewriter).toBeVisible();

    const fit = await typewriter.evaluate((node) => {
      const probe = node.cloneNode(true) as HTMLElement;
      probe.textContent = "> /unlimited @anytime_";
      probe.style.position = "fixed";
      probe.style.left = "-10000px";
      probe.style.top = "0";
      probe.style.width = "max-content";
      probe.style.maxWidth = "none";
      probe.style.overflow = "visible";
      document.body.appendChild(probe);
      const result = {
        available: node.clientWidth,
        required: probe.getBoundingClientRect().width,
        whiteSpace: getComputedStyle(node).whiteSpace,
      };
      probe.remove();
      return result;
    });
    expect(fit.whiteSpace).toBe("nowrap");
    expect(fit.required).toBeLessThanOrEqual(fit.available + 1);

    const settings = page.locator('[data-slot="mobile-settings-trigger"]');
    const settingsVisual = page.locator('[data-slot="mobile-settings-trigger-visual"]');
    await expectTouchTarget(settings);
    const [typewriterBox, visualBox] = await Promise.all([
      typewriter.boundingBox(),
      settingsVisual.boundingBox(),
    ]);
    expect(typewriterBox).not.toBeNull();
    expect(visualBox).not.toBeNull();
    expect(Math.abs((visualBox?.height ?? 0) - (typewriterBox?.height ?? 0))).toBeLessThanOrEqual(
      7,
    );
    expect(
      Math.abs(
        (visualBox?.y ?? 0) +
          (visualBox?.height ?? 0) / 2 -
          ((typewriterBox?.y ?? 0) + (typewriterBox?.height ?? 0) / 2),
      ),
    ).toBeLessThanOrEqual(1);
  });

  test("mobile landscape sessions keep the active list visible above the create bar", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 740, height: 320 });
    await selectFakeProxy(page);

    const hero = page.locator('[data-slot="mobile-brand-hero"]');
    const switchProxy = page.locator('[data-slot="mobile-switch-proxy"]');

    await expect(hero).toBeVisible();
    await expect(switchProxy).toBeVisible();
    await expectTouchTarget(switchProxy);

    const metrics = await page.evaluate(() => {
      const rectOf = (selector: string) => {
        const rect = document.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
        return rect
          ? { top: rect.top, bottom: rect.bottom, height: rect.height, width: rect.width }
          : null;
      };
      return {
        innerHeight: window.innerHeight,
        hero: rectOf('[data-slot="mobile-brand-hero"]'),
        firstRow:
          Array.from(document.querySelectorAll<HTMLElement>('[data-slot="session-row"]'))
            .map((node) => {
              const rect = node.getBoundingClientRect();
              return { top: rect.top, bottom: rect.bottom, height: rect.height, width: rect.width };
            })
            .find((rect) => rect.height > 0 && rect.width > 0) ?? null,
        createButton: rectOf('[data-slot="create-session-mobile-trigger"]'),
      };
    });

    expect(metrics.hero).not.toBeNull();
    expect(metrics.firstRow).not.toBeNull();
    expect(metrics.createButton).not.toBeNull();
    expect(metrics.hero?.height ?? 0).toBeLessThanOrEqual(84);
    expect(metrics.firstRow?.height ?? 0).toBeGreaterThan(0);
    expect(metrics.firstRow?.bottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      (metrics.createButton?.top ?? 0) - 8,
    );
    expect(metrics.createButton?.bottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      metrics.innerHeight + 1,
    );
    await expectNoHorizontalDocumentOverflow(page);
  });

  test("tablet sidebar keeps bottom actions above the iPad safe-area fill", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await selectFakeProxy(page);
    await page.addStyleTag({
      content: ".dev-sidebar-shell { --dev-safe-area-bottom: 64px; }",
    });

    const sidebar = page.locator('[data-slot="sidebar"]');
    const footer = page.locator('[data-slot="sidebar-new-session"]');
    const create = footer.locator('[data-slot="create-session-trigger"]');
    const settings = footer.locator('[data-slot="sidebar-settings-trigger"]');

    await expect(sidebar).toBeVisible();
    await expect(footer).toBeVisible();
    await expectTouchTarget(create);
    await expectTouchTarget(settings);

    const metrics = await page.evaluate(() => {
      const sidebarNode = document.querySelector<HTMLElement>('[data-slot="sidebar"]');
      const footerNode = document.querySelector<HTMLElement>('[data-slot="sidebar-new-session"]');
      const createNode = footerNode?.querySelector<HTMLElement>(
        '[data-slot="create-session-trigger"]',
      );
      const settingsNode = footerNode?.querySelector<HTMLElement>(
        '[data-slot="sidebar-settings-trigger"]',
      );
      const rectOf = (node: HTMLElement | null | undefined) => {
        const rect = node?.getBoundingClientRect();
        return rect
          ? { top: rect.top, bottom: rect.bottom, height: rect.height, width: rect.width }
          : null;
      };
      return {
        innerHeight: window.innerHeight,
        sidebarIsolation: sidebarNode ? getComputedStyle(sidebarNode).isolation : null,
        sidebarAfterZ: sidebarNode ? getComputedStyle(sidebarNode, "::after").zIndex : null,
        footerPosition: footerNode ? getComputedStyle(footerNode).position : null,
        footerZ: footerNode ? getComputedStyle(footerNode).zIndex : null,
        safeAreaBottom: Number.parseFloat(
          sidebarNode
            ? getComputedStyle(sidebarNode).getPropertyValue("--dev-safe-area-bottom")
            : "",
        ),
        footer: rectOf(footerNode),
        create: rectOf(createNode),
        settings: rectOf(settingsNode),
      };
    });

    expect(metrics.sidebarIsolation).toBe("isolate");
    expect(metrics.sidebarAfterZ).toBe("0");
    expect(metrics.footerPosition).toBe("relative");
    expect(metrics.footerZ).toBe("1");
    expect(metrics.footer?.bottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      metrics.innerHeight + 1,
    );
    const safeAreaTop = metrics.innerHeight - metrics.safeAreaBottom;
    expect(metrics.create?.bottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(safeAreaTop + 1);
    expect(metrics.settings?.bottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      safeAreaTop + 1,
    );
    await expectNoHorizontalDocumentOverflow(page);
  });

  test("mobile shell settings opens the shared settings dialog", async ({ page }) => {
    await selectFakeProxy(page);
    const settings = page.locator('[data-slot="mobile-settings-trigger"]');

    await expect(settings).toBeVisible();
    await expectTouchTarget(settings);
    await settings.click();

    const dialog = page.locator('[data-slot="settings-dialog"]');
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();
    await expectMobileInsetSurface(page, dialog, { requireTopInset: true });
  });

  test("mobile Voice Pilot settings keep an inset dialog shell", async ({ page }) => {
    await selectFakeProxy(page);
    await page.locator('[data-slot="mobile-settings-trigger"]').click();
    await page.getByRole("button", { name: "Voice Pilot" }).click();

    const dialog = page.locator('[data-slot="settings-dialog"][data-view="voice"]');
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("heading", { name: "设置 Voice Pilot" })).toBeVisible();
    await expectTouchTarget(dialog.locator('[data-slot="voice-settings-back"]'));
    const voiceGroup = dialog.locator('[data-slot="voice-settings-voice"]');
    const voice = voiceGroup.getByRole("combobox", { name: "语音音色" });
    const testButton = voiceGroup.getByRole("button", { name: "测试", exact: true });
    await expectTouchTarget(testButton);
    await expectTouchTarget(dialog.getByRole("button", { name: "保存", exact: true }));
    await dialog.evaluate(async (el) => {
      await Promise.allSettled(el.getAnimations().map((animation) => animation.finished));
    });
    const voiceBox = await voice.boundingBox();
    const testBox = await testButton.boundingBox();
    expect(testBox!.y).toBeGreaterThanOrEqual(voiceBox!.y + voiceBox!.height);
    await expectTouchTarget(voice);
    await expectTouchTarget(voiceGroup.getByRole("button", { name: "刷新音色" }));
    await voice.click();
    await expect(page.getByRole("option")).toHaveCount(5);
    await page.getByRole("option", { name: "手动填写音色 ID" }).click();
    await expectTouchTarget(dialog.getByLabel("音色 ID", { exact: true }));
    await dialog.getByText("同步我的复刻音色（可选）").click();
    await expectTouchTarget(dialog.getByLabel("AccessKey ID", { exact: true }));
    const secret = dialog.getByLabel("SecretAccessKey", { exact: true });
    await expectTouchTarget(secret);
    await expect(secret).toBeInViewport({ ratio: 0.99 });
    await dialog.getByLabel("AccessKey ID", { exact: true }).fill("demo-preview-id");
    await secret.fill("demo-preview-secret");
    await voiceGroup.getByRole("button", { name: "刷新音色" }).click();
    await voice.click();
    await page.getByRole("option", { name: "豆姐" }).click();
    await expect(voice).toHaveText("豆姐");
    await expect(dialog.getByLabel("音色 ID", { exact: true })).toHaveCount(0);
    const messages = await sentFakeRelayMessages(page);
    expect(messages.find((msg) => msg.type === "voice_capabilities_request")?.config).toEqual({
      appId: "demo",
      openApiAccessKeyId: "demo-preview-id",
      openApiSecretKey: "demo-preview-secret",
    });
    expect(messages.some((msg) => msg.type === "voice_config_update")).toBe(false);
    await expectMobileInsetSurface(page, dialog, { requireTopInset: true });
  });

  test("mobile chat dialogs keep inset shells and touch-safe actions", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/test-sess?mode=json");
    await expect(page.getByLabel("输入聊天消息")).toBeVisible();

    await page.getByRole("button", { name: "会话操作" }).click();
    await page.locator('[data-slot="chat-menu-rename"]').click();
    const renameDialog = page.locator('[data-slot="session-rename-dialog"]');
    await expect(renameDialog).toBeVisible();
    await expectMobileInsetSurface(page, renameDialog, { requireTopInset: true });
    await expectTouchTarget(renameDialog.locator('[data-slot="dialog-close"]'));
    await expectTouchTarget(renameDialog.getByRole("button", { name: "取消" }));
    await expectTouchTarget(renameDialog.getByRole("button", { name: "保存" }));
    await renameDialog.locator('[data-slot="dialog-close"]').click();
    await expect(renameDialog).toBeHidden();

    await page.getByRole("button", { name: "会话操作" }).click();
    await expect(page.locator('[data-slot="chat-overflow-menu"]')).toBeVisible();
    await expect(page.locator('[data-slot="chat-menu-voice-pilot-item"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expectTouchTarget(page.locator('[data-slot="input-voice-pilot-button"]'));
  });

  test("mobile landscape settings dialog keeps close control inside the viewport", async ({
    page,
  }) => {
    await page.setViewportSize(MOBILE_VIEWPORTS.landscape);
    await selectFakeProxy(page);

    const settings = page.locator('[data-slot="sidebar-settings-trigger"]');
    await expect(settings).toBeVisible();
    await expectTouchTarget(settings);
    await settings.click();
    const dialog = page.locator('[data-slot="settings-dialog"]');
    const close = dialog.locator('[data-slot="dialog-close"]');
    const body = dialog.locator('[data-slot="settings-dialog-body"]');

    await expect(dialog).toBeVisible();
    await expect(close).toBeVisible();
    await expectTouchTarget(close);
    await expectNoHorizontalDocumentOverflow(page);

    const metrics = await page.evaluate(() => {
      const dialogNode = document.querySelector<HTMLElement>('[data-slot="settings-dialog"]');
      const closeNode = dialogNode?.querySelector<HTMLElement>('[data-slot="dialog-close"]');
      const bodyNode = dialogNode?.querySelector<HTMLElement>('[data-slot="settings-dialog-body"]');
      const dialogRect = dialogNode?.getBoundingClientRect();
      const closeRect = closeNode?.getBoundingClientRect();
      const bodyRect = bodyNode?.getBoundingClientRect();
      return {
        innerHeight: window.innerHeight,
        dialog: dialogRect
          ? { top: dialogRect.top, bottom: dialogRect.bottom, height: dialogRect.height }
          : null,
        close: closeRect
          ? { top: closeRect.top, bottom: closeRect.bottom, height: closeRect.height }
          : null,
        body: bodyRect
          ? { top: bodyRect.top, bottom: bodyRect.bottom, height: bodyRect.height }
          : null,
      };
    });

    expect(metrics.dialog).not.toBeNull();
    expect(metrics.close).not.toBeNull();
    expect(metrics.body).not.toBeNull();
    expect(metrics.dialog?.top ?? -1).toBeGreaterThanOrEqual(-1);
    expect(metrics.dialog?.bottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      metrics.innerHeight + 1,
    );
    expect(metrics.close?.top ?? -1).toBeGreaterThanOrEqual(-1);
    expect(metrics.close?.bottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      metrics.innerHeight + 1,
    );
    expect(metrics.body?.height ?? 0).toBeGreaterThan(80);

    await body.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await expect(close).toBeVisible();
    await expectTouchTarget(close);
  });

  test("direct mobile sessions route without a proxy returns to proxy selection", async ({
    page,
  }) => {
    await page.goto("/#/sessions");

    await expect(page).toHaveURL(/\/#\/?$/);
    await expect(page.locator('[data-slot="proxy-item"]').first()).toBeVisible();
    await expectTouchTarget(page.locator('[data-slot="proxy-item"]').first());
    await expectNoHorizontalDocumentOverflow(page);
  });

  test("direct mobile sessions route with a restorable proxy can return to proxy selection", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem("dev_anywhere_proxyId", "proxy-1");
    });
    await page.goto("/#/sessions");

    await expect(page).toHaveURL(/\/sessions/);
    await expect(page.locator('[data-slot="mobile-brand-hero"]')).toHaveCount(1);
    const switchProxy = page.locator('[data-slot="mobile-switch-proxy"]');
    await expectTouchTarget(switchProxy);

    await switchProxy.click();
    await expect(page).toHaveURL(/\/#\/?$/);
    await expect(page.locator('[data-slot="proxy-item"]').first()).toBeVisible();
    await expectNoHorizontalDocumentOverflow(page);
  });

  test("create session uses a mobile-safe surface and keeps file picker usable", async ({
    page,
  }) => {
    await selectFakeProxy(page);
    const sheet = await openMobileCreateTypeSheet(page);
    await expectMobileInsetSurface(page, sheet);
    await expect(sheet).toBeFocused();
    await expectTouchTarget(sheet.locator('[data-slot="create-agent-session-sheet-item"]'));
    await expectTouchTarget(sheet.locator('[data-slot="create-terminal-session-sheet-item"]'));
    const frontendPreviewItem = sheet.locator('[data-slot="create-frontend-preview-sheet-item"]');
    await expectTouchTarget(frontendPreviewItem);
    await expectTouchTarget(sheet.locator('[data-slot="sheet-close"]'));
    await sheet.locator('[data-slot="create-agent-session-sheet-item"]').click();

    const dialog = page.locator('[data-slot="create-session-dialog"]');
    await expect(dialog).toBeVisible();
    await expectMobileInsetSurface(page, dialog);
    await expect(dialog).toBeFocused();
    await expectTouchTarget(dialog.locator('[data-slot="sheet-close"]'));
    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement;
          if (!active) return "";
          const label =
            active.getAttribute("aria-label") ?? active.getAttribute("aria-labelledby") ?? "";
          return `${active.tagName}:${label}`;
        }),
      )
      .not.toMatch(/^(INPUT|TEXTAREA):/);

    const cwdControl = page.getByLabel("工作目录", { exact: true });
    await expectTouchTarget(cwdControl);
    await expect(cwdControl).toHaveAttribute("data-path-control", "input");
    await expect(dialog.locator('input[type="text"][name="dev-anywhere-session-cwd"]')).toHaveCount(
      1,
    );
    await expectTouchTarget(page.getByRole("combobox", { name: "Agent CLI" }));
    await expectTouchTarget(page.getByLabel("交互方式").getByRole("button", { name: /终端模式/ }));
    const cliPathCard = page.locator('[data-slot="agent-cli-path-card"]');
    const cliPathControl = cliPathCard.getByLabel("CLI 路径", { exact: true });
    await expectTouchTarget(cliPathControl);
    await expect(cliPathCard.getByRole("button", { name: "指定路径" })).toHaveCount(0);
    await expect(cliPathCard.locator('[data-slot="agent-cli-path-actions"]')).toHaveCount(0);
    const compactCliPathCardBox = await cliPathCard.boundingBox();
    expect(compactCliPathCardBox?.height ?? 0).toBeLessThanOrEqual(100);

    await expect(cliPathControl).toHaveAttribute("data-path-control", "input");
    await expect(cliPathCard.locator('input[type="text"]')).toHaveCount(1);
    await expect(cliPathCard.locator('[data-slot="remote-path-browser"]')).toHaveCount(0);
    expect(
      await cliPathCard.evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          backgroundColor: style.backgroundColor,
          borderWidth: style.borderWidth,
          padding: style.padding,
        };
      }),
    ).toEqual({
      backgroundColor: "rgba(0, 0, 0, 0)",
      borderWidth: "0px",
      padding: "0px",
    });
    await cliPathCard.getByRole("button", { name: "浏览CLI 路径", exact: true }).click();
    await expect(cliPathCard.locator('[data-slot="remote-path-browser"]')).toBeVisible();
    await expect
      .poll(async () => {
        const box = await cliPathCard
          .locator('[data-slot="file-path-picker-entries"]')
          .boundingBox();
        return box?.height ?? Number.POSITIVE_INFINITY;
      })
      .toBeLessThanOrEqual(100);
    await expect
      .poll(async () => {
        const messages = await sentFakeRelayMessages(page);
        return messages.some(
          (message) => message.type === "dir_list_request" && message.includeHidden === true,
        );
      })
      .toBe(true);
    await cliPathCard.locator('[data-slot="file-entry"][data-entry-name="README.md"]').click();
    await expect(cliPathControl).toHaveValue("/home/dev/.local/bin/README.md");
    const cliPathActions = cliPathCard.locator('[data-slot="agent-cli-path-actions"]');
    await expect(cliPathActions).toBeVisible();
    await expectTouchTarget(cliPathActions.getByRole("button", { name: "取消" }));
    await expectTouchTarget(cliPathActions.getByRole("button", { name: "保存" }));
    await cliPathActions.getByRole("button", { name: "取消" }).click();
    await expect(cliPathControl).toHaveValue("/home/dev/.local/bin/claude");
    await expect(cliPathActions).toHaveCount(0);

    await dialog.getByRole("button", { name: "浏览工作目录", exact: true }).click();
    const pathPicker = page.locator('[data-slot="file-path-picker"][data-mode="select"]');
    await expect(pathPicker).toBeVisible();
    const pathActions = pathPicker.locator('[data-slot="file-path-picker-actions"]');
    const parentAction = pathActions.locator('[data-slot="file-path-picker-parent"]');
    const createAction = pathActions.locator(
      '[data-slot="file-path-picker-create-directory-toggle"]',
    );
    const selectAction = pathActions.locator('[data-slot="select-current-directory"]');
    await expectTouchTarget(parentAction);
    await expectTouchTarget(createAction);
    await expectTouchTarget(selectAction);
    const actionTops = await Promise.all(
      [parentAction, createAction, selectAction].map(
        async (action) => (await action.boundingBox())!.y,
      ),
    );
    expect(Math.max(...actionTops) - Math.min(...actionTops)).toBeLessThanOrEqual(1);
    await expectNoHorizontalDocumentOverflow(page);

    await expectTouchTarget(pathPicker.locator('[data-slot="file-entry"]').first());
    await pathPicker.locator('[data-slot="file-entry"][data-entry-name="sample-app"]').click();
    await expect(pathPicker.locator('[data-slot="file-path-picker-current-directory"]')).toHaveText(
      "~/sample-app",
    );
    await expect(cwdControl).toHaveValue("/home/dev");
    await parentAction.click();
    await expect(pathPicker.locator('[data-slot="file-path-picker-current-directory"]')).toHaveText(
      "~",
    );
    await pathPicker.locator('[data-slot="file-entry"][data-entry-name="sample-app"]').click();
    await selectAction.click();
    await expect(cwdControl).toHaveValue("/home/dev/sample-app/");
  });

  test("mobile web preview browses alongside an editable path field", async ({ page }) => {
    await selectFakeProxy(page);
    const createSheet = await openMobileCreateTypeSheet(page);
    await createSheet.locator('[data-slot="create-frontend-preview-sheet-item"]').click();
    const typeSheet = page.locator('[data-slot="create-frontend-preview-dialog"]');
    await typeSheet.locator('[data-slot="frontend-preview-web"]').click();

    const previewSheet = page.locator('[data-slot="create-web-preview-dialog"]');
    await expect(previewSheet).toBeVisible();
    await previewSheet.locator('[data-slot="web-preview-source-static"]').click();
    const pathControl = previewSheet.getByLabel("网页位置", { exact: true });
    await expect(pathControl).toHaveAttribute("data-path-control", "input");
    await expect(
      previewSheet.locator('input[type="text"][name="dev-anywhere-preview-static-path"]'),
    ).toHaveCount(1);

    await previewSheet.getByRole("button", { name: "浏览网页位置", exact: true }).click();
    await previewSheet.locator('[data-slot="file-entry"][data-entry-name="sample-app"]').click();
    await previewSheet.locator('[data-slot="select-current-directory"]').click();

    await expect(pathControl).toHaveValue("/home/dev/sample-app/");
    await expect(
      previewSheet.locator('[data-slot="web-preview-static-inspection"]'),
    ).toHaveAttribute("data-status", "ready");
  });

  test("long device names stay inside the mobile preview sheet", async ({ page }) => {
    await selectFakeProxy(page);
    const createSheet = await openMobileCreateTypeSheet(page);
    await createSheet.locator('[data-slot="create-frontend-preview-sheet-item"]').click();

    const typeSheet = page.locator('[data-slot="create-frontend-preview-dialog"]');
    await expect(typeSheet).toBeVisible();
    await typeSheet.locator('[data-slot="frontend-preview-ios"]').click();

    const deviceSheet = page.locator('[data-slot="create-device-preview-dialog"]');
    const targets = deviceSheet.locator('[data-slot="device-preview-target"]');
    await expect(targets).toHaveCount(2);
    await expectMobileInsetSurface(page, deviceSheet);

    const layout = await deviceSheet.evaluate((surface) => {
      const surfaceRect = surface.getBoundingClientRect();
      const targetRects = Array.from(
        surface.querySelectorAll<HTMLElement>('[data-slot="device-preview-target"]'),
        (target) => {
          const rect = target.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        },
      );
      return {
        clientWidth: surface.clientWidth,
        scrollWidth: surface.scrollWidth,
        surfaceLeft: surfaceRect.left,
        surfaceRight: surfaceRect.right,
        targetRects,
      };
    });

    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
    for (const targetRect of layout.targetRects) {
      expect(targetRect.left).toBeGreaterThanOrEqual(layout.surfaceLeft);
      expect(targetRect.right).toBeLessThanOrEqual(layout.surfaceRight);
    }
    await expectNoHorizontalDocumentOverflow(page);
  });

  test("mobile create type sheet can start a pure terminal session", async ({ page }) => {
    await selectFakeProxy(page);
    const sheet = await openMobileCreateTypeSheet(page);

    await expect(sheet.getByRole("heading", { name: "新建" })).toBeVisible();
    await expectMobileInsetSurface(page, sheet);
    await expectTouchTarget(sheet.locator('[data-slot="create-agent-session-sheet-item"]'));
    await expectTouchTarget(sheet.locator('[data-slot="create-terminal-session-sheet-item"]'));
    await expectTouchTarget(sheet.locator('[data-slot="sheet-close"]'));
    await expect
      .poll(() =>
        sheet.evaluate((node) => {
          const color = getComputedStyle(node).backgroundColor.replace(/\s+/g, "");
          return color !== "rgb(255,255,255)" && color !== "rgba(0,0,0,0)";
        }),
      )
      .toBe(true);
    await expect
      .poll(() =>
        page.locator('[data-slot="sheet-overlay"]').evaluate((node) => {
          const color = getComputedStyle(node).backgroundColor;
          const slashAlpha = color.match(/\/\s*([0-9.]+)\s*\)/);
          if (slashAlpha) return Number.parseFloat(slashAlpha[1]);
          const match = color.match(/rgba?\(([^)]+)\)/);
          if (!match) return -1;
          const parts = match[1].split(",").map((part) => Number.parseFloat(part.trim()));
          return parts.length >= 4 ? (parts[3] ?? 1) : 1;
        }),
      )
      .toBeGreaterThan(0);
    await expect
      .poll(() =>
        page.locator('[data-slot="sheet-overlay"]').evaluate((node) => {
          const color = getComputedStyle(node).backgroundColor;
          const slashAlpha = color.match(/\/\s*([0-9.]+)\s*\)/);
          if (slashAlpha) return Number.parseFloat(slashAlpha[1]);
          const match = color.match(/rgba?\(([^)]+)\)/);
          if (!match) return 1;
          const parts = match[1].split(",").map((part) => Number.parseFloat(part.trim()));
          return parts.length >= 4 ? (parts[3] ?? 1) : 1;
        }),
      )
      .toBeLessThanOrEqual(0.2);

    await sheet.locator('[data-slot="create-terminal-session-sheet-item"]').click();

    await expect(page).toHaveURL(/\/chat\/created-terminal-\d+\?mode=pty/);
    await expect(page.locator('[data-slot="chat-session-title"]')).toContainText("~/workspace");
    await expect(page.locator('[data-slot="pty-terminal"]')).toBeVisible();
    await expect(page.locator('[data-slot="status-line"]')).toHaveCount(0);
    await expectNoHorizontalDocumentOverflow(page);

    const terminalCreate = (await sentFakeRelayMessages(page)).find(
      (msg) => msg.type === "session_create" && msg.kind === "terminal",
    );
    expect(terminalCreate).toMatchObject({ kind: "terminal", mode: "pty" });
  });

  test("restore session uses a mobile-safe sheet", async ({ page }) => {
    await selectFakeProxy(page);
    const longTitle =
      "This is an automated dev-anywhere restore-session title long enough to stress the mobile sheet bounds";
    await page.evaluate((title) => {
      window.__ccTest?.session.setHistorySessions([
        {
          id: "hist-mobile-restore-sheet",
          title,
          projectDir: "/home/dev/projects/sample-app",
          updatedAt: Date.now() - 1_000,
          provider: "claude",
          preferredMode: "pty",
        },
      ]);
    }, longTitle);

    await page.locator('[data-slot="history-section-header"]:visible').click();
    await page
      .locator('[data-slot="history-group-header"]:visible')
      .filter({ hasText: "sample-app" })
      .click();
    const row = page.locator(
      '[data-slot="history-row"][data-session-id="hist-mobile-restore-sheet"]:visible',
    );
    await expect(row).toBeVisible();
    await row.locator('button[aria-label^="恢复会话"]').click();

    const sheet = page.locator('[data-slot="history-restore-dialog"]');
    const footer = page.locator('[data-slot="history-restore-footer"]');
    await expect(sheet).toBeVisible();
    await expect(footer).toBeVisible();
    await expectMobileInsetSurface(page, sheet);
    await expectTouchTarget(sheet.locator('[data-slot="sheet-close"]'));
    await expectTouchTarget(footer.getByRole("button", { name: "恢复" }));
    await expectTouchTarget(footer.getByRole("button", { name: "取消" }));

    await expect
      .poll(async () =>
        sheet.evaluate((node) => {
          const sheetRect = node.getBoundingClientRect();
          const footerRect = node
            .querySelector<HTMLElement>('[data-slot="history-restore-footer"]')
            ?.getBoundingClientRect();
          const overflow = Array.from(
            node.querySelectorAll<HTMLElement>('[role="radio"], [data-slot="sheet-description"]'),
          ).filter((element) => {
            const rect = element.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) return false;
            return rect.left < sheetRect.left - 1 || rect.right > sheetRect.right + 1;
          });
          return (
            sheetRect.top >= -1 &&
            sheetRect.bottom <= window.innerHeight + 1 &&
            (footerRect?.bottom ?? 0) <= window.innerHeight + 1 &&
            overflow.length === 0
          );
        }),
      )
      .toBe(true);
  });

  test("app shell follows expanded visual viewport when browser chrome moves", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/json-sess?mode=json");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const body = getComputedStyle(document.body);
          const root = getComputedStyle(document.querySelector("#root") as HTMLElement);
          return {
            bodyOverflow: body.overflow,
            rootOverflow: root.overflow,
          };
        }),
      )
      .toEqual({ bodyOverflow: "hidden", rootOverflow: "hidden" });
    const baseline = await page.locator('[data-slot="app-shell"]').evaluate((node) => {
      return node.getBoundingClientRect().height;
    });

    await page.evaluate(() =>
      window.__devAnywhereSetVisualViewport?.({
        height: window.innerHeight + 72,
        offsetTop: 0,
      }),
    );

    await expect
      .poll(() =>
        page.locator('[data-slot="app-shell"]').evaluate((node) => {
          return node.getBoundingClientRect().height;
        }),
      )
      .toBeGreaterThanOrEqual(baseline + 70);
  });

  test("standalone tablet shell includes the layout viewport safe-area canvas", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "standalone", {
        configurable: true,
        value: true,
      });
    });
    await gotoWithFakeProxy(page, "/#/chat/json-sess?mode=json");

    const shell = page.locator('[data-slot="app-shell"]');
    await expect(shell).toHaveAttribute("data-standalone-display", "true");
    await expect
      .poll(() =>
        shell.evaluate((node) => {
          return getComputedStyle(node).getPropertyValue("--dev-app-shell-height").trim();
        }),
      )
      .toContain("100vh");
  });

  test("json input survives visual viewport keyboard changes", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/json-sess?mode=json");
    const input = page.getByLabel("输入聊天消息");
    await input.click();

    await page.evaluate(() =>
      window.__devAnywhereSetVisualViewport?.({
        height: Math.floor(window.innerHeight * 0.55),
        offsetTop: 0,
      }),
    );

    const root = page.locator("[data-keyboard-offset]").first();
    await expect(root).toHaveAttribute("data-keyboard-offset", /[1-9]\d*/);
    await expect(root).toHaveAttribute("data-keyboard-layout-inset", /[1-9]\d*/);
    // BackToBottom 在 visible=false 时用 inert 隔离交互 + AT (替代 aria-hidden +
    // tabIndex, 后者不阻止 retain focus 会触发浏览器警告)。inert 是 IDL boolean
    // property, attribute 序列化是 ""; 用 JS property 断言更稳。
    await expect(page.locator('[data-slot="back-to-bottom"]')).toHaveJSProperty("inert", true);
    await expect
      .poll(() => listIsPinnedToBottom(page.locator('[data-slot="message-list"]')))
      .toBe(true);
    await expectNoHorizontalDocumentOverflow(page);

    await input.fill("/");
    await expect(page.locator('[data-slot="slash-command-picker"]')).toBeVisible();
    await expectTouchTarget(
      page.locator('[data-slot="slash-command-picker"] [data-slot="command-item"]').first(),
    );

    await input.fill("@");
    await expect(page.locator('[data-slot="file-path-picker"][data-mode="insert"]')).toBeVisible();
    await expectTouchTarget(page.locator('[data-slot="file-entry"]').first());
  });

  test("json input on touch tablet stays above an overlay keyboard without document overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "standalone", {
        configurable: true,
        value: true,
      });
      Object.defineProperty(navigator, "maxTouchPoints", {
        configurable: true,
        value: 5,
      });
    });
    await gotoWithFakeProxy(page, "/#/chat/json-sess?mode=json");
    const input = page.getByLabel("输入聊天消息");
    await input.click();

    await page.evaluate(() =>
      window.__devAnywhereSetVisualViewport?.({
        height: Math.floor(window.innerHeight * 0.55),
        offsetTop: 0,
      }),
    );

    const root = page.locator("[data-keyboard-offset]").first();
    await expect(root).toHaveAttribute("data-keyboard-offset", /[1-9]\d*/);
    await expect
      .poll(() =>
        root.evaluate((node) => {
          const offset = Number(node.getAttribute("data-keyboard-offset"));
          const inset = Number(node.getAttribute("data-keyboard-layout-inset"));
          const padding = Number.parseFloat(getComputedStyle(node).paddingBottom);
          return offset > 0 && inset === offset && padding === inset;
        }),
      )
      .toBe(true);
    const inputCard = page.locator('[data-slot="input-card"]');
    await expect
      .poll(() =>
        inputCard.evaluate((node) => {
          const cardBottom = node.getBoundingClientRect().bottom;
          const visualBottom =
            (window.visualViewport?.offsetTop ?? 0) +
            (window.visualViewport?.height ?? window.innerHeight);
          const gap = visualBottom - cardBottom;
          return gap >= 0 && gap <= 20;
        }),
      )
      .toBe(true);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.body.scrollHeight <= window.innerHeight &&
            document.documentElement.scrollHeight <= window.innerHeight,
        ),
      )
      .toBe(true);
    await expectNoHorizontalDocumentOverflow(page);
  });

  test("browser chrome viewport changes do not create fake keyboard padding", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/json-sess?mode=json");
    const input = page.getByLabel("输入聊天消息");
    await input.click();

    await page.evaluate(() =>
      window.__devAnywhereSetVisualViewport?.({
        height: Math.floor(window.innerHeight * 0.86),
        offsetTop: 0,
      }),
    );

    const root = page.locator("[data-keyboard-offset]").first();
    await expect(root).toHaveAttribute("data-keyboard-offset", "0");
    await expectNoHorizontalDocumentOverflow(page);
  });

  test("json history pages load on upward scroll in mobile chat", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/hist-sess?mode=json");

    const list = page.locator('[data-slot="message-list"]');
    await expect(list).toBeVisible();
    await expect(page.getByText("移动端历史问题：请检查 JSON 渲染。")).toBeVisible();
    await expect(page.getByText("移动端历史回复：历史消息已经加载。")).toBeVisible();
    await expect(page.getByText("更早历史 01")).toHaveCount(0);
    await expectNoHorizontalDocumentOverflow(page);

    await list.evaluate((node) => {
      for (let i = 0; i < 3; i += 1) {
        node.scrollTop = 0;
        node.dispatchEvent(new Event("scroll", { bubbles: true }));
      }
    });
    await expect
      .poll(
        async () =>
          (await sentFakeRelayMessages(page)).filter(
            (msg) => msg.type === "session_messages_request" && msg.sessionId === "hist-sess",
          ).length,
      )
      .toBeGreaterThanOrEqual(2);

    await list.evaluate((node) => {
      node.scrollTop = 0;
      node.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await expect(page.getByText("更早历史 01")).toBeVisible();
    await expect(page.locator('[data-slot="history-scrollback-status"]')).toContainText(
      "已到最早记录",
    );
    await expectNoHorizontalDocumentOverflow(page);

    const historyRequests = (await sentFakeRelayMessages(page)).filter(
      (msg) => msg.type === "session_messages_request" && msg.sessionId === "hist-sess",
    );
    expect(historyRequests[0]).toMatchObject({ limit: 50 });
    expect(historyRequests.filter((msg) => msg.before === "hist-before-13")).toHaveLength(1);
    expect(historyRequests[1]).toMatchObject({ before: "hist-before-13", limit: 50 });
  });

  test("json scroll trace records upward history scroll diagnostics", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("dev_anywhere_json_scroll_trace", "1");
    });
    await gotoWithFakeProxy(page, "/#/chat/hist-sess?mode=json");

    const list = page.locator('[data-slot="message-list"]');
    await expect(list).toBeVisible();
    await expect(page.locator('[data-slot="json-scroll-trace-copy"]')).toBeVisible();

    await list.evaluate((node) => {
      node.scrollTop = 0;
      node.dispatchEvent(new Event("scroll", { bubbles: true }));
    });

    await expect
      .poll(() =>
        page.evaluate(() => {
          const trace =
            (
              window as Window & {
                __devAnywhereJsonScrollTrace?: Array<{ event?: string }>;
              }
            ).__devAnywhereJsonScrollTrace ?? [];
          return trace.some(
            (entry) => entry.event === "scroll" || entry.event === "scroll:top-threshold",
          );
        }),
      )
      .toBeTruthy();
  });

  test("json upward scroll keeps virtual height stable for short mobile messages", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem("dev_anywhere_json_scroll_trace", "1");
    });
    await gotoWithFakeProxy(page, "/#/chat/fo-sess?mode=json");

    await page.evaluate(() => {
      const hooks = window.__ccTest;
      if (!hooks) throw new Error("window.__ccTest 未安装");
      const sid = "fo-sess";
      for (let i = 0; i < 70; i += 1) {
        hooks.chat.addUserMessage(sid, {
          id: `mobile-jitter-u-${i}`,
          role: "user",
          text: `短消息 ${i}`,
          isPartial: false,
          timestamp: Date.now() + i,
          toolCalls: [],
        });
        hooks.chat.appendAssistantText(sid, `收到 ${i}`);
        hooks.chat.markTurnComplete(sid);
      }
    });

    const list = page.locator('[data-slot="message-list"]');
    await expect(list).toBeVisible();
    await expect
      .poll(() =>
        list.evaluate((node) => {
          const el = node as HTMLElement;
          return el.scrollHeight > el.clientHeight;
        }),
      )
      .toBe(true);
    await list.evaluate((node) => {
      const el = node as HTMLElement;
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await expect
      .poll(() =>
        list.evaluate((node) => {
          const el = node as HTMLElement;
          return el.scrollHeight - (el.scrollTop + el.clientHeight);
        }),
      )
      .toBeLessThanOrEqual(8);

    const box = await list.boundingBox();
    expect(box).not.toBeNull();
    const scrollTraceCountBeforeWheel = await page.evaluate(() => {
      const trace =
        (
          window as Window & {
            __devAnywhereJsonScrollTrace?: Array<{ event?: string }>;
          }
        ).__devAnywhereJsonScrollTrace ?? [];
      return trace.filter((entry) => entry.event === "scroll").length;
    });
    await page.mouse.move((box?.x ?? 0) + (box?.width ?? 0) / 2, (box?.y ?? 0) + 40);
    for (let i = 0; i < 10; i += 1) {
      await page.mouse.wheel(0, -260);
      await waitForAnimationFrames(page, 1);
    }
    await expect
      .poll(() =>
        page.evaluate(() => {
          const trace =
            (
              window as Window & {
                __devAnywhereJsonScrollTrace?: Array<{ event?: string }>;
              }
            ).__devAnywhereJsonScrollTrace ?? [];
          return trace.filter((entry) => entry.event === "scroll").length;
        }),
      )
      .toBeGreaterThan(scrollTraceCountBeforeWheel);

    const totalSizeRange = await page.evaluate(() => {
      const trace =
        (
          window as Window & {
            __devAnywhereJsonScrollTrace?: Array<{ event?: string; totalSize?: number }>;
          }
        ).__devAnywhereJsonScrollTrace ?? [];
      const scrollTotals = trace
        .filter((entry) => entry.event === "scroll" && typeof entry.totalSize === "number")
        .map((entry) => entry.totalSize as number);
      return Math.max(...scrollTotals) - Math.min(...scrollTotals);
    });

    expect(totalSizeRange).toBeLessThan(180);
  });

  test("json send renders one user bubble and the assistant reply on mobile", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/test-sess?mode=json");

    const input = page.getByLabel("输入聊天消息");
    await input.fill("移动端发送冒烟");
    const send = page.locator('[data-slot="send-button"][data-variant="send"]');
    await expectTouchTarget(send);
    await send.click();

    const userBubbles = page.locator('[data-slot="message-bubble"][data-role="user"]', {
      hasText: "移动端发送冒烟",
    });
    await expect(userBubbles).toHaveCount(1);
    await expect(
      page.locator('[data-slot="message-bubble"][data-role="assistant"]', { hasText: "收到。" }),
    ).toHaveCount(1);
    const inputCard = page.locator('[data-slot="input-card"]');
    const assistantRow = page
      .locator('[data-slot="message-bubble"][data-role="assistant"]', { hasText: "收到。" })
      .locator('[data-slot="message-row"]');
    const userRow = userBubbles.locator('[data-slot="message-row"]');
    const [inputBox, assistantRowBox, userRowBox] = await Promise.all([
      inputCard.boundingBox(),
      assistantRow.boundingBox(),
      userRow.boundingBox(),
    ]);
    expect(inputBox).not.toBeNull();
    expect(assistantRowBox).not.toBeNull();
    expect(userRowBox).not.toBeNull();
    expect(Math.abs((assistantRowBox?.x ?? 0) - (inputBox?.x ?? 0))).toBeLessThanOrEqual(1);
    expect(
      Math.abs(
        (userRowBox?.x ?? 0) +
          (userRowBox?.width ?? 0) -
          ((inputBox?.x ?? 0) + (inputBox?.width ?? 0)),
      ),
    ).toBeLessThanOrEqual(1);
    await expectNoHorizontalDocumentOverflow(page);

    const sent = await sentFakeRelayMessages(page);
    const userInput = sent.find((msg) => msg.type === "user_input");
    expect(userInput).toBeTruthy();
    expect((userInput?.payload as { messageId?: string } | undefined)?.messageId).toMatch(
      /^test-sess-user-/,
    );
  });

  test("json chat font size controls both bubbles and the input field", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/hist-sess?mode=json");

    const input = page.getByLabel("输入聊天消息");
    const bubbleContent = page.locator('[data-slot="message-bubble"] [style*="font-size"]').first();
    await expect(bubbleContent).toBeVisible();

    const readFontSize = (locator: typeof input) =>
      locator.evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
    const inputBefore = await readFontSize(input);
    const bubbleBefore = await readFontSize(bubbleContent);
    expect(inputBefore).toBeGreaterThanOrEqual(16);
    expect(bubbleBefore).toBe(inputBefore);

    await page.locator('[data-slot="chat-overflow-trigger"]').click();
    await expect(page.getByText("字号")).toBeVisible();
    await expect(page.getByText("聊天字号")).toHaveCount(0);
    await expect(page.getByText("终端字号")).toHaveCount(0);
    const largerFont = page.locator('[data-slot="chat-menu-font-larger"]');
    await expect(largerFont).toBeVisible();
    await largerFont.click();

    await expect.poll(() => readFontSize(bubbleContent)).toBe(bubbleBefore + 1);
    await expect.poll(() => readFontSize(input)).toBe(inputBefore + 1);
  });

  test("approval card is touch-safe and can deny from mobile", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/json-sess?mode=json");

    const card = page.locator('[data-slot="tool-approval-card"][data-status="pending"]');
    await expect(card).toBeVisible();
    await expectNoHorizontalDocumentOverflow(page);
    await expectTouchTarget(card.locator("button[aria-expanded]"));
    await expectTouchTarget(card.getByRole("button", { name: "始终允许", exact: true }));
    await expectTouchTarget(card.getByRole("button", { name: "拒绝", exact: true }));
    await expectTouchTarget(card.getByRole("button", { name: "允许", exact: true }));

    await card.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await sentFakeRelayMessages(page)).filter((msg) => msg.type === "tool_deny").length,
      )
      .toBeGreaterThanOrEqual(1);
  });

  test("pty terminal is visible and orientation-safe", async ({ page }) => {
    await gotoWithFakeProxy(page, "/#/chat/claude-pty?mode=pty");
    await expect(page.locator('[data-slot="chat-pty-view"]')).toBeVisible();
    await expect(page.locator('[data-slot="pty-host"] .xterm')).toBeVisible();
    await expectNoHorizontalDocumentOverflow(page);

    const terminalBox = await page.locator('[data-slot="pty-terminal"]').boundingBox();
    expect(terminalBox?.height ?? 0).toBeGreaterThan(180);
    const hostBox = await page.locator('[data-slot="pty-host"]').boundingBox();
    expect(hostBox?.width ?? 0).toBeGreaterThan(300);

    await page.locator('[data-slot="chat-overflow-trigger"]').click();
    await expect(page.locator('[data-slot="chat-menu-font-control"]')).toBeVisible();
    await expectNoHorizontalDocumentOverflow(page);
    await page.keyboard.press("Escape");

    await page.setViewportSize(MOBILE_VIEWPORTS.landscape);
    await expect(page.locator('[data-slot="chat-pty-view"]')).toBeVisible();
    await expect(page.locator('[data-slot="pty-host"] .xterm')).toBeVisible();
    await expectNoHorizontalDocumentOverflow(page);
  });

  test("pty terminal keeps its terminal theme when the app is in light mode", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("dev_anywhere_theme", "light");
    });
    await gotoWithFakeProxy(page, "/#/chat/claude-pty?mode=pty");
    await expect(page.locator('[data-slot="pty-host"] .xterm')).toBeVisible();

    await expect
      .poll(() =>
        page.evaluate(() => {
          return window.__ccTestPtyTerminals?.get("claude-pty")?.options.theme?.background;
        }),
      )
      .toBe("#1E1E1E");
    await expect
      .poll(() =>
        page.locator('[data-slot="pty-terminal"]').evaluate((node) => {
          return getComputedStyle(node).backgroundColor;
        }),
      )
      .toBe("rgb(30, 30, 30)");
    await expect
      .poll(() =>
        page.locator('[data-slot="pty-host"] .xterm-viewport').evaluate((node) => {
          return getComputedStyle(node).backgroundColor;
        }),
      )
      .toBe("rgb(30, 30, 30)");
  });
});

test.describe("desktop frontend preview menu", () => {
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false });

  test.beforeEach(async ({ page }) => {
    await installFakeRelay(page);
  });

  test("frontend preview item stays inside the menu without an info tooltip", async ({ page }) => {
    await selectFakeProxy(page);
    await page.locator('[data-slot="create-session-trigger"]:visible').click();
    const menu = page.locator('[data-slot="create-session-type-menu"]');
    const item = menu.locator('[data-slot="create-frontend-preview-item"]');
    await expect(item).toBeVisible();
    await expect(page.locator('[data-slot="web-preview-info-trigger"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="web-preview-info-tooltip"]')).toHaveCount(0);

    const [menuBox, itemBox] = await Promise.all([menu.boundingBox(), item.boundingBox()]);
    expect(menuBox).not.toBeNull();
    expect(itemBox).not.toBeNull();
    expect(itemBox!.x).toBeGreaterThanOrEqual(menuBox!.x);
    expect(itemBox!.x + itemBox!.width).toBeLessThanOrEqual(menuBox!.x + menuBox!.width + 0.5);
  });

  test("desktop web preview keeps an editable path input", async ({ page }) => {
    await selectFakeProxy(page);
    await page.locator('[data-slot="create-session-trigger"]:visible').click();
    await page.locator('[data-slot="create-frontend-preview-item"]').click();
    const chooser = page.locator('[data-slot="create-frontend-preview-dialog"]');
    await chooser.locator('[data-slot="frontend-preview-web"]').click();

    const dialog = page.locator('[data-slot="create-web-preview-dialog"]');
    await expect(dialog).toBeVisible();
    await dialog.locator('[data-slot="web-preview-source-static"]').click();
    const pathInput = dialog.getByLabel("网页位置", { exact: true });
    await expect(pathInput).toHaveAttribute("data-path-control", "input");
    await expect(pathInput).toHaveAttribute("type", "text");
    await pathInput.fill("/home/dev/sample-app/");

    await expect(pathInput).toHaveValue("/home/dev/sample-app/");
    await expect(dialog.locator('[data-slot="web-preview-static-inspection"]')).toHaveAttribute(
      "data-status",
      "ready",
    );
  });
});

async function listIsPinnedToBottom(list: Locator): Promise<boolean> {
  return list.evaluate((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 8);
}
