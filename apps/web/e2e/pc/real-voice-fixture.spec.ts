import { expect, test, type Page } from "@playwright/test";
import { visitSessionFromList } from "../voice-pilot-test-helper";
import { installWakeLockMock } from "../wake-lock-test-helper";

const enabled = process.env.DEV_ANYWHERE_REAL_VOICE_FIXTURE_SMOKE === "1";
const sessionId = process.env.DEV_ANYWHERE_VOICE_FIXTURE_SESSION_ID ?? "";

interface Diagnostic {
  sequence: number;
  scope: string;
  event: string;
  monotonicMs: number;
  details?: Record<string, unknown>;
}

declare global {
  interface Window {
    __devAnywhereVoicePilotDiagnostics?: { snapshot(): Diagnostic[]; clear(): void };
  }
}

async function waitForEvent(page: Page, event: string, after = 0, timeout = 30000) {
  const handle = await page.waitForFunction(
    ({ event, after }) => {
      const entries = window.__devAnywhereVoicePilotDiagnostics?.snapshot() ?? [];
      if (entries.some((entry) => entry.event === "error")) throw new Error("Voice session failed");
      return entries.find((entry) => entry.event === event && entry.sequence > after);
    },
    { event, after },
    { timeout },
  );
  return (await handle.jsonValue())!;
}

test.describe("real Voice Pilot fixture", () => {
  test.skip(!enabled, "set DEV_ANYWHERE_REAL_VOICE_FIXTURE_SMOKE=1 to use a dedicated voice stack");
  test.skip(!sessionId, "set DEV_ANYWHERE_VOICE_FIXTURE_SESSION_ID to a dedicated JSON session");
  test("streams a recording through one dialogue, agent dispatch and the spoken result", async ({
    page,
  }, testInfo) => {
    test.setTimeout(300000);
    // Exercise the in-page capsule here. The desktop PiP branch has its own layout test.
    await page.setViewportSize({ width: 680, height: 820 });
    await installWakeLockMock(page);
    await page.goto("/?voice-fixture=default#/sessions");
    const proxy = page.locator('[data-slot="proxy-item"][data-online="true"]:visible').first();
    await expect(proxy).toBeVisible({ timeout: 30000 });
    await proxy.click();
    await expect(
      page.locator(`[data-slot="session-row"][data-session-id="${sessionId}"]:visible`).first(),
    ).toBeVisible({ timeout: 30000 });
    await page.goto(`/?voice-fixture=default#/chat/${sessionId}?mode=json`);
    const open = page.locator('[data-slot="input-voice-pilot-button"]');
    const stage = page.locator('[data-slot="voice-pilot-stage"]');
    await expect(open).toBeVisible({ timeout: 30000 });
    await page.evaluate(() => window.__devAnywhereVoicePilotDiagnostics?.clear());
    await open.click();
    try {
      await expect(stage).toBeVisible();
      await expect(stage).toHaveAttribute("data-dock-mode", "pad");
      const vessel = await stage.elementHandle();
      const start = await waitForEvent(page, "connecting");
      const listening = await waitForEvent(page, "listening");
      expect(listening.monotonicMs - start.monotonicMs).toBeLessThan(30000);
      const source = await waitForEvent(page, "source-ready");
      expect(source.details?.source).toBe("fixture");
      const transcript = await waitForEvent(page, "transcript-final", listening.sequence, 60000);
      const command = await waitForEvent(page, "user-text-submitted", transcript.sequence, 30000);
      const list = page.locator('[data-slot="message-list"]');
      await expect(list.locator('[data-role="user"]').last()).toBeVisible();
      expect(await list.evaluate((el) => !el.closest("[inert]"))).toBe(true);
      const result = await waitForEvent(page, "agent-result-sent", command.sequence, 150000);
      const pcm = await waitForEvent(page, "first-pcm", result.sequence, 45000);
      await waitForEvent(page, "tts-finished", pcm.sequence, 45000);
      await expect(stage).toHaveAttribute("data-dock-mode", "pill");
      expect(await stage.evaluate((el, initial) => el === initial, vessel)).toBe(true);
      await stage.locator('[data-slot="voice-pilot-minimize"]').click();
      const capsule = page.locator('[data-slot="voice-pilot-floating"]');
      await expect(page).toHaveURL(/#\/sessions$/);
      await expect(capsule).toBeVisible();
      await capsule.locator('[data-slot="voice-pilot-primary-toggle"]').click();
      await expect(capsule).toHaveAttribute("data-phase", "paused");
      await capsule.locator('[data-slot="voice-pilot-primary-toggle"]').click();
      const otherSession = process.env.DEV_ANYWHERE_VOICE_FIXTURE_OTHER_SESSION_ID;
      if (otherSession) {
        await visitSessionFromList(page, otherSession);
        await expect(capsule).toBeVisible();
        await expect(page.locator('[data-slot="input-voice-pilot-button"]')).toHaveAttribute(
          "data-occupied",
          "true",
        );
        await page.goBack();
      }
      await visitSessionFromList(page, sessionId);
      await expect(page.getByLabel("输入聊天消息")).toBeVisible();
      await expect(stage).toHaveCount(0);
      await page.goBack();
      await expect(page).toHaveURL(/#\/sessions$/);
      await capsule.locator('[data-slot="voice-pilot-expand"]').click();
      await expect.poll(() => new URL(page.url()).hash.split("?")[0]).toBe("#/chat/" + sessionId);
      await expect(stage).toHaveAttribute("data-phase", "listening");
      const events = await page.evaluate(() =>
        window.__devAnywhereVoicePilotDiagnostics!.snapshot(),
      );
      expect(
        events.filter(
          (event) => event.event === "tts-finished" && event.sequence > result.sequence,
        ),
      ).toHaveLength(1);
      expect(events.filter((event) => event.event === "connecting")).toHaveLength(1);
      expect(events.filter((event) => event.event === "source-ready")).toHaveLength(1);
      expect(events.filter((event) => event.event === "user-text-submitted")).toHaveLength(1);
      await stage.locator('[data-slot="voice-pilot-stop"]').click({ timeout: 10000 });
      await expect(stage).toHaveCount(0);
      await expect(open).toBeVisible();
    } finally {
      // The test context owns cleanup on failure. A missing stop button after a reload
      // must not hide the original failure behind a second timeout.
      const events = await page.evaluate(
        () => window.__devAnywhereVoicePilotDiagnostics?.snapshot() ?? [],
      );
      await testInfo.attach("duplex-events.json", {
        body: JSON.stringify(events, null, 2),
        contentType: "application/json",
      });
    }
  });
});
