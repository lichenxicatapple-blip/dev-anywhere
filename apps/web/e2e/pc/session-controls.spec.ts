import { expect, test, type Page } from "@playwright/test";
import { gotoWithFakeProxy, installFakeRelay, sentFakeRelayMessages } from "../helpers";

test.use({ viewport: { width: 1280, height: 800 } });

async function openChat(page: Page) {
  await installFakeRelay(page, {
    resources: {
      "test-sess": {
        provider: "codex",
        commands: [{ name: "/review", description: "Review changes", source: "codex-skill" }],
        controls: {
          currentModelId: "astra",
          currentReasoningEffort: "high",
          canCompact: true,
          models: [
            {
              id: "astra",
              label: "Astra",
              defaultReasoningEffort: "medium",
              reasoningEfforts: ["low", "medium", "high", "xhigh"].map((value) => ({
                value,
                label: value,
              })),
            },
            {
              id: "beta",
              label: "Beta",
              defaultReasoningEffort: "medium",
              reasoningEfforts: [
                { value: "low", label: "Low" },
                { value: "medium", label: "Medium" },
              ],
            },
          ],
        },
      },
      "hist-sess": { provider: "kimi", commands: [], controls: { models: [], canCompact: false } },
    },
  });
  await gotoWithFakeProxy(page, "/#/chat/test-sess?mode=json");
  await expect(page.getByLabel("输入聊天消息")).toBeVisible();
}

