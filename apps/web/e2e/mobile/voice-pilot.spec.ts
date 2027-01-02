import type { Locator, Page } from "@playwright/test";
import {
  backgroundAndroidChrome,
  foregroundAndroidChrome,
  isAndroidChromeForeground,
  test,
  expect,
  mobileBaseUrl,
} from "../fixtures/cdp";
import { sentFakeRelayMessages } from "../helpers";
import {
  dispatchVoice,
  emitVoiceDialogue,
  openVoiceChat,
  visitSessionFromList,
} from "../voice-pilot-test-helper";

// Android CDP attaches to an existing context, so Playwright's hasTouch flag is unavailable.
async function touchControl(target: Locator, offsetX?: number, holdMs = 0) {
  await target.click({ trial: true });
  const page = target.page();
  const box = (await target.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: box.x + (offsetX ?? box.width / 2), y: box.y + box.height / 2 }],
    });
    if (holdMs > 0) await page.waitForTimeout(holdMs);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

async function startDrivingVoice(page: Page) {
  await page.locator('[data-slot="input-voice-pilot-button"]').click();
  const sheet = page.locator('[data-slot="voice-driving-sheet"]');
  const stage = sheet.locator(".dev-driving-stage");
  await expect(stage).toHaveAttribute("data-phase", "listening", { timeout: 15000 });
  await expect(page.getByLabel("输入聊天消息")).toHaveCount(0);
  expect(await page.evaluate(() => window.__devAnywhereE2E?.voice.path())).toBe("/voice/realtime");
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__devAnywhereE2E!.voice.sent.some(
          (data) =>
            data instanceof Uint8Array && data.length === 640 && data.some((value) => value !== 0),
        ),
      ),
    )
    .toBe(true);
  return { sheet, stage };
}

async function goToSessionsFromDriving(page: Page, sheet: Locator) {
  await touchControl(sheet.locator('[data-slot="voice-driving-peek-chat"]'));
  await expect(page.locator('[data-slot="voice-driving-return"]')).toBeVisible();
  await touchControl(page.getByRole("button", { name: "返回会话列表" }));
  await expect(page).toHaveURL(/#\/sessions$/);
}

async function holdDrivingDraft(page: Page, sheet: Locator, text: string) {
  await page.evaluate((text) => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_speech_started", interrupted: false });
    voice.emit({ type: "user_transcript", text, final: false });
  }, text);
  const draft = sheet.locator('[data-slot="voice-driving-draft"]');
  await expect(draft).toContainText(text);
  await page.evaluate((text) => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_transcript", text, final: true });
    voice.emit({ type: "user_speech_ended" });
    voice.emit({ type: "copilot_action", action: { kind: "chat" } });
  }, text);
  await expect(draft.getByRole("button", { name: "发送" })).toBeVisible();
  return draft;
}

async function checkDrivingAcrossSessions(page: Page) {
  const capsule = page.locator('[data-slot="voice-pilot-floating"]');
  const expand = capsule.locator('[data-slot="voice-pilot-expand"]');
  await expect(page).toHaveURL(/#\/sessions$/);
  await expect(expand).toContainText("voice-input-sess");
  await visitSessionFromList(page, "test-sess");
  await expect(capsule).toBeVisible();
  const other = page.locator('[data-slot="input-voice-pilot-button"]');
  await expect(other).toHaveAttribute("data-occupied", "true");
  await other.click();
  await expect(
    page.getByText("正在「voice-input-sess」中实时语音，请先结束当前语音或点击浮窗返回"),
  ).toBeVisible();
  await expect(page.getByLabel("输入聊天消息")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#\/sessions$/);
  await visitSessionFromList(page, "voice-input-sess");
  await expect(page.getByLabel("输入聊天消息")).toBeVisible();
  await expect(page.locator('[data-slot="voice-driving-sheet"]')).toHaveCount(0);
  await expect(capsule).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#\/sessions$/);
  await expand.click();
  await expect.poll(() => new URL(page.url()).hash.split("?")[0]).toBe("#/chat/voice-input-sess");
  await expect(page.locator('[data-slot="voice-driving-sheet"]')).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.__devAnywhereE2E!.events.filter((s) => s === "voice:open" || s === "voice:send:stop"),
    ),
  ).toEqual(["voice:open"]);
  expect(await page.evaluate(() => window.__voiceMic!.opens)).toBe(1);
}

