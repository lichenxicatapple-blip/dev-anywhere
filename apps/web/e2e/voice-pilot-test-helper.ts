import { expect, type Page } from "@playwright/test";
import { installFakeRelay } from "./helpers";
import { installWakeLockMock } from "./wake-lock-test-helper";

declare global {
  interface Window {
    __voiceMic?: { opens: number; track?: MediaStreamTrack; context?: AudioContext };
  }
}

// Only the device and Relay are substituted. The browser runs the production Web Audio graph.
export async function openVoiceChat(page: Page, baseUrl: string, sessionId = "voice-input-sess") {
  await installFakeRelay(page);
  await installWakeLockMock(page);
  await page.addInitScript(() => {
    if (window.__voiceMic) return;
    window.__voiceMic = { opens: 0 };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const mic = window.__voiceMic!;
          mic.opens++;
          const context = new AudioContext();
          mic.context = context;
          const tone = context.createOscillator();
          const gain = context.createGain();
          gain.gain.value = 0.08;
          tone.frequency.value = 230;
          const destination = context.createMediaStreamDestination();
          tone.connect(gain).connect(destination);
          tone.start();
          await context.resume();
          mic.track = destination.stream.getAudioTracks()[0];
          return destination.stream;
        },
      },
    });
  });
  await page.goto(`${baseUrl}/#/chat/${sessionId}?mode=json`);
  await page.reload();
  await expect(page.getByLabel("输入聊天消息")).toBeVisible({ timeout: 30000 });
}

export async function startVoiceChat(page: Page) {
  await page.locator('[data-slot="input-voice-pilot-button"]').click();
  const stage = page.locator('[data-slot="voice-pilot-stage"]');
  await expect(stage).toHaveAttribute("data-phase", "listening", { timeout: 15000 });
  await expect(page.getByLabel("输入聊天消息")).toHaveCount(0);
  await expect(stage).toHaveAttribute("data-dock-mode", "pad");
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
  return stage;
}

export async function holdVoiceDraft(page: Page, text: string) {
  await page.evaluate((text) => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_speech_started", interrupted: false });
    voice.emit({ type: "user_transcript", text, final: false });
  }, text);
  const draft = page.locator('[data-slot="voice-pilot-user-transcript"]');
  await expect(draft).toContainText(text);
  await expect(draft.locator('[aria-hidden="true"]')).toBeVisible();
  await page.evaluate((text) => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_transcript", text, final: true });
    voice.emit({ type: "user_speech_ended" });
    voice.emit({ type: "copilot_action", action: { kind: "chat" } });
  }, text);
  await expect(draft.locator('[aria-hidden="true"]')).toHaveCount(0);
}

export async function emitVoiceDialogue(page: Page) {
  await page.evaluate(() => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_speech_started", questionId: "q1", interrupted: false });
    voice.emit({
      type: "user_transcript",
      questionId: "q1",
      text: "帮我查一下断网后为什么没重连。",
      final: true,
    });
    voice.emit({ type: "user_speech_ended", questionId: "q1" });
    const text = "刚没听清，你说的是哪种连接？";
    voice.emit({
      type: "assistant_text",
      questionId: "q1",
      replyId: "r1",
      delta: text,
      text,
      final: true,
    });
    voice.emit({ type: "tts_started", replyId: "r1" });
    voice.play(Array.from({ length: 24000 }, (_, i) => Math.round(2600 * Math.sin(i / 10))));
  });
}

export async function dispatchVoice(page: Page, text: string) {
  await page.evaluate(
    (text) =>
      window.__devAnywhereE2E!.voice.emit({
        type: "copilot_action",
        action: { kind: "dispatch", text, rawTranscript: text },
      }),
    text,
  );
}
export async function visitSessionFromList(page: Page, id: string) {
  const row = page
    .locator('[data-slot="session-row"][data-session-id="' + id + '"]:visible')
    .locator('[data-slot="session-row-select"]')
    .first();
  await row.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await row.click({ position: { x: 10, y: 18 } });
  await expect.poll(() => new URL(page.url()).hash.split("?")[0]).toBe("#/chat/" + id);
}

export async function checkVoiceAcrossSessions(page: Page) {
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
  await expect(page.locator('[data-slot="voice-pilot-stage"]')).toHaveCount(0);
  await expect(capsule).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#\/sessions$/);
  await expand.click();
  await expect.poll(() => new URL(page.url()).hash.split("?")[0]).toBe("#/chat/voice-input-sess");
  await expect(page.locator('[data-slot="voice-pilot-stage"]')).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.__devAnywhereE2E!.events.filter((s) => s === "voice:open" || s === "voice:send:stop"),
    ),
  ).toEqual(["voice:open"]);
  expect(await page.evaluate(() => window.__voiceMic!.opens)).toBe(1);
}
