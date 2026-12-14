import type { Locator } from "@playwright/test";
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
  checkVoiceAcrossSessions,
  visitSessionFromList,
  dispatchVoice,
  emitVoiceDialogue,
  holdVoiceDraft,
  openVoiceChat,
  startVoiceChat,
} from "../voice-pilot-test-helper";

// Android CDP attaches to an existing context, so Playwright's hasTouch flag is unavailable.
async function touchControl(target: Locator, offsetX?: number) {
  await target.click({ trial: true });
  const page = target.page();
  const box = (await target.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: box.x + (offsetX ?? box.width / 2), y: box.y + box.height / 2 }],
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

test.describe("L4 mobile / Voice Pilot", () => {
  test("opens in one tap, sends real PCM and pauses from the entire control without reacquisition", async ({
    emuPage: page,
  }) => {
    await openVoiceChat(page, mobileBaseUrl);
    const stage = await startVoiceChat(page);
    const primary = stage.locator('[data-slot="voice-pilot-primary-toggle"]');
    const bounds = await primary.boundingBox();
    expect(bounds?.height).toBe(122);
    await touchControl(primary, 12);
    await expect(primary).toHaveText("已暂停");
    await touchControl(primary);
    await expect(primary).toHaveText("正在聆听");
    expect(bounds?.width).toBeGreaterThan(260);
    await emitVoiceDialogue(page);
    await expect(stage).toHaveAttribute("data-phase", "speaking");
    await expect(stage).toHaveAttribute("data-dock-mode", "draft");
    await expect(primary).toHaveText("正在播报");
    await expect(stage).toContainText("为什么没重连");
    await primary.click({ position: { x: 9, y: 18 } });
    await expect(primary).toHaveText("已暂停");
    expect(await page.evaluate(() => window.__voiceMic!.track!.enabled)).toBe(false);
    await stage.locator('[data-slot="voice-pilot-minimize"]').click();
    const capsule = page.locator('[data-slot="voice-pilot-floating"]');
    await expect(page).toHaveURL(/#\/sessions$/);
    await capsule.getByRole("button", { name: "继续" }).click();
    await expect(capsule).toHaveAttribute("data-phase", "listening");
    expect(await page.evaluate(() => window.__voiceMic!.track!.enabled)).toBe(true);
    await checkVoiceAcrossSessions(page);
    await expect(primary).toContainText("正在聆听");
    expect(await page.evaluate(() => window.__voiceMic!.opens)).toBe(1);
    await stage.locator('[data-slot="voice-pilot-stop"]').click();
    await expect(stage).toHaveCount(0);
    expect(await page.evaluate(() => window.__voiceMic!.track!.readyState)).toBe("ended");
    expect(
      (await sentFakeRelayMessages(page)).filter((msg) => msg.type === "user_input"),
    ).toHaveLength(0);
  });

  test("dispatches spoken instructions immediately without flashing a pending bar", async ({
    emuPage: page,
  }) => {
    await openVoiceChat(page, mobileBaseUrl, "voice-mic-sess");
    const stage = await startVoiceChat(page);
    await dispatchVoice(page, "检查重连，补上测试");
    await expect(stage).toHaveAttribute("data-phase", "listening");
    await expect(
      page.locator('[data-slot="message-list"]').getByText("检查重连，补上测试", { exact: true }),
    ).toBeVisible();
    await expect(stage.locator('[data-slot="voice-pilot-pending"]')).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__devAnywhereE2E!.voice.sent.some(
            (data) => typeof data === "string" && JSON.parse(data).kind === "result",
          ),
        ),
      )
      .toBe(true);
    await stage.locator('[data-slot="voice-pilot-minimize"]').click();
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
    const stage = await startVoiceChat(page);
    const text = "最近读到一份技术报告，帮我按工程实践的顺序梳理一下。".repeat(4);
    await holdVoiceDraft(page, text);
    await page.evaluate(() => {
      const voice = window.__devAnywhereE2E!.voice;
      voice.emit({ type: "user_speech_started", interrupted: false });
      voice.emit({ type: "user_transcript", text: "喵", final: false });
    });
    const draft = stage.locator('[data-slot="voice-pilot-user-transcript"]');
    await expect(draft).toContainText("喵");
    await page.evaluate(() => {
      const voice = window.__devAnywhereE2E!.voice;
      // A withdrawn segment leaves the earlier draft pending. Ignore discards the whole turn.
      voice.emit({ type: "user_transcript", text: "", final: true });
      voice.emit({ type: "user_speech_ended" });
      voice.emit({ type: "copilot_action", action: { kind: "chat" } });
    });
    await expect(stage).toHaveAttribute("data-dock-mode", "draft");
    await expect(draft).toHaveText(text);
    await expect(stage).not.toContainText(/环境音|喵/);
    await touchControl(stage.locator('[data-slot="voice-pilot-send-held"]'));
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
    await stage.getByRole("button", { name: "结束语音" }).click();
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
  const stage = await startVoiceChat(page);
  await stage.locator('[data-slot="voice-pilot-minimize"]').click();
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
  await capsule.getByRole("button", { name: "暂停" }).click();
  await expect.poll(media).toEqual({ state: "paused", title: "voice-input-sess" });
  await capsule.getByRole("button", { name: "继续" }).click();
  await expect.poll(media).toEqual({ state: "playing", title: "voice-input-sess" });
  expect(await page.evaluate(() => window.__voiceMic!.opens)).toBe(1);
  expect(
    await page.evaluate(() => window.__devAnywhereE2E!.events.filter((e) => e === "voice:open")),
  ).toHaveLength(1);
  await capsule.getByRole("button", { name: "结束语音" }).click();
  await expect.poll(media).toMatchObject({ state: "none" });
  expect(await page.evaluate(() => navigator.mediaSession.metadata)).toBeNull();
});
