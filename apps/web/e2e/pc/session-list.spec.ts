import { test, expect } from "@playwright/test";
import {
  BASE_URL,
  installFakeRelay,
  openCreateAgentSessionDialog,
  selectFakeProxy,
  sentFakeRelayMessages,
} from "../helpers";
import { RELAY_CONTROL_PROTOCOL_VERSION } from "@dev-anywhere/shared";
import webPackage from "../../package.json" with { type: "json" };

const WEB_VERSION = webPackage.version;

test.describe("Session history initial loading", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("keeps active sessions usable while delayed history loads", async ({ page }) => {
    await installFakeRelay(page);
    await page.goto(`${BASE_URL}/#/`);
    await page.locator('[data-slot="proxy-switcher-trigger"]').click();
    await page.evaluate(() => window.__devAnywhereE2E?.setSessionHistoryDelay(1_200));
    await page.locator('[data-slot="proxy-item"][data-proxy-id="proxy-1"]:visible').last().click();

    await expect(page.locator('[data-slot="session-row"]:visible').first()).toBeVisible();
    await expect(page.locator('[data-slot="history-loading"]:visible')).toContainText(
      "正在加载会话记录",
    );
    await expect(page.locator('[data-slot="history-empty"]:visible')).toHaveCount(0);
    const refresh = page.locator('[data-slot="history-refresh"]:visible');
    await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveAttribute("aria-busy", "true");

    await expect(page.locator('[data-slot="history-loading"]:visible')).toHaveCount(0, {
      timeout: 5_000,
    });
    await expect(refresh).toBeEnabled();
    await expect(refresh).toHaveAttribute("aria-busy", "false");
    await expect(page.locator('[data-slot="history-section-header"]:visible')).toContainText("· 2");
  });
});