test.describe("L4 mobile / Voice Pilot", () => {
  test("opens in one tap, sends real PCM and mutes from the driving sheet without reacquisition", async ({
    emuPage: page,
  }) => {
    await openVoiceChat(page, mobileBaseUrl);
    const { sheet, stage } = await startDrivingVoice(page);
    const primary = sheet.locator('[data-slot="voice-pilot-primary-toggle"]');
    const bounds = await primary.boundingBox();
    expect(bounds?.width ?? 0).toBeGreaterThanOrEqual(72);
    expect(bounds?.height ?? 0).toBeGreaterThanOrEqual(72);
    await touchControl(primary);
    await expect(stage).toHaveAttribute("data-phase", "paused");
    await expect(primary).toHaveAttribute("aria-label", "取消静音");
    await expect(stage).toContainText("已静音");
    await touchControl(primary);
    await expect(stage).toHaveAttribute("data-phase", "listening");
    await expect(primary).toHaveAttribute("aria-label", "静音");
    await emitVoiceDialogue(page);
    await expect(stage).toHaveAttribute("data-phase", "speaking");
    await expect(sheet).toContainText("为什么没重连");
    await touchControl(primary);
    await expect(stage).toHaveAttribute("data-phase", "paused");
    expect(await page.evaluate(() => window.__voiceMic!.track!.enabled)).toBe(false);
    await goToSessionsFromDriving(page, sheet);
    const capsule = page.locator('[data-slot="voice-pilot-floating"]');
    await capsule.getByRole("button", { name: "取消静音" }).click();
    await expect(capsule).toHaveAttribute("data-phase", "listening");
    expect(await page.evaluate(() => window.__voiceMic!.track!.enabled)).toBe(true);
    await checkDrivingAcrossSessions(page);
    await expect(stage).toHaveAttribute("data-phase", "listening");
    expect(await page.evaluate(() => window.__voiceMic!.opens)).toBe(1);
    await touchControl(sheet.locator('[data-slot="voice-pilot-stop"]'), undefined, 700);
    await expect(sheet).toHaveCount(0);
    expect(await page.evaluate(() => window.__voiceMic!.track!.readyState)).toBe("ended");
    expect(
      (await sentFakeRelayMessages(page)).filter((msg) => msg.type === "user_input"),
    ).toHaveLength(0);
  });

  test("dispatches spoken instructions immediately without flashing a pending bar", async ({
    emuPage: page,
  }) => {
    await openVoiceChat(page, mobileBaseUrl, "voice-mic-sess");
    const { sheet, stage } = await startDrivingVoice(page);
    await dispatchVoice(page, "检查重连，补上测试");
    await expect(stage).toHaveAttribute("data-phase", "listening");
    await touchControl(sheet.locator('[data-slot="voice-driving-peek-chat"]'));
    await expect(
      page.locator('[data-slot="message-list"]').getByText("检查重连，补上测试", { exact: true }),
    ).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__devAnywhereE2E!.voice.sent.some(
            (data) => typeof data === "string" && JSON.parse(data).kind === "result",
          ),
        ),
      )
      .toBe(true);
    await touchControl(page.getByRole("button", { name: "返回会话列表" }));
    await expect(page).toHaveURL(/#\/sessions$/);
    await visitSessionFromList(page, "voice-mic-sess");
    await expect(page.getByText("检查重连，补上测试", { exact: true }).first()).toBeVisible();
    await page.locator('[data-slot="voice-pilot-stop"]').click();
    const sent = (await sentFakeRelayMessages(page)).filter((msg) => msg.type === "user_input");
    expect(sent).toEqual([
      expect.objectContaining({
        sessionId: "voice-mic-sess",
        payload: expect.objectContaining({ text: "检查重连，补上测试" }),
      }),
    ]);
  });

  test("a held draft survives a retracted noise segment and can still be sent manually", async ({
    emuPage: page,
  }) => {
    await openVoiceChat(page, mobileBaseUrl, "voice-recovery-sess");
    const { sheet } = await startDrivingVoice(page);
    const text = "最近读到一份技术报告，帮我按工程实践的顺序梳理一下。".repeat(4);
    const draft = await holdDrivingDraft(page, sheet, text);
    await page.evaluate(() => {
      const voice = window.__devAnywhereE2E!.voice;
      voice.emit({ type: "user_speech_started", interrupted: false });
      voice.emit({ type: "user_transcript", text: "喵", final: false });
    });
    await expect(draft).toContainText("喵");
    await page.evaluate(() => {
      const voice = window.__devAnywhereE2E!.voice;
      // A withdrawn segment leaves the earlier draft pending. Ignore discards the whole turn.
      voice.emit({ type: "user_transcript", text: "", final: true });
      voice.emit({ type: "user_speech_ended" });
      voice.emit({ type: "copilot_action", action: { kind: "chat" } });
    });
    await expect(draft.locator(".dev-driving-caption")).toHaveText(text);
    await expect(sheet).not.toContainText(/环境音|喵/);
    await touchControl(draft.getByRole("button", { name: "发送" }));
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__devAnywhereE2E!.voice.sent.filter(
              (value) => typeof value === "string" && JSON.parse(value).type === "flush_pending",
            ).length,
        ),
      )
      .toBe(1);
    await touchControl(sheet.locator('[data-slot="voice-pilot-stop"]'), undefined, 700);
    expect((await sentFakeRelayMessages(page)).some((msg) => msg.type === "user_input")).toBe(
      false,
    );
  });
});
test("touch drag snaps without opening the panel and the same media session survives Home", async ({
  emuPage: page,
}) => {
  test.setTimeout(60000);
  await openVoiceChat(page, mobileBaseUrl);
  const { sheet } = await startDrivingVoice(page);
  await goToSessionsFromDriving(page, sheet);
  const capsule = page.locator('[data-slot="voice-pilot-floating"]');
  await expect(capsule).toBeVisible();
  const box = await capsule.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  try {
    const x = box!.x + 45;
    const y = box!.y + box!.height / 2;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 32, y: 93 }],
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
  await expect.poll(async () => Math.round((await capsule.boundingBox())?.x ?? 0)).toBe(12);
  await expect(page).toHaveURL(/#\/sessions$/);
  const media = () =>
    page.evaluate(() => ({
      state: navigator.mediaSession.playbackState,
      title: navigator.mediaSession.metadata?.title,
    }));
  await expect.poll(media).toEqual({ state: "playing", title: "voice-input-sess" });
  try {
    await backgroundAndroidChrome();
    await expect.poll(isAndroidChromeForeground).toBe(false);
  } finally {
    await foregroundAndroidChrome();
    await expect.poll(isAndroidChromeForeground).toBe(true);
  }
  await expect(capsule).toHaveAttribute("data-phase", "listening");
  await capsule.getByRole("button", { name: "静音" }).click();
  await expect.poll(media).toEqual({ state: "paused", title: "voice-input-sess" });
  await capsule.getByRole("button", { name: "取消静音" }).click();
  await expect.poll(media).toEqual({ state: "playing", title: "voice-input-sess" });
  expect(await page.evaluate(() => window.__voiceMic!.opens)).toBe(1);
  expect(
    await page.evaluate(() => window.__devAnywhereE2E!.events.filter((e) => e === "voice:open")),
  ).toHaveLength(1);
  await capsule.getByRole("button", { name: "结束语音" }).click();
  await expect.poll(media).toMatchObject({ state: "none" });
  expect(await page.evaluate(() => navigator.mediaSession.metadata)).toBeNull();
});
