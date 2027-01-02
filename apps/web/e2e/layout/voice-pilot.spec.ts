import { expect, test } from "@playwright/test";
import { MESSAGE_ENVELOPE_VERSION } from "@dev-anywhere/shared";
import { BASE_URL, sentFakeRelayMessages } from "../helpers";
import { expectNoHorizontalDocumentOverflow, expectTouchTarget } from "../mobile-helpers";
import {
  checkVoiceAcrossSessions,
  dispatchVoice,
  emitVoiceDialogue,
  holdVoiceDraft,
  openVoiceChat,
  startVoiceChat,
  visitSessionFromList,
} from "../voice-pilot-test-helper";

for (const viewport of [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
]) {
  test(`Voice Pilot duplex stage, floating controls and worklet at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openVoiceChat(page, BASE_URL);
    const stage = await startVoiceChat(page);
    expect(
      (await sentFakeRelayMessages(page)).filter((msg) => msg.type === "voice_config_request"),
    ).toHaveLength(1);
    expect(
      await page.evaluate(
        () =>
          window.__devAnywhereVoicePilotDiagnostics
            ?.snapshot()
            .find((event) => event.event === "source-ready")?.details?.processor,
      ),
    ).toBe("worklet");
    await emitVoiceDialogue(page);
    await expect(stage).toHaveAttribute("data-dock-mode", "draft");
    await expect(stage).not.toContainText("刚没听清");
    await expect(stage.locator('[data-slot="voice-pilot-primary-toggle"]')).toContainText(
      "正在播报",
    );
    await expect(stage).toContainText("为什么没重连");
    await expectNoHorizontalDocumentOverflow(page);
    for (const slot of ["minimize", "primary-toggle", "stop"]) {
      const target = stage.locator(`[data-slot="voice-pilot-${slot}"]`);
      await expectTouchTarget(target);
      await expect(target).toBeInViewport({ ratio: 0.99 });
    }
    const toggle = stage.locator('[data-slot="voice-pilot-primary-toggle"]');
    await toggle.hover();
    await toggle.focus();
    await toggle.press("Space");
    await expect(stage).toHaveAttribute("data-phase", "paused");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await toggle.click();
    await expect(stage).toHaveAttribute("data-phase", "listening");
    const hasDesktopPip =
      viewport.width >= 768 && (await page.evaluate(() => "documentPictureInPicture" in window));
    const capsule = page.locator('[data-slot="voice-pilot-floating"]');
    if (hasDesktopPip) {
      const [pip] = await Promise.all([
        page.context().waitForEvent("page"),
        stage.locator('[data-slot="voice-pilot-minimize"]').click(),
      ]);
      await pip.close();
      await expect(page).toHaveURL(/#\/chat\/voice-input-sess/);
      await expect(stage).toBeVisible();
      await expect(capsule).toHaveCount(0);
      await page.evaluate(() => {
        window.location.hash = "#/sessions";
      });
    } else {
      await stage.locator('[data-slot="voice-pilot-minimize"]').click();
    }
    await expect(capsule).toContainText("正在聆听");
    await expect(capsule).not.toContainText("刚没听清");
    await expectNoHorizontalDocumentOverflow(page);
    for (const slot of ["primary-toggle", "expand", "stop"]) {
      await expectTouchTarget(capsule.locator('[data-slot="voice-pilot-' + slot + '"]'));
    }
    await checkVoiceAcrossSessions(page);
    await stage.getByRole("button", { name: "结束语音" }).click();
    expect(await page.evaluate(() => window.__voiceMic!.opens)).toBe(1);
  });
}

for (const width of [320, 390, 1280]) {
  test(
    "Voice Pilot dock preserves chat and flows through all four stages at " + width + "px",
    async ({ page }) => {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 800 });
      await openVoiceChat(page, BASE_URL);
      const stage = await startVoiceChat(page);
      const vessel = await stage.elementHandle();
      const toggle = stage.locator('[data-slot="voice-pilot-primary-toggle"]');
      const transcript = stage.locator('[data-slot="voice-pilot-user-transcript"]');
      const send = stage.locator('[data-slot="voice-pilot-send-held"]');
      const list = page.locator('[data-slot="message-list"]');
      const expand = stage.getByRole("button", { name: "展开语音面板" });
      const collapse = stage.getByRole("button", { name: "收起语音面板" });
      const compact = async () => {
        await expect(stage).toHaveAttribute("data-dock-mode", "pill");
        await expect.poll(async () => (await stage.boundingBox())?.height).toBe(60);
        for (const button of [
          toggle,
          expand,
          stage.getByRole("button", { name: "浮窗" }),
          stage.getByRole("button", { name: "结束语音" }),
        ]) {
          await expectTouchTarget(button);
        }
        expect(
          await toggle.evaluate((el) => {
            const label = el.querySelector("span")!;
            return label.clientHeight < 30 && el.scrollWidth <= el.clientWidth;
          }),
        ).toBe(true);
      };
      await expectTouchTarget(collapse);
      await expect(toggle).toHaveCSS("height", "122px");
      const short = "检查重连逻辑\n保留现有行为\n先别改代码";
      await holdVoiceDraft(page, short);
      await expect(transcript).toHaveCSS("height", "69px");
      await expect(transcript).toHaveCSS("mask-image", "none");
      const long = "CheckConnectionWhileStreaming".repeat(22);
      await holdVoiceDraft(page, long);
      await expect(stage).toHaveAttribute("data-dock-mode", "draft");
      await expectTouchTarget(send);
      await expectTouchTarget(stage.locator('[data-slot="voice-pilot-discard-draft"]'));
      await expect(send).toHaveText("发送");
      await expect(send).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(transcript).toHaveCSS("height", "77px");
      await expect(transcript).toHaveCSS("line-height", "23px");
      expect(
        await transcript.evaluate((el) => ({
          full: el.clientWidth === el.parentElement!.clientWidth - 24,
          bottom: Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1,
          faded: getComputedStyle(el).maskImage.includes("10px"),
          peek: el.clientHeight % 23,
        })),
      ).toEqual({ full: true, bottom: true, faded: true, peek: 8 });
      const box = (await transcript.boundingBox())!;
      const action = (await send.boundingBox())!;
      expect(action.y + action.height / 2).toBeGreaterThan(box.y + box.height);
      expect(Math.abs(action.x + action.width - box.x - box.width)).toBeLessThan(6);
      await send.click();
      expect(
        await page.evaluate(() =>
          window.__devAnywhereE2E!.voice.sent.some(
            (data) => typeof data === "string" && JSON.parse(data).type === "flush_pending",
          ),
        ),
      ).toBe(true);
      const command = short + "，" + long;
      await dispatchVoice(page, command);
      await expect(stage).toHaveAttribute("data-dock-mode", "pad");
      await expect(stage).toHaveAttribute("data-phase", "listening");
      await expect(list.getByText(command, { exact: true })).toBeVisible();
      expect(await list.evaluate((el) => el.closest("[inert]") === null)).toBe(true);
      await page.evaluate((version) => {
        const socket = window.__devAnywhereE2E!.socket!;
        const sessionId = "voice-input-sess";
        const base = { version, source: "proxy", timestamp: Date.now(), sessionId };
        socket.emitJson({
          ...base,
          seq: Date.now(),
          type: "session_status",
          payload: { sessionId, state: "working", lastActive: Date.now() },
        });
        socket.emitJson({
          ...base,
          seq: Date.now() + 1,
          type: "assistant_message",
          payload: {
            turnId: "report",
            revision: 1,
            text: "检查结果均正常。\n\n".repeat(40),
            status: "streaming",
          },
        });
      }, MESSAGE_ENVELOPE_VERSION);
      await compact();
      const stop = list.locator('[data-slot="stop-button"]');
      await expect(stop).toBeVisible();
      await stop.click();
      await expect
        .poll(async () =>
          (await sentFakeRelayMessages(page)).filter((m) => m.type === "session_worker_abort"),
        )
        .toHaveLength(1);
      await expand.click();
      await expect.poll(async () => (await stage.boundingBox())?.height).toBe(196);
      await list.evaluate((el) => el.scrollBy({ top: -200 }));
      await compact();
      await expand.click();
      await expect(stage).toHaveAttribute("data-dock-mode", "pad");
      await page.evaluate(() => window.__devAnywhereE2E!.voice.emit({ type: "tts_started" }));
      await compact();
      await expect(toggle).toHaveText("正在播报");
      await expand.click();
      await page.evaluate(() =>
        window.__devAnywhereE2E!.socket!.emitJson({
          type: "pending_approvals_push",
          sessionId: "voice-input-sess",
          approvals: [{ requestId: "hold-1", toolName: "Bash", input: { command: "pnpm test" } }],
        }),
      );
      await compact();
      await expect(expand).toBeDisabled();
      await expect(expand).toHaveCSS("opacity", "0.38");
      await expect(stage.getByRole("button", { name: "浮窗" })).toHaveCSS("opacity", "1");
      const approval = page.locator('[data-slot="tool-approval-card"]');
      await expect(approval).toBeInViewport({ ratio: 0.99 });
      await approval.locator('[data-action="allow"]').click();
      await expect
        .poll(async () =>
          (await sentFakeRelayMessages(page)).filter((m) => m.type === "tool_approve"),
        )
        .toHaveLength(1);
      await expectNoHorizontalDocumentOverflow(page);
      expect(await stage.evaluate((el, initial) => el === initial, vessel)).toBe(true);
      await stage.getByRole("button", { name: "结束语音" }).click();
      await expect(page.getByLabel("输入聊天消息")).toBeVisible();
    },
  );
}

test("a silent transfer plays one short cue on the existing audio graph without starting TTS", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await openVoiceChat(page, BASE_URL);
  const stage = await startVoiceChat(page);
  const sources = await page.evaluateHandle(() => {
    const played: { channels: number; duration: number; peak: number }[] = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      const buffer = this.buffer;
      if (buffer) {
        const data = buffer.getChannelData(0);
        played.push({
          channels: buffer.numberOfChannels,
          duration: buffer.duration,
          peak: data.reduce((max, x) => Math.max(max, Math.abs(x)), 0),
        });
      }
      return start.apply(this, args);
    };
    return played;
  });
  const rawTranscript = "嗯，我，我想看看，那个那个 button，先别改代码。";
  const text = "我想看看，那个 button，先别改代码。";
  const draft = stage.locator('[data-slot="voice-pilot-user-transcript"]');
  await page.evaluate((text) => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_speech_started", interrupted: false });
    voice.emit({ type: "user_transcript", text, final: false });
  }, rawTranscript);
  await expect(draft).toHaveText(rawTranscript);
  await page.evaluate(
    (text) => window.__devAnywhereE2E!.voice.emit({ type: "user_transcript", text, final: true }),
    text,
  );
  await expect(draft).toHaveText(text);
  expect(await sources.jsonValue()).toEqual([]);
  await page.evaluate(
    ({ text, rawTranscript }) => {
      const voice = window.__devAnywhereE2E!.voice;
      voice.emit({
        type: "copilot_action",
        replyId: "transfer",
        action: { kind: "dispatch", text, rawTranscript },
      });
    },
    { text, rawTranscript },
  );
  await expect(stage).toHaveAttribute("data-phase", "listening");
  const sent = (await sentFakeRelayMessages(page)).filter((msg) => msg.type === "user_input");
  expect(sent).toEqual([expect.objectContaining({ payload: expect.objectContaining({ text }) })]);
  const played = await sources.jsonValue();
  expect(played).toHaveLength(1);
  expect(played[0].channels).toBe(1);
  expect(played[0].duration).toBeCloseTo(0.082, 4);
  expect(played[0].peak).toBeCloseTo(0.045, 4);
  expect(
    await page.evaluate(() =>
      window.__devAnywhereVoicePilotDiagnostics
        ?.snapshot()
        .some((event) => event.event === "tts-started"),
    ),
  ).toBe(false);
  await stage.locator('[data-slot="voice-pilot-stop"]').click();
});

test("Voice Pilot reduces motion, keeps a blocked draft and exposes a retry only on error", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  await openVoiceChat(page, BASE_URL);
  const stage = await startVoiceChat(page);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await stage.getByRole("button", { name: "收起语音面板" }).click();
  await expect(stage).toHaveCSS("height", "60px");
  expect(
    await stage.evaluate((el) =>
      [...el.querySelectorAll("[data-view]")].every((view) => {
        const css = getComputedStyle(view);
        return (
          css.filter === "none" &&
          css.transform === "none" &&
          css.transitionProperty === "opacity" &&
          parseFloat(css.transitionDuration) > 0.01
        );
      }),
    ),
  ).toBe(true);
  await page.evaluate(() =>
    window.__devAnywhereE2E!.socket!.emitJson({
      type: "pending_approvals_push",
      sessionId: "voice-input-sess",
      approvals: [{ requestId: "hold-1", toolName: "Bash", input: { command: "pnpm test" } }],
    }),
  );
  await dispatchVoice(page, "稍后发送的指令");
  await expect(stage).toHaveAttribute("data-dock-mode", "pill");
  await page.evaluate(() =>
    window.__devAnywhereE2E!.socket!.emitJson({
      type: "pending_approvals_push",
      sessionId: "voice-input-sess",
      approvals: [],
    }),
  );
  await expect(stage.locator('[data-slot="voice-pilot-pending"]')).toContainText("稍后发送的指令");
  await page.evaluate(() =>
    window.__devAnywhereE2E!.voice.emit({ type: "error", error: "连接已断开，请重试" }),
  );
  await expect(stage).toHaveAttribute("data-dock-mode", "pad");
  await expect(stage.getByRole("button", { name: "重试" })).toContainText("连接已断开，请重试");
  await stage.getByRole("button", { name: "重试" }).click();
  await expect(stage).toHaveAttribute("data-phase", "listening");
  await stage.getByRole("button", { name: "结束语音" }).click();
  expect((await sentFakeRelayMessages(page)).some((msg) => msg.type === "user_input")).toBe(false);
});

test("a voice error keeps the native Cursor plan actionable until it is resolved", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await openVoiceChat(page, BASE_URL);
  const stage = await startVoiceChat(page);
  await page.evaluate(() => {
    const { socket, voice } = window.__devAnywhereE2E!;
    socket!.emitJson({
      type: "pending_approvals_push",
      sessionId: "voice-input-sess",
      approvals: [
        {
          requestId: "plan-1",
          toolName: "CreatePlan",
          input: {},
          cursorPrompt: { type: "create_plan", name: "重连计划", plan: "补齐重连测试" },
        },
      ],
    });
    voice.emit({ type: "error", error: "网络连接断开，请重试" });
  });
  const retry = stage.getByRole("button", { name: "重试" });
  await expect(stage).toHaveAttribute("data-dock-mode", "pill");
  await expect(stage).toHaveCSS("height", "60px");
  await expect(retry).toHaveAccessibleDescription("连接中断 网络连接断开，请重试");
  await expectTouchTarget(retry);
  const card = page.locator('[data-slot="cursor-create-plan-card"]');
  await expect(card).toBeInViewport({ ratio: 0.99 });
  await card.getByRole("button", { name: "接受计划" }).click();
  await expect
    .poll(async () =>
      (await sentFakeRelayMessages(page)).find((msg) => msg.type === "tool_approve"),
    )
    .toMatchObject({
      sessionId: "voice-input-sess",
      payload: { toolId: "plan-1", cursorAnswer: { type: "create_plan", outcome: "accepted" } },
    });
  await page.evaluate(() =>
    window.__devAnywhereE2E!.socket!.emitJson({
      type: "pending_approvals_push",
      sessionId: "voice-input-sess",
      approvals: [],
    }),
  );
  await expect(stage).toHaveAttribute("data-dock-mode", "pad");
  await expect(retry).toContainText("网络连接断开，请重试");
  await retry.click();
  await expect(stage).toHaveAttribute("data-phase", "listening");
  await stage.getByRole("button", { name: "结束语音" }).click();
});

test("Voice Pilot speaks numbered options and submits the selected Cursor answer on the wire", async ({
  page,
}) => {
  await openVoiceChat(page, BASE_URL);
  const stage = await startVoiceChat(page);
  await page.evaluate(() => {
    const msg = {
      type: "pending_approvals_push",
      sessionId: "voice-input-sess",
      approvals: [
        {
          requestId: "question-one",
          toolName: "AskQuestion",
          input: {},
          cursorPrompt: {
            type: "ask_question",
            questions: [
              {
                id: "storage",
                prompt: "存在哪里？",
                options: [
                  { id: "cloud", label: "云端" },
                  { id: "local", label: "本地" },
                ],
              },
            ],
          },
        },
      ],
    };
    window.__devAnywhereE2E!.socket!.emitJson(msg);
    window.__devAnywhereE2E!.socket!.emitJson(msg);
  });
  await expect(stage).toHaveAttribute("data-dock-mode", "pill");
  const card = page.locator('[data-slot="cursor-ask-question-card"]');
  await expect(card).toBeInViewport({ ratio: 0.99 });
  await expect(card).toContainText("存在哪里？");
  await expect(card).toContainText("本地");
  const spoken = await page.evaluate(() =>
    window.__devAnywhereE2E!.voice.sent.filter(
      (data) => typeof data === "string" && JSON.parse(data).kind === "approval",
    ),
  );
  expect(spoken).toHaveLength(1);
  expect(spoken[0]).toContain("第1项：云端；第2项：本地");
  await page.evaluate(() => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_speech_started", interrupted: true });
    voice.emit({
      type: "copilot_action",
      action: { kind: "resolve_approval", decision: "approve", optionIndex: 2 },
    });
  });
  await expect
    .poll(async () =>
      (await sentFakeRelayMessages(page)).find((msg) => msg.type === "tool_approve"),
    )
    .toEqual({
      type: "tool_approve",
      sessionId: "voice-input-sess",
      payload: {
        toolId: "question-one",
        cursorAnswer: {
          type: "ask_question",
          outcome: "answered",
          answers: [{ questionId: "storage", selectedOptionIds: ["local"] }],
        },
      },
    });
  await stage.getByRole("button", { name: "结束语音" }).click();
});

test("Voice Pilot exposes both sync credentials above the desktop settings footer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openVoiceChat(page, BASE_URL);
  await page.locator('[data-slot="sidebar-settings-trigger"]').click();
  await page.getByRole("button", { name: "Voice Pilot" }).click();
  const panel = page.locator('[data-slot="voice-settings-panel"]');
  await expect(panel.getByLabel("AppID")).toBeEnabled();
  await panel.getByText("同步我的复刻音色（可选）").click();
  await expect(panel.getByLabel("AccessKey ID")).toBeInViewport({ ratio: 0.99 });
  await expect(panel.getByLabel("SecretAccessKey")).toBeInViewport({ ratio: 0.99 });
  await expect(panel.getByRole("button", { name: "保存", exact: true })).toBeInViewport({
    ratio: 0.99,
  });
});
test("Voice Pilot desktop window follows live and held drafts and shares theme and voice controls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openVoiceChat(page, BASE_URL);
  const stage = await startVoiceChat(page);
  const minimize = stage.locator('[data-slot="voice-pilot-minimize"]');
  const capsule = page.locator('[data-slot="voice-pilot-floating"]');
  if (!(await page.evaluate(() => "documentPictureInPicture" in window))) {
    await minimize.click();
    await expect(capsule).toBeVisible();
    await capsule.locator('[data-slot="voice-pilot-stop"]').click();
    return;
  }
  const [pip] = await Promise.all([page.context().waitForEvent("page"), minimize.click()]);
  // Playwright applies the context's emulated viewport to every new page.
  await pip.setViewportSize({ width: 340, height: 220 });
  const panel = pip.locator('[data-slot="voice-pilot-pip"]');
  await expect(panel).toContainText("voice-input-sess");
  await expect(panel).toContainText("Agent 空闲");
  await expect(panel).toHaveCSS("display", "flex");
  await expect(capsule).toHaveCount(0);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await expect(pip.locator("html")).toHaveAttribute("data-theme", "dark");
  await expectNoHorizontalDocumentOverflow(pip);
  await expect(pip).toHaveTitle("DEV Anywhere 实时语音");
  const draft = pip.locator('[data-slot="voice-pilot-user-transcript"]');
  const send = pip.locator('[data-slot="voice-pilot-send-held"]');
  const text = "具体来说，我想先看看接口的超时配置。\n".repeat(4) + "先别改代码。";
  await page.evaluate((text) => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_speech_started", interrupted: false });
    voice.emit({ type: "user_transcript", text, final: false });
  }, text);
  await expect(draft).toHaveText(text);
  await expect(send).toBeVisible();
  await expect(send).toBeEnabled();
  await expectTouchTarget(pip.locator('[data-slot="voice-pilot-discard-draft"]'));
  await page.evaluate((text) => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_transcript", text, final: true });
    voice.emit({ type: "copilot_action", action: { kind: "chat" } });
  }, text);
  await expect(send).toHaveText("发送");
  await expectTouchTarget(send);
  await expect(draft).toHaveCSS("height", "40px");
  await expect(draft).toHaveCSS("line-height", "20px");
  expect(
    await draft.evaluate((el) => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop)),
  ).toBeLessThanOrEqual(1);
  await expectNoHorizontalDocumentOverflow(pip);
  await expect(send).toBeInViewport({ ratio: 0.99 });
  await send.click();
  expect(
    await page.evaluate(() =>
      window.__devAnywhereE2E!.voice.sent.some(
        (data) => typeof data === "string" && JSON.parse(data).type === "flush_pending",
      ),
    ),
  ).toBe(true);
  await dispatchVoice(page, text);
  await expect(draft).toHaveCount(0);
  await expect(pip.locator('[data-slot="voice-pilot-pip"]')).toHaveAttribute(
    "data-phase",
    "listening",
  );

  const pause = panel.getByRole("button", { name: "静音" });
  const end = panel.getByRole("button", { name: "结束语音" });
  await expect(pause).toBeInViewport({ ratio: 0.99 });
  await expect(end).toBeInViewport({ ratio: 0.99 });
  const pauseBox = await pause.boundingBox();
  const endBox = await end.boundingBox();
  expect(Math.abs((pauseBox?.width ?? 0) - (endBox?.width ?? 100))).toBeLessThanOrEqual(2);
  await expect
    .poll(async () =>
      (await sentFakeRelayMessages(page)).filter((msg) => msg.type === "user_input"),
    )
    .toHaveLength(1);
  await pause.click();
  await expect(panel).toHaveAttribute("data-phase", "paused");
  await panel.getByRole("button", { name: "取消静音" }).click();
  await expect(panel).toHaveAttribute("data-phase", "listening");
  await Promise.all([pip.waitForEvent("close"), end.click()]);
  await expect(capsule).toHaveCount(0);
  expect(await page.evaluate(() => window.__voiceMic!.track?.readyState)).toBe("ended");
});
test("Voice Pilot announces and approves only the bound session while another chat is visible", async ({
  page,
}) => {
  await openVoiceChat(page, BASE_URL);
  const stage = await startVoiceChat(page);
  await stage.locator('[data-slot="voice-pilot-minimize"]').click();
  await visitSessionFromList(page, "test-sess");
  const capsule = page.locator('[data-slot="voice-pilot-floating"]');
  await expect(capsule).toBeVisible();
  await page.evaluate((version) => {
    const socket = window.__devAnywhereE2E!.socket!;
    for (const sessionId of ["test-sess", "voice-input-sess"]) {
      socket.emitJson({
        type: "assistant_message",
        seq: Date.now(),
        sessionId,
        version,
        source: "proxy",
        timestamp: Date.now(),
        payload: {
          turnId: sessionId + "-answer",
          revision: 1,
          text: "已完成 " + sessionId,
          status: "completed",
        },
      });
      socket.emitJson({ type: "turn_result", sessionId, success: true, isError: false });
      socket.emitJson({
        type: "pending_approvals_push",
        sessionId,
        approvals: [
          {
            requestId: sessionId + "-action",
            toolName: "Bash",
            input: { command: "pnpm test " + sessionId },
          },
        ],
      });
    }
  }, MESSAGE_ENVELOPE_VERSION);
  const spoken = () =>
    page.evaluate(() =>
      window.__devAnywhereE2E!.voice.sent.flatMap((data) => {
        if (typeof data !== "string") return [];
        const event = JSON.parse(data);
        return event.type === "agent_event" ? [event] : [];
      }),
    );
  await expect.poll(spoken).toEqual([
    { type: "agent_event", kind: "result", content: "已完成 voice-input-sess" },
    {
      type: "agent_event",
      kind: "approval",
      content: expect.stringContaining("pnpm test voice-input-sess"),
    },
  ]);
  await page.evaluate(() => {
    const voice = window.__devAnywhereE2E!.voice;
    voice.emit({ type: "user_speech_started", interrupted: false });
    voice.emit({
      type: "copilot_action",
      action: { kind: "resolve_approval", decision: "approve" },
    });
  });
  await expect
    .poll(async () => (await sentFakeRelayMessages(page)).filter((m) => m.type === "tool_approve"))
    .toEqual([
      {
        type: "tool_approve",
        sessionId: "voice-input-sess",
        payload: { toolId: "voice-input-sess-action", whitelistTool: false },
      },
    ]);
  await expect(page).toHaveURL(/#\/chat\/test-sess/);
  await capsule.locator('[data-slot="voice-pilot-stop"]').click();
});

test("Voice Pilot replaces an ended input on focus and retries denied recovery on the same socket", async ({
  page,
}) => {
  await openVoiceChat(page, BASE_URL);
  const stage = await startVoiceChat(page);
  await page.evaluate(() => {
    window.__voiceMic!.track!.stop();
    window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(() => page.evaluate(() => window.__voiceMic!.opens)).toBe(2);
  await expect(stage).toHaveAttribute("data-phase", "listening");
  await page.evaluate(() => {
    const media = navigator.mediaDevices;
    const original = media.getUserMedia;
    media.getUserMedia = async () => {
      media.getUserMedia = original;
      throw new DOMException("activation required", "NotAllowedError");
    };
    window.__voiceMic!.track!.stop();
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(stage).toContainText("返回前台后请轻触恢复麦克风");
  await expect(stage).toHaveAttribute("data-phase", "error");
  await stage.getByRole("button", { name: "重试" }).click();
  await expect(stage).toHaveAttribute("data-phase", "listening");
  expect(await page.evaluate(() => window.__voiceMic!.opens)).toBe(3);
  expect(
    await page.evaluate(() => window.__devAnywhereE2E!.events.filter((e) => e === "voice:open")),
  ).toHaveLength(1);
  const frames = () =>
    page.evaluate(
      () =>
        window.__devAnywhereE2E!.voice.sent.filter(
          (data) => data instanceof Uint8Array && data.some((x) => x !== 0),
        ).length,
    );
  const previous = await frames();
  await expect.poll(frames).toBeGreaterThan(previous);
  await stage.locator('[data-slot="voice-pilot-stop"]').click();
});
