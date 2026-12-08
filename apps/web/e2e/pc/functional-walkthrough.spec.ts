import { test, expect, type Page } from "@playwright/test";
import {
  installFakeRelay,
  openCreateAgentSessionDialog,
  selectAgentCli,
  selectFakeProxy,
  sentFakeRelayMessages,
} from "../helpers";

async function terminateSessionFromList(page: Page, sessionId: string): Promise<void> {
  await page.goto(`${page.url().split("#")[0]}#/sessions`);
  const row = page.locator(`[data-slot="session-row"][data-session-id="${sessionId}"]:visible`);
  await expect(row).toBeVisible();
  await row.locator('[data-slot="session-row-menu-trigger"]').click();
  await page.locator('[data-slot="session-row-terminate-item"]').click();
  await page.locator('[data-slot="session-termination-confirm"]').click();
  await expect(row).toHaveCount(0);
}

test.describe("functional browser walkthrough", () => {
  test.beforeEach(async ({ page }) => {
    await installFakeRelay(page);
  });

  test("covers proxy selection, grouped sessions, history, creation, PTY raw input, JSON, approval, and termination", async ({
    page,
  }) => {
    await selectFakeProxy(page);

    await expect(
      page.locator('[data-slot="session-row"][data-session-id="claude-pty"]:visible'),
    ).toBeVisible();
    await expect(
      page.locator('[data-slot="session-row"][data-session-id="codex-pty"]:visible'),
    ).toBeVisible();

    await page.locator('[data-slot="history-section-header"]:visible').click();
    const providerHeaders = page.locator('[data-slot="history-provider-header"]:visible');
    await expect(providerHeaders.filter({ hasText: "Claude Code" })).toBeVisible();
    await expect(providerHeaders.filter({ hasText: "Codex" })).toBeVisible();
    await providerHeaders.filter({ hasText: "Claude Code" }).click();
    await expect(
      page.locator('[data-slot="history-group-header"]:visible').filter({ hasText: "sample-app" }),
    ).toHaveCount(0);
    await providerHeaders.filter({ hasText: "Claude Code" }).click();
    await page
      .locator('[data-slot="history-group-header"]:visible')
      .filter({ hasText: "sample-app" })
      .click();
    await expect(
      page.locator('[data-slot="history-row"][data-session-id="hist-claude-1"]:visible'),
    ).toBeVisible();

    await openCreateAgentSessionDialog(page);
    await page.getByLabel("工作目录", { exact: true }).focus();
    await expect(page.locator('[data-slot="file-path-picker"][data-mode="select"]')).toBeVisible();
    await selectAgentCli(page, "Codex");
    await expect(page.locator('[data-slot="file-path-picker"][data-mode="select"]')).toHaveCount(0);

    const agentCliSelect = page
      .getByRole("dialog", { name: "新建会话" })
      .getByRole("combobox", { name: "Agent CLI" });
    await page
      .getByLabel("交互方式")
      .getByRole("button", { name: /聊天模式/ })
      .click();
    await expect(agentCliSelect).toBeEnabled();
    await expect(agentCliSelect).toHaveText("Codex");
    await expect(page.getByText("权限模式")).toBeVisible();
    await page
      .getByLabel("交互方式")
      .getByRole("button", { name: /终端模式/ })
      .click();
    await expect(agentCliSelect).toHaveText("Codex");
    await page.getByLabel("工作目录", { exact: true }).fill("/home/dev/projects/sample-app");
    await page
      .getByRole("dialog", { name: "新建会话" })
      .getByRole("button", { name: "创建" })
      .click();
    await expect
      .poll(
        async () =>
          (await sentFakeRelayMessages(page)).filter((msg) => msg.type === "session_create").length,
      )
      .toBeGreaterThanOrEqual(1);

    await expect(page).toHaveURL(/\/chat\/created-codex-pty-1\?mode=pty/);
    await expect(page.locator('[data-slot="chat-pty-view"]')).toBeVisible();
    await expect(page.locator('[data-slot="chat-pty-view"]')).toHaveAttribute(
      "data-connection-ready",
      "true",
    );
    await expect(page.locator('[data-slot="input-bar-region"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="chat-session-title"]')).toHaveText("Claude Code");
    await expect(page.locator('[data-slot="pty-host"] .xterm')).toBeVisible();

    const terminalInput = page.locator(
      '[data-slot="pty-host"] textarea[aria-label="Terminal input"]',
    );
    await terminalInput.focus();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? ""))
      .toBe("Terminal input");
    // Exercise real per-key PTY input without compressing the entire word into
    // the same browser task while xterm finishes its post-mount focus work.
    await terminalInput.pressSequentially("hello", { delay: 25 });
    await expect
      .poll(async () =>
        (await sentFakeRelayMessages(page))
          .filter((msg) => msg.type === "remote_input_raw")
          .map((msg) => String(msg.data ?? ""))
          .join(""),
      )
      .toContain("hello");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.press("Enter");
    await page.locator('[data-slot="chat-overflow-trigger"]').click();
    await expect(
      page.locator('[data-slot="chat-overflow-menu"]').getByText("发送快捷键"),
    ).toBeVisible();
    await expect(page.locator('[data-slot="chat-menu-permission-mode"]')).toHaveCount(0);
    await page.getByRole("menuitem", { name: "发送快捷键" }).click();
    await page.getByRole("menuitem", { name: "查看记录 Ctrl+T" }).click();
    await expect(page.locator('[data-slot="chat-overflow-menu"]')).toHaveCount(0);
    const rawInput = (await sentFakeRelayMessages(page))
      .filter((msg) => msg.type === "remote_input_raw")
      .map((msg) => String(msg.data ?? ""))
      .join("");
    expect(rawInput).toContain("hello");
    expect(rawInput).toContain("\n");
    expect(rawInput).toContain("\r");
    expect(rawInput).toContain("\x14");

    await page.goto(`${page.url().split("#")[0]}#/chat/json-sess?mode=json`);
    await expect(page.locator('[data-slot="input-bar"][data-mode="json"]')).toBeVisible();
    await expect(
      page.locator('[data-slot="tool-approval-card"][data-status="pending"]'),
    ).toBeVisible();
    await page.locator('[data-slot="tool-approval-card"] [data-action="deny"]').click();
    await expect(
      page.locator('[data-slot="tool-approval-card"][data-status="pending"]'),
    ).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await sentFakeRelayMessages(page)).filter((msg) => msg.type === "tool_deny").length,
      )
      .toBeGreaterThanOrEqual(1);

    const textbox = page.getByLabel("输入聊天消息");
    await textbox.fill("/");
    await expect(page.locator('[data-slot="slash-command-picker"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await textbox.fill("@");
    await expect(page.locator('[data-slot="file-path-picker"][data-mode="insert"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await textbox.fill("run a smoke check");
    // 触屏设备 (pointer:coarse / hover:none) 上 InputBar 把 plain Enter 让给软键盘换行,
    // 必须走"发送"按钮——见 input-bar.tsx 的 submitOnPlainEnter = isDesktop && !touchEditingSurface。
    // 桌面无触控时直接按 Enter 提交。
    const submitsOnEnter = await page.evaluate(
      () =>
        window.matchMedia("(min-width: 768px)").matches &&
        !window.matchMedia("(pointer: coarse), (hover: none)").matches,
    );
    if (submitsOnEnter) {
      await page.keyboard.press("Enter");
    } else {
      await page.getByRole("button", { name: "发送" }).click();
    }
    await expect(page.getByText("run a smoke check")).toBeVisible();
    await expect(page.getByText("收到。")).toBeVisible();

    await terminateSessionFromList(page, "json-sess");
    await expect(page).toHaveURL(/\/sessions/);
    await page.goto(`${page.url().split("#")[0]}#/chat/json-sess?mode=json`);
    await expect(page.locator('[data-slot="terminated-session-panel"]')).toBeVisible();
    await expect(page.locator('[data-slot="input-bar-region"]')).toHaveCount(0);
  });

  test("terminated PTY sessions expose no terminal input surface", async ({ page }) => {
    await selectFakeProxy(page);
    await page.goto(`${page.url().split("#")[0]}#/chat/claude-pty?mode=pty`);
    await expect(page.locator('[data-slot="chat-pty-view"]')).toBeVisible();

    await terminateSessionFromList(page, "claude-pty");
    await expect(page).toHaveURL(/\/sessions/);

    await page.goto(`${page.url().split("#")[0]}#/chat/claude-pty?mode=pty`);
    await expect(page.locator('[data-slot="terminated-session-panel"]')).toBeVisible();
    await expect(page.locator('[data-slot="chat-pty-view"]')).toHaveCount(0);
    await expect(
      page.locator('[data-slot="pty-host"] textarea[aria-label="Terminal input"]'),
    ).toHaveCount(0);
  });

  test("creating a session can create a child directory before launch", async ({ page }) => {
    await selectFakeProxy(page);
    const dialog = await openCreateAgentSessionDialog(page);
    await page.getByLabel("工作目录", { exact: true }).fill("/home/dev");
    const createDirectory = dialog.getByRole("button", { name: "新建目录" });
    const name = dialog.getByRole("textbox", { name: "目录名称" });
    await createDirectory.click();
    await expect(name).toBeFocused();
    await name.fill("discarded");
    await name.press("Escape");
    await expect(createDirectory).toHaveAttribute("aria-expanded", "false");
    await expect(createDirectory).toBeFocused();
    await createDirectory.press("Enter");
    await expect(createDirectory).toHaveAttribute("aria-expanded", "true");
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("");
    await name.fill("new-project-e2e");
    await page.getByRole("button", { name: "创建目录" }).click();
    await expect(page.getByLabel("工作目录", { exact: true })).toHaveValue(
      "/home/dev/new-project-e2e/",
    );

    await page
      .getByRole("dialog", { name: "新建会话" })
      .getByRole("button", { name: "创建" })
      .click();

    await expect(page).toHaveURL(/\/chat\/created-claude-pty-1\?mode=pty/);
    const messages = await sentFakeRelayMessages(page);
    expect(messages.some((msg) => msg.type === "dir_create_request")).toBe(true);
    expect(messages.filter((msg) => msg.type === "session_create")).toHaveLength(1);
  });

  test("PTY approval state is visible immediately and survives refresh", async ({ page }) => {
    await selectFakeProxy(page);
    await page.goto(`${page.url().split("#")[0]}#/chat/claude-pty?mode=pty`);
    await expect(page.locator('[data-slot="chat-pty-view"]')).toBeVisible();
    await expect(page.locator('[data-slot="pty-approval-hint"]')).toHaveCount(0);

    await page.evaluate(() => {
      window.__devAnywhereE2E?.socket?.emitJson({
        type: "pty_state",
        sessionId: "claude-pty",
        payload: { state: "approval_wait", seq: 1, tool: "Write" },
      });
    });

    const approvalHint = page.locator('[data-slot="pty-approval-hint"]');
    await expect(approvalHint).toBeVisible();
    await expect(approvalHint).toHaveCSS("position", "relative");
    await expect(approvalHint).toHaveCSS("animation-name", "none");
    await expect(page.locator('[data-slot="status-line"]')).toHaveCount(0);
    await expect
      .poll(
        async () => approvalHint.evaluate((el) => getComputedStyle(el, "::before").animationName),
        {
          message: "PTY approval banner should carry the breathing affordance",
        },
      )
      .toBe("dev-pty-approval-breathe");

    // The banner and terminal layout settle in separate React commits. Read one frame's
    // geometry atomically and wait for the terminal to make room for the visible banner.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const header = document
            .querySelector('[data-slot="chat-header"]')
            ?.getBoundingClientRect();
          const hint = document
            .querySelector('[data-slot="pty-approval-hint"]')
            ?.getBoundingClientRect();
          const pty = document
            .querySelector('[data-slot="chat-pty-view"]')
            ?.getBoundingClientRect();
          if (!header || !hint || !pty) return null;
          return {
            hintBelowHeader: hint.top >= header.bottom - 1,
            terminalBelowHint: pty.top >= hint.bottom - 1,
          };
        }),
      )
      .toEqual({ hintBelowHeader: true, terminalBelowHint: true });
    await expect(
      page.locator('[data-slot="session-row"][data-session-id="claude-pty"]'),
    ).toContainText("等待审批");

    await page.reload();
    await expect(approvalHint).toBeVisible();
    await expect(
      page.locator('[data-slot="session-row"][data-session-id="claude-pty"]'),
    ).toContainText("等待审批");
  });
});