test("model and compaction use session controls without creating a chat turn", async ({ page }) => {
  await openChat(page);
  const menu = page.locator('[data-slot="chat-overflow-trigger"]');
  const model = page.locator('[data-slot="chat-menu-model"]');
  const compact = page.locator('[data-slot="chat-menu-compact"]');
  const status = page.locator('[data-slot="status-line"]');
  await menu.click();
  await expect(model).toContainText("Astra · 高");
  await model.click();
  const picker = page.getByRole("dialog", { name: "选择模型" });
  await expect(picker).toBeVisible();
  await expect(
    page.locator('[data-slot="dialog-overlay"],[data-slot="sheet-overlay"]'),
  ).toHaveCount(0);
  const slider = picker.getByRole("slider", { name: "思考强度" });
  await expect(slider).toHaveAttribute("aria-valuetext", "高");
  const knob = slider.locator('[data-slot="session-effort-thumb"]');
  await knob.hover();
  const bounds = await slider.boundingBox();
  if (!bounds) throw new Error("Missing slider");
  await page.mouse.down();
  await page.mouse.move(bounds.x - 16, bounds.y + 20, { steps: 6 });
  await expect(slider).toHaveAttribute("aria-valuetext", "低");
  await page.mouse.move(bounds.x + bounds.width + 16, bounds.y + 20, { steps: 8 });
  await expect(slider).toHaveAttribute("aria-valuetext", "超高");
  expect(
    (await sentFakeRelayMessages(page)).filter((m) => m.type === "session_model_update"),
  ).toHaveLength(0);
  await page.mouse.up();
  const expectEffortSaved = async (effort: string) => {
    await expect
      .poll(async () =>
        (await sentFakeRelayMessages(page)).filter((m) => m.type === "session_model_update").at(-1),
      )
      .toMatchObject({ reasoningEffort: effort });
    await expect(slider).toHaveAttribute("aria-disabled", "false");
  };
  await expectEffortSaved("xhigh");
  await picker.getByRole("button", { name: "Astra" }).click();
  await expect(picker.getByRole("button", { name: "Astra" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await picker.getByRole("button", { name: "Beta" }).click();
  await expect(slider).toHaveAttribute("aria-valuetext", "中");
  await expect(slider).toBeFocused();
  await expectEffortSaved("medium");
  await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveAttribute("aria-valuetext", "低");
  await expectEffortSaved("low");
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(menu).toBeFocused();
  await menu.click();
  await expect(model).toContainText("Beta · 低");
  await model.click();
  await expect(slider).toBeFocused();
  const composer = page.getByLabel("输入聊天消息");
  await composer.click();
  await expect(picker).toHaveCount(0);
  await expect(composer).toBeFocused();
  await menu.click();
  await compact.click();
  await expect(status).toHaveAttribute("data-state", "compacting");
  await expect(compact).toHaveCount(0);
  await menu.click();
  await expect(model).toBeDisabled();
  await expect(compact).toHaveText("正在压缩上下文…");
  await expect(compact).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    window.__devAnywhereE2E?.socket?.emitJson({
      type: "turn_result",
      sessionId: "test-sess",
      success: true,
      isError: false,
    });
  });
  await expect(status).toHaveAttribute("data-state", "idle");
  const sent = await sentFakeRelayMessages(page);
  expect(sent.filter((message) => message.type === "session_model_update")).toEqual([
    expect.objectContaining({ sessionId: "test-sess", modelId: "astra", reasoningEffort: "xhigh" }),
    expect.objectContaining({ sessionId: "test-sess", modelId: "beta", reasoningEffort: "medium" }),
    expect.objectContaining({ sessionId: "test-sess", modelId: "beta", reasoningEffort: "low" }),
  ]);
  expect(sent.filter((message) => message.type === "session_compact_request")).toHaveLength(1);
  expect(sent.filter((message) => message.type === "user_input")).toHaveLength(0);
});

test("slash skills stay in their session and unmatched paths submit as ordinary text", async ({
  page,
}) => {
  await openChat(page);
  const input = page.getByLabel("输入聊天消息");
  const picker = page.locator('[data-slot="slash-command-picker"]');
  await input.fill("/rev");
  await expect(picker).toContainText("/review");
  await input.press("Enter");
  await expect(input).toHaveValue("/review ");
  await input.fill("");
  await input.fill("/compact");
  await expect(picker).toContainText("没有匹配的命令");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(page.locator('[data-slot="status-line"]')).not.toHaveAttribute(
    "data-state",
    "compacting",
  );
  await page.evaluate(() => {
    window.location.hash = "/chat/hist-sess?mode=json";
  });
  await expect(page.locator('[data-slot="chat-overflow-trigger"]')).toBeVisible();
  await expect
    .poll(async () =>
      (await sentFakeRelayMessages(page)).some(
        (m) => m.type === "session_resources_request" && m.sessionId === "hist-sess",
      ),
    )
    .toBe(true);
  await page.locator('[data-slot="chat-overflow-trigger"]').click();
  await expect(page.locator('[data-slot="chat-menu-rename"]')).toBeVisible();
  await expect(
    page.locator('[data-slot="chat-menu-model"],[data-slot="chat-menu-compact"]'),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await input.fill("/etc/hosts");
  await expect(picker).toHaveCount(0);
  await input.press("Escape");
  await expect(input).toHaveValue("/etc/hosts");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  const sent = await sentFakeRelayMessages(page);
  expect(sent.filter((m) => m.type === "session_compact_request")).toHaveLength(0);
  expect(sent.filter((m) => m.type === "user_input")).toMatchObject([
    { sessionId: "test-sess", payload: { text: "/compact" } },
    { sessionId: "hist-sess", payload: { text: "/etc/hosts" } },
  ]);
});

test("ACP compact follows live capabilities and shows a single system marker, not a user turn", async ({
  page,
}) => {
  await installFakeRelay(page, {
    resources: {
      "test-sess": { provider: "grok", commands: [], controls: { models: [], canCompact: true } },
    },
  });
  await gotoWithFakeProxy(page, "/#/chat/test-sess?mode=json");
  const trigger = page.locator('[data-slot="chat-overflow-trigger"]');
  const compact = page.locator('[data-slot="chat-menu-compact"]');
  const status = page.locator('[data-slot="status-line"]');
  const setSupport = (canCompact: boolean) =>
    page.evaluate((value) => {
      window.__devAnywhereE2E!.socket!.emitJson({
        type: "session_controls_push",
        sessionId: "test-sess",
        controls: { models: [], canCompact: value },
      });
    }, canCompact);
  await trigger.click();
  await expect(compact).toBeEnabled();
  await setSupport(false);
  await expect(compact).toHaveCount(0);
  await setSupport(true);
  await compact.click();
  await expect(status).toHaveAttribute("data-state", "compacting");
  await page.evaluate(() => {
    const socket = window.__devAnywhereE2E!.socket!;
    socket.emitJson({
      seq: Date.now(),
      sessionId: "test-sess",
      timestamp: Date.now(),
      source: "proxy",
      version: "1.0",
      type: "assistant_message",
      payload: {
        turnId: "acp-compact",
        revision: 1,
        status: "completed",
        role: "system",
        text: "上下文已压缩",
      },
    });
    socket.emitJson({ type: "turn_result", sessionId: "test-sess", success: true, isError: false });
  });
  await expect(status).toHaveAttribute("data-state", "idle");
  await expect(page.locator('[data-slot="message-system-marker"]')).toHaveText(["上下文已压缩"]);
  await expect(page.locator('[data-role="user"]').filter({ hasText: "/compact" })).toHaveCount(0);
  const requests = await sentFakeRelayMessages(page);
  expect(requests.filter((m) => m.type === "session_compact_request")).toHaveLength(1);
  expect(requests.filter((m) => m.type === "user_input")).toHaveLength(0);
});