test.describe("CreateSessionDialog — 字段校验", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test.beforeEach(async ({ page }) => {
    await installFakeRelay(page);
    await selectFakeProxy(page);
  });

  test("新建会话弹窗内容不会被长 CLI 路径撑出边框", async ({ page }) => {
    await openCreateAgentSessionDialog(page);

    const dialog = page.locator('[data-slot="create-session-dialog"]');
    const form = page.locator('[data-slot="create-session-form"]');
    await expect(dialog).toBeVisible();
    const cliPathInput = dialog.getByLabel("CLI 路径", { exact: true });
    await expect(cliPathInput).toHaveValue("/home/dev/.local/bin/claude");

    async function expectFormContained() {
      const overflowing = await form.evaluate((formNode) => {
        const dialogNode = formNode.closest('[data-slot="create-session-dialog"]');
        if (!dialogNode) return ["missing dialog"];
        const dialogRect = dialogNode.getBoundingClientRect();
        return Array.from(formNode.querySelectorAll("*"))
          .filter((element) => {
            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            if (style.display === "none" || style.visibility === "hidden") return false;
            if (rect.width === 0 || rect.height === 0) return false;
            return rect.left < dialogRect.left - 1 || rect.right > dialogRect.right + 1;
          })
          .map((element) => {
            const rect = element.getBoundingClientRect();
            return `${element.tagName.toLowerCase()} ${Math.round(rect.left)}-${Math.round(rect.right)}`;
          });
      });

      expect(overflowing).toEqual([]);
    }

    await expectFormContained();
    await expect(dialog.getByRole("button", { name: "指定路径" })).toHaveCount(0);
    await expect(dialog.locator('[data-slot="agent-cli-path-actions"]')).toHaveCount(0);
    await cliPathInput.fill(
      "/very/very/very/long/agent/cli/path/that/must/stay/inside/the/create/session/dialog/claude",
    );
    await expect(dialog.locator('[data-slot="agent-cli-path-actions"]')).toBeVisible();
    await cliPathInput.press("Escape");
    await expectFormContained();
  });

  test("桌面端保留可编辑的工作目录和 CLI 路径输入", async ({ page }) => {
    const dialog = await openCreateAgentSessionDialog(page);
    const cwdInput = dialog.getByLabel("工作目录", { exact: true });

    await expect(cwdInput).toHaveAttribute("data-path-control", "input");
    await expect(cwdInput).toHaveAttribute("type", "text");
    await cwdInput.fill("/home/dev/projects/");
    const pathPicker = dialog.locator('[data-slot="file-path-picker"]');
    await expect(pathPicker).toBeVisible();
    const currentPath = pathPicker.locator('[data-slot="file-path-picker-current-directory"]');
    await expect(cwdInput).toHaveValue("/home/dev/projects/");
    await expect(currentPath).toHaveText("~/projects");
    await expect(currentPath).toHaveAttribute("title", "/home/dev/projects");
    const actions = pathPicker.locator('[data-slot="file-path-picker-actions"]');
    const parentAction = actions.locator('[data-slot="file-path-picker-parent"]');
    const [labelBox, pathBox, actionsBox, parentBox, locationsBox] = await pathPicker.evaluate(
      (node) =>
        [
          '[data-slot="file-path-picker-title"]',
          '[data-slot="file-path-picker-current-directory"]',
          '[data-slot="file-path-picker-actions"]',
          '[data-slot="file-path-picker-parent"]',
          '[data-slot="file-path-picker-actions"] button[aria-pressed]',
        ].map((selector) => node.querySelector(selector)?.getBoundingClientRect().toJSON()),
    );
    expect(labelBox).not.toBeNull();
    expect(pathBox).not.toBeNull();
    expect(actionsBox).not.toBeNull();
    expect(parentBox).not.toBeNull();
    expect(locationsBox).not.toBeNull();
    expect(Math.abs(pathBox!.x - locationsBox!.x)).toBeLessThanOrEqual(1);
    expect(parentBox!.x).toBeGreaterThan(locationsBox!.x + locationsBox!.width);
    expect(pathBox!.y - (labelBox!.y + labelBox!.height)).toBeGreaterThan(
      actionsBox!.y - (pathBox!.y + pathBox!.height),
    );
    const actionVisuals = await Promise.all(
      [
        parentAction,
        actions.locator('[data-slot="file-path-picker-create-directory-toggle"]'),
        actions.locator('[data-slot="select-current-directory"]'),
      ].map((action) =>
        action.evaluate((node) => {
          const reference = document.createElement("span");
          reference.className = "text-primary";
          document.body.append(reference);
          const primaryColor = getComputedStyle(reference).color;
          reference.remove();
          const style = getComputedStyle(node);
          return {
            backgroundColor: style.backgroundColor,
            borderWidth: style.borderWidth,
            boxShadow: style.boxShadow,
            color: style.color,
            primaryColor,
          };
        }),
      ),
    );
    expect(actionVisuals).toEqual(
      Array.from({ length: 3 }, () => ({
        backgroundColor: "rgba(0, 0, 0, 0)",
        borderWidth: "0px",
        boxShadow: "none",
        color: actionVisuals[0].primaryColor,
        primaryColor: actionVisuals[0].primaryColor,
      })),
    );

    await pathPicker.locator('[data-slot="file-entry"][data-entry-name="src"]').click();
    await expect(cwdInput).toHaveValue("/home/dev/projects/");
    await expect(currentPath).toHaveText("~/projects/src");
    await expect(currentPath).toHaveAttribute("title", "/home/dev/projects/src");
    await pathPicker.locator('[data-slot="select-current-directory"]').click();
    await expect(cwdInput).toHaveValue("/home/dev/projects/src/");

    const cliPathInput = dialog.getByLabel("CLI 路径", { exact: true });
    await expect(cliPathInput).toHaveAttribute("data-path-control", "input");
    await expect(cliPathInput).toHaveValue("/home/dev/.local/bin/claude");
    await expect(dialog.getByRole("button", { name: "指定路径" })).toHaveCount(0);
    const cliPathActions = dialog.locator('[data-slot="agent-cli-path-actions"]');
    await expect(cliPathActions).toHaveCount(0);
    await cliPathInput.fill("/opt/homebrew/bin/claude");
    await expect(cliPathInput).toHaveValue("/opt/homebrew/bin/claude");
    await expect(cliPathActions).toBeVisible();
    await expect(dialog.getByRole("button", { name: "创建" })).toBeDisabled();
    await expect
      .poll(async () => {
        const messages = await sentFakeRelayMessages(page);
        return messages.some(
          (message) => message.type === "dir_list_request" && message.includeHidden === true,
        );
      })
      .toBe(true);
    await cliPathActions.getByRole("button", { name: "取消" }).click();
    await expect(cliPathInput).toHaveValue("/home/dev/.local/bin/claude");
    await expect(cliPathActions).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "创建" })).toBeEnabled();
  });

  test("桌面底部终端按钮可以创建纯终端", async ({ page }) => {
    const sidebar = page.locator('[data-slot="sidebar-session-list"]');
    const activeHeading = sidebar.locator('[data-slot="active-section-header"]');
    const terminalSection = sidebar.getByRole("region", { name: "终端", exact: true });
    await expect(
      sidebar.locator('[data-slot="session-row"][data-session-id="codex-pty"]'),
    ).toBeVisible();
    const activeLabel = await activeHeading.innerText();
    await expect(terminalSection).toHaveCount(0);
    await expect(page.locator('[data-slot="create-session-split-trigger"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="create-session-type-menu"]')).toHaveCount(0);
    await page.locator('[data-slot="create-session-trigger"]:visible').click();
    await page.locator('[data-slot="create-terminal-session-item"]').click();

    await expect(page).toHaveURL(/\/chat\/created-terminal-\d+\?mode=pty/);
    await expect(page.locator('[data-slot="chat-session-title"]')).toContainText("~/workspace");
    await expect(page.locator('[data-slot="pty-terminal"]')).toBeVisible();
    await expect(page.locator('[data-slot="status-line"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="create-session-trigger"]:visible')).not.toBeFocused();

    await expect(activeHeading).toHaveText(activeLabel, { useInnerText: true });
    await expect(terminalSection.getByRole("heading", { level: 3 })).toHaveText(/终端\s*· 1/);
    const row = terminalSection
      .locator('[data-slot="session-row"]')
      .filter({ hasText: "~/workspace" });
    await expect(row.locator('[data-slot="session-mode-icon"][data-mode="pty"]')).toBeVisible();
    await expect(row.getByRole("status")).toHaveCount(0);
    await expect(row).not.toContainText(/运行中|工作中|空闲|已断开|已终止/);
    await expect(row).toContainText("终端");
    await expect(row).toContainText("刚刚");
    await expect(row.locator('span[aria-hidden="true"]').filter({ hasText: /^·$/ })).toHaveCount(0);

    const terminalHeading = terminalSection.getByRole("button", { name: /终端\s*· 1/ });
    await expect(terminalHeading).toHaveAttribute("aria-expanded", "true");
    await terminalHeading.click();
    await expect(row).toBeHidden();
    await expect(page.locator('[data-slot="pty-terminal"]')).toBeVisible();
    await terminalHeading.click();
    await expect(row).toBeVisible();
  });

  test("桌面会话分区可独立折叠，刷新全部会话时保留展开状态", async ({ page }) => {
    const sidebar = page.locator('[data-slot="sidebar-session-list"]');
    const active = sidebar.locator('[data-slot="active-section-header"]');
    const history = sidebar.locator('[data-slot="history-section-header"]');
    const activeRow = sidebar.locator('[data-slot="session-row"]').first();
    const refresh = sidebar.getByRole("button", { name: "刷新全部会话" });

    await expect(active).toHaveAttribute("aria-expanded", "true");
    await expect(history).toHaveAttribute("aria-expanded", "false");
    expect((await active.boundingBox())?.height).toEqual((await history.boundingBox())?.height);

    await active.press("Enter");
    await expect(active).toHaveAttribute("aria-expanded", "false");
    await expect(activeRow).toBeHidden();
    await history.click();
    await expect(history).toHaveAttribute("aria-expanded", "true");
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await expect(history).toHaveAttribute("aria-expanded", "true");
    await expect(activeRow).toBeHidden();
    await active.click();
    await expect(activeRow).toBeVisible();
  });

  test("桌面侧边栏可以显式收起和展开", async ({ page }) => {
    await expect(page.locator('[data-slot="sidebar-session-list"]')).toBeVisible();

    await page.getByRole("button", { name: "收起侧边栏" }).click();
    await expect(page.locator('[data-slot="sidebar-session-list"]')).not.toBeVisible();
    await expect(page.getByRole("button", { name: "展开侧边栏" })).toBeVisible();

    await page.reload();
    await expect(page.getByRole("button", { name: "展开侧边栏" })).toBeVisible();

    await page.getByRole("button", { name: "展开侧边栏" }).click();
    await expect(page.locator('[data-slot="sidebar-session-list"]')).toBeVisible();
  });

  test("活跃会话平铺保留行内 Agent 名称，历史分组保留各家图标", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    const sid = page.locator('[data-slot="sidebar-session-list"]');
    const active = sid.locator('[data-slot="active-session-list"]');
    await expect(
      active.locator('[data-slot="session-row"][data-session-id="codex-pty"]'),
    ).toContainText("Codex");
    await expect(active.locator('[data-slot="agent-provider-icon"]')).toHaveCount(0);
    await sid.locator('[data-slot="active-section-header"]').click();

    const providers = [
      ["claude", "Claude Code"],
      ["codex", "Codex"],
      ["kimi", "Kimi Code"],
      ["cursor", "Cursor"],
      ["antigravity", "Antigravity"],
      ["grok", "Grok Build"],
    ] as const;
    await page.evaluate((providers) => {
      window.__ccTest?.session.setHistorySessions(
        providers.map(([provider, label]) => ({
          id: `hist-${provider}`,
          title: label,
          projectDir: "/home/dev/workspace",
          updatedAt: Date.now(),
          provider,
        })),
      );
    }, providers);

    await sid.locator('[data-slot="history-section-header"]').click();
    const headings = sid.locator('[data-slot="history-provider-header"]');
    const iconSources = new Set<string>();
    for (const [, label] of providers) {
      const icon = headings
        .and(sid.getByRole("button", { name: `${label} 1`, exact: true }))
        .locator('[data-slot="agent-provider-icon"]');
      await expect(icon).toBeInViewport();
      await expect(icon).toHaveAttribute("aria-hidden", "true");
      await expect(icon).toHaveCSS("mask-image", /^url\(/);
      iconSources.add(await icon.evaluate((element) => getComputedStyle(element).maskImage));
    }
    expect(iconSources.size).toBe(providers.length);
  });

  test("设置菜单进入版本页后展示 Web 和 Relay 版本", async ({ page }) => {
    await page.route("**/health", async (route) => {
      await route.fulfill({
        json: {
          status: "ok",
          version: "9.8.7",
          controlProtocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          uptime: 125,
        },
      });
    });

    await page.getByRole("button", { name: "设置" }).click();
    await expect(page.locator('[data-slot="settings-dialog"]')).toBeVisible();
    await expect(page.getByRole("button", { name: /版本/ })).toBeVisible();

    await page.getByRole("button", { name: /版本/ }).click();
    await expect(page.getByRole("heading", { name: "版本" })).toBeVisible();
    await expect(page.getByText("Web", { exact: true })).toBeVisible();
    await expect(page.getByText(WEB_VERSION)).toBeVisible();
    await expect(page.getByText("Relay 服务器", { exact: true })).toBeVisible();
    await expect(page.getByText("9.8.7")).toBeVisible();
    await expect(page.getByText("运行 2 分钟")).toBeVisible();
  });

  test("保存 Relay Token 后提示成功并重新刷新开发机列表", async ({ page }) => {
    const initialProxyListRequests = (await sentFakeRelayMessages(page)).filter(
      (message) => message.type === "proxy_list_request",
    ).length;

    await page.getByRole("button", { name: "设置" }).click();
    await page.getByRole("button", { name: "Relay Token" }).click();
    await page.getByRole("textbox", { name: "Token", exact: true }).fill("client-secret");
    await page.getByRole("button", { name: "保存" }).click();

    await expect(page.getByText("Relay Token 已保存，正在重新连接")).toBeVisible();
    await expect
      .poll(async () => {
        const messages = await sentFakeRelayMessages(page);
        return messages.filter((message) => message.type === "proxy_list_request").length;
      })
      .toBeGreaterThan(initialProxyListRequests);
  });

  test("设置菜单可以查看并断开其他 Relay 客户端", async ({ page }) => {
    await page.getByRole("button", { name: "设置" }).click();
    await expect(page.locator('[data-slot="settings-dialog"]')).toBeVisible();

    const clientEntry = page.getByRole("button", { name: "客户端管理" });
    await expect(clientEntry).toContainText("已连接的浏览器页面和设备");
    await clientEntry.click();

    await expect(page.getByRole("heading", { name: "客户端管理" })).toBeVisible();
    await expect(page.getByText("2 个在线客户端")).toBeVisible();
    await expect(page.getByText("当前设备")).toBeVisible();
    await expect(page.locator('[data-client-id="browser-current"]')).toBeVisible();
    const otherClient = page.locator('[data-client-id="browser-ipad"]');
    await expect(otherClient).toBeVisible();
    await expect(
      page.locator('[data-client-id="browser-current"]').getByText("Safari · iPad"),
    ).toBeVisible();
    await expect(otherClient.getByText("连接到", { exact: true })).toBeVisible();
    await expect(otherClient.getByText("Local Mac", { exact: true })).toBeVisible();
    await expect(page.getByText("连接到 Local Mac")).toHaveCount(0);

    await page.getByRole("button", { name: "断开" }).click();

    await expect(page.locator('[data-client-id="browser-ipad"]')).toHaveCount(0);
    await expect(page.getByText("1 个在线客户端")).toBeVisible();
    await expect(page.locator('[data-client-id="browser-current"]')).toBeVisible();
  });

  test("同路径的 Claude/Codex 历史目录折叠状态互不影响", async ({ page }) => {
    await page.evaluate(() => {
      window.__ccTest?.session.setHistorySessions([
        {
          id: "hist-claude-same-dir",
          title: "Claude same dir",
          projectDir: "/home/dev/projects/dev-anywhere",
          updatedAt: Date.now() - 1_000,
          provider: "claude",
        },
        {
          id: "hist-codex-same-dir",
          title: "Codex same dir",
          projectDir: "/home/dev/projects/dev-anywhere",
          updatedAt: Date.now() - 2_000,
          provider: "codex",
        },
      ]);
    });

    await page.locator('[data-slot="history-section-header"]:visible').click();
    const codexHeader = page
      .locator('[data-slot="history-provider-header"]:visible')
      .filter({ hasText: "Codex" });
    await codexHeader
      .locator("xpath=..")
      .locator('[data-slot="history-group-header"]:visible')
      .filter({ hasText: "dev-anywhere" })
      .click();

    await expect(
      page.locator('[data-slot="history-row"][data-session-id="hist-codex-same-dir"]:visible'),
    ).toBeVisible();
    await expect(
      page.locator('[data-slot="history-row"][data-session-id="hist-claude-same-dir"]:visible'),
    ).toHaveCount(0);
  });

  test("全部会话被截断的标题可通过 hover title 查看全名", async ({ page }) => {
    const longTitle =
      "A very long restored session title for checking the complete hover label in the history list";
    await page.evaluate((title) => {
      window.__ccTest?.session.setHistorySessions([
        {
          id: "hist-long-title",
          title,
          projectDir: "/home/dev/projects/sample-app",
          updatedAt: Date.now() - 1_000,
          provider: "claude",
        },
      ]);
    }, longTitle);

    await page.locator('[data-slot="history-section-header"]:visible').click();
    await page
      .locator('[data-slot="history-group-header"]:visible')
      .filter({ hasText: "sample-app" })
      .click();

    const title = page
      .locator('[data-slot="history-row"][data-session-id="hist-long-title"]:visible span[title]')
      .first();
    await expect(title).toHaveAttribute("title", longTitle);
  });

  test("恢复会话弹窗不会被长标题撑出边框", async ({ page }) => {
    const longTitle =
      "不知道你能否看到，我们大概从 0.2.6 版本开始，就一直困于一个 UI 问题，" +
      "这是一个足够长的历史会话标题，用来确认恢复弹窗内部选项不会越过右边界";

    await page.evaluate((title) => {
      window.__ccTest?.session.setHistorySessions([
        {
          id: "hist-restore-dialog-overflow",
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
      '[data-slot="history-row"][data-session-id="hist-restore-dialog-overflow"]:visible',
    );
    await expect(row).toBeVisible();
    await row.locator('button[aria-label^="恢复会话"]').click();

    const dialog = page.locator('[data-slot="history-restore-dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("权限模式")).toBeVisible();

    const overflowing = await dialog.evaluate((dialogNode) => {
      const dialogRect = dialogNode.getBoundingClientRect();
      return Array.from(
        dialogNode.querySelectorAll<HTMLElement>(
          '[role="radio"], [data-slot="dialog-description"]',
        ),
      )
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          if (style.display === "none" || style.visibility === "hidden") return false;
          if (rect.width === 0 || rect.height === 0) return false;
          return rect.left < dialogRect.left - 1 || rect.right > dialogRect.right + 1;
        })
        .map((element) => {
          const rect = element.getBoundingClientRect();
          return `${element.getAttribute("aria-label") ?? element.getAttribute("data-slot") ?? element.tagName}:${Math.round(rect.left)}-${Math.round(rect.right)}`;
        });
    });

    expect(overflowing).toEqual([]);
  });

  test("桌面侧栏的活跃会话标题和全部会话在同一个滚动容器中", async ({ page }) => {
    const sameScrollContainer = await page.evaluate(() => {
      const activeHeader = Array.from(document.querySelectorAll("h3")).find((el) =>
        el.textContent?.includes("活跃会话"),
      );
      const historyHeader = document.querySelector('[data-slot="history-section-header"]');
      return (
        activeHeader?.closest(".dev-sidebar-scroll") ===
        historyHeader?.closest(".dev-sidebar-scroll")
      );
    });

    expect(sameScrollContainer).toBe(true);
  });
});
