import type { VoiceCopilotAction, VoiceRealtimeServerMessage } from "@dev-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fallbackAction, type ArkCleaner } from "./ark-cleaner.js";
import { RealtimeTurns } from "./realtime-turns.js";

const raw = "我就感觉好像第一步就没有说的特别的清楚，就是我就不是特别懂。";
const context = { agentBusy: false, pendingApproval: null };
function fixture(enabled = false, isSpeaking?: () => boolean) {
  const messages: VoiceRealtimeServerMessage[] = [];
  const log = vi.fn();
  const cancel = vi.fn(() => true);
  const clean = vi.fn<ArkCleaner["clean"]>(async (text) => fallbackAction(text));
  const turns = new RealtimeTurns(
    (msg) => messages.push(msg),
    { clean, enabled },
    cancel,
    log,
    isSpeaking,
  );
  const finals = () =>
    messages.filter((message) => message.type === "copilot_action" && message.replyId);
  return { messages, turns, clean, cancel, log, finals };
}

describe("streaming dictation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const defaultCtx = {
    agentBusy: false,
    pendingApproval: null,
    approvalId: null,
    lastAssistantText: null,
    ttsPlaying: false,
    playbackId: null,
    speaker: "unknown",
    lastPrimaryCommand: null,
  };

  it("defers all interim speech during playback until definite + Ark verdict", async () => {
    const { turns, messages, cancel, clean } = fixture(true);
    turns.setContext({ ...context, ttsPlaying: true, playbackId: "pb-1" });
    turns.onResult("啊！", false);
    turns.onResult("", true);
    turns.onResult("𠮷。", false);
    turns.onResult("𠮷野", false);
    expect(messages).toEqual([]);
    expect(cancel).not.toHaveBeenCalled();
    expect(clean).not.toHaveBeenCalled();
    clean.mockResolvedValueOnce({ kind: "ignore", transcript: "𠮷野" });
    turns.onResult("𠮷野", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
  });

  it("classifies single finals silently and interrupts only for valid speech", async () => {
    const { turns, messages, cancel, clean } = fixture(true, () => true);
    turns.setContext({ ...context, agentBusy: true });
    clean
      .mockResolvedValueOnce({ kind: "ignore", transcript: "啊。" })
      .mockResolvedValueOnce({ kind: "abort_agent" });
    turns.onResult("啊。", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(clean.mock.calls[0][1].ttsPlaying).toBe(true);
    expect(messages).toEqual([]);
    expect(cancel).not.toHaveBeenCalled();
    turns.onResult("停！", true);
    expect(messages).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledOnce();
    expect(messages.map((m) => m.type)).toEqual([
      "user_speech_started",
      "user_transcript",
      "user_speech_ended",
      "copilot_action",
    ]);
    expect(messages[1]).toMatchObject({ text: "停！", final: true });
    expect(messages[3]).toMatchObject({ action: { kind: "abort_agent" } });
  });

  it("does not defer single interim characters outside playback or while extending a draft", () => {
    const { turns, messages, cancel } = fixture(true);
    turns.onResult("一", false);
    expect(messages[1]).toMatchObject({ type: "user_transcript", text: "一", final: false });
    turns.onResult("一句", true);
    turns.setContext({ ...context, ttsPlaying: true });
    turns.onResult("再", false);
    expect(messages.at(-1)).toMatchObject({ type: "user_transcript", text: "再", final: false });
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("does not interrupt playback for a discarded in-flight single syllable", async () => {
    const { turns, messages, cancel, clean } = fixture(true);
    turns.setContext({ ...context, ttsPlaying: true });
    turns.onResult("停", true);
    turns.discardPending();
    await vi.advanceTimersByTimeAsync(0);
    expect(clean.mock.calls[0][2].aborted).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
  });

  it.each(["settling", "cleaning", "paused"])(
    "discards a %s draft and rejects late cleanup",
    async (phase) => {
      const { turns, clean, finals } = fixture(true);
      let resolve!: (action: VoiceCopilotAction) => void;
      if (phase === "cleaning")
        clean.mockImplementationOnce(
          () =>
            new Promise((done) => {
              resolve = done;
            }),
        );
      turns.onResult("不要发送", true);
      if (phase === "paused") turns.setPaused(true);
      if (phase === "cleaning") await vi.advanceTimersByTimeAsync(550);
      turns.discardPending();
      if (phase === "cleaning") {
        expect(clean.mock.calls[0][2].aborted).toBe(true);
        resolve(fallbackAction("不要发送"));
      }
      turns.setPaused(false);
      await turns.flushPending(true);
      await vi.advanceTimersByTimeAsync(2000);
      expect(clean).toHaveBeenCalledTimes(phase === "cleaning" ? 1 : 0);
      expect(finals()).toEqual([]);
    },
  );

  it("suppresses a discarded breath through its final and accepts the next one normally", async () => {
    const { turns, messages, clean, finals } = fixture();
    turns.onResult("前文", true);
    turns.onResult("旁人", false);
    await turns.flushPending(true);
    turns.discardPending();
    turns.discardPending();
    const count = messages.length;
    turns.onResult("旁人说话", false);
    turns.onResult("旁人说话。", true);
    expect(messages).toHaveLength(count);
    turns.onResult("下一句", true);
    expect(messages[count]).toMatchObject({ type: "user_speech_started" });
    expect(clean).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1200);
    expect(finals()).toMatchObject([{ action: { kind: "dispatch", text: "下一句" } }]);
  });

  it.each([true, false])(
    "uses the final words immediately for a tap during the first breath (Ark=%s)",
    async (enabled) => {
      const { turns, clean, finals } = fixture(enabled);
      turns.onResult("检查重", false);
      await turns.flushPending(true);
      await turns.flushPending(true);
      turns.onResult("检查重连", false);
      await vi.advanceTimersByTimeAsync(2000);
      expect(clean).not.toHaveBeenCalled();
      turns.onResult("检查重连逻辑。", true);
      expect(clean).toHaveBeenCalledExactlyOnceWith(
        "检查重连逻辑。",
        defaultCtx,
        expect.any(AbortSignal),
        true,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(finals()).toMatchObject([{ action: { kind: "dispatch", text: "检查重连逻辑。" } }]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(clean).toHaveBeenCalledOnce();
    },
  );

  it.each(["再跑测试", ""])("flushes the prior draft with the final tail %s", async (tail) => {
    const { turns, clean } = fixture(true);
    turns.onResult("检查文件", true);
    turns.onResult("再", false);
    await turns.flushPending(true);
    expect(clean).not.toHaveBeenCalled();
    turns.onResult(tail, true);
    expect(clean).toHaveBeenCalledExactlyOnceWith(
      tail ? "检查文件，再跑测试" : "检查文件",
      defaultCtx,
      expect.any(AbortSignal),
      true,
    );
  });

  it.each(["retracted", "paused", "closed"])("discards the pending tap when %s", async (reason) => {
    const { turns, clean } = fixture(true);
    turns.onResult("嗯", false);
    await turns.flushPending(true);
    if (reason === "closed") {
      turns.close();
      turns.onResult("上一句", true);
      await vi.advanceTimersByTimeAsync(2000);
      expect(clean).not.toHaveBeenCalled();
      return;
    }
    if (reason === "paused") {
      turns.setPaused(true);
      await turns.flushPending(true);
      turns.setPaused(false);
    } else turns.onResult("", true);
    turns.onResult("下一句", true);
    await vi.advanceTimersByTimeAsync(549);
    expect(clean).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(clean).toHaveBeenCalledExactlyOnceWith(
      "下一句",
      defaultCtx,
      expect.any(AbortSignal),
      false,
    );
  });

  it("releases a discarded breath on pause even when its last frame never arrives", async () => {
    const { turns, finals } = fixture();
    turns.onResult("打断", false);
    turns.discardPending();
    turns.setPaused(true);
    turns.setPaused(false);
    turns.onResult("恢复", true);
    await turns.flushPending(true);
    expect(finals()).toMatchObject([{ action: { kind: "dispatch", text: "恢复" } }]);
  });

  it("holds a semantic fragment without polling and merges the next breath", async () => {
    const { turns, clean, finals, log } = fixture(true);
    clean.mockResolvedValueOnce({ kind: "chat" });
    turns.onResult("如果完全没有经验的话", true);
    await vi.advanceTimersByTimeAsync(550);
    expect(finals()).toMatchObject([{ action: { kind: "chat" } }]);
    expect(log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "copilot_action",
        rawTranscript: "如果完全没有经验的话",
        action: { kind: "chat" },
      }),
    );
    await vi.advanceTimersByTimeAsync(30000);
    expect(clean).toHaveBeenCalledOnce();
    turns.onResult("怎么入门？", true);
    await vi.advanceTimersByTimeAsync(550);
    expect(finals().at(-1)).toMatchObject({
      action: {
        kind: "dispatch",
        rawTranscript: "如果完全没有经验的话，怎么入门？",
      },
    });
  });

  it("manual send after an Ark hold dispatches the retained text exactly once", async () => {
    const { turns, finals, clean } = fixture(true);
    clean.mockResolvedValueOnce({ kind: "chat" });
    turns.onResult("就是。", true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(finals()).toMatchObject([{ action: { kind: "chat" } }]);
    await turns.flushPending(true);
    await turns.flushPending(true);
    expect(finals()).toMatchObject([
      { action: { kind: "chat" } },
      { action: { kind: "dispatch", text: "就是。" } },
    ]);
  });

  it("a manual tap replaces in-flight auto cleanup and ignores a late incomplete result", async () => {
    const { turns, clean, finals } = fixture(true);
    let finish!: (result: VoiceCopilotAction) => void;
    clean.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    turns.onResult("就是。", true);
    await vi.advanceTimersByTimeAsync(550);
    const automatic = clean.mock.calls[0][2];
    const first = turns.flushPending(true);
    const repeated = turns.flushPending(true);
    expect(automatic.aborted).toBe(true);
    expect(clean.mock.calls.map((call) => call[3])).toEqual([false, true]);
    expect(clean.mock.calls[1][2].aborted).toBe(false);
    finish({ kind: "chat" });
    await Promise.all([first, repeated]);
    expect(finals()).toMatchObject([{ action: { kind: "dispatch", text: "就是。" } }]);
  });

  it.each(["", "检查文件"])("closes a DDC retraction and resumes draft %s", async (draft) => {
    const { turns, messages, clean, finals } = fixture();
    turns.onResult("", true);
    expect(messages).toEqual([]);
    if (draft) turns.onResult(draft, true);
    turns.onResult("嗯", false);
    turns.onResult("", false);
    turns.onResult("", true);
    const questionId = expect.any(String);
    const action = draft ? { kind: "chat" } : { kind: "ignore", transcript: "" };
    expect(messages.slice(-3)).toEqual([
      { type: "user_transcript", questionId, text: "", final: true },
      { type: "user_speech_ended", questionId },
      { type: "copilot_action", questionId, action },
    ]);
    await vi.advanceTimersByTimeAsync(1200);
    expect(clean).toHaveBeenCalledTimes(draft ? 1 : 0);
    if (draft) expect(finals()).toMatchObject([{ action: { kind: "dispatch", text: draft } }]);
  });

  it("only interrupts on the first real word and submits a statement once without assistant audio or text", async () => {
    const { turns, clean, cancel, log, messages } = fixture();
    turns.onResult("  ", false);
    expect(cancel).not.toHaveBeenCalled();
    turns.onResult("我就感觉", false);
    turns.onResult(raw, true);
    expect(cancel).toHaveBeenCalledOnce();
    const questionId = expect.any(String);
    expect(messages).toEqual([
      { type: "user_speech_started", questionId, interrupted: true },
      { type: "user_transcript", questionId, text: "我就感觉", final: false },
      { type: "user_transcript", questionId, text: raw, final: true },
      { type: "user_speech_ended", questionId },
      { type: "copilot_action", questionId, action: { kind: "chat" } },
    ]);
    await vi.advanceTimersByTimeAsync(1199);
    expect(clean).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const action = { kind: "dispatch", text: raw, rawTranscript: raw };
    expect(messages).toHaveLength(6);
    expect(messages[5]).toEqual({
      type: "copilot_action",
      questionId: messages[4].type === "copilot_action" && messages[4].questionId,
      replyId: expect.any(String),
      action,
    });
    expect(log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "copilot_action",
        rawTranscript: raw,
        action,
      }),
    );
    await turns.flushPending();
    expect(clean).toHaveBeenCalledOnce();
  });

  it("merges consecutive breaths across the original timer and cancels cleanup already in flight", async () => {
    const { turns, clean, finals } = fixture();
    let settle!: (action: VoiceCopilotAction) => void;
    clean.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    turns.onResult("检查文件", true);
    await vi.advanceTimersByTimeAsync(1000);
    turns.onResult("然后", false);
    await vi.advanceTimersByTimeAsync(500);
    expect(clean).not.toHaveBeenCalled();
    turns.onResult("然后，跑测试。", true);
    await vi.advanceTimersByTimeAsync(1200);
    const [combined, , signal] = clean.mock.calls[0];
    expect(combined).toBe("检查文件，然后，跑测试。");
    turns.onResult("别提交", false);
    expect(signal.aborted).toBe(true);
    settle({ kind: "dispatch", text: "旧请求", rawTranscript: combined });
    await vi.advanceTimersByTimeAsync(0);
    expect(finals()).toEqual([]);
    turns.onResult("别提交", true);
    await Promise.all([turns.flushPending(), turns.flushPending()]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(clean).toHaveBeenCalledTimes(2);
    expect(finals()).toMatchObject([
      { action: { kind: "dispatch", rawTranscript: combined + "别提交" } },
    ]);
  });

  it.each([
    [true, true, null, "停下", "abort_agent", 200],
    [true, false, "选一个", "第二项", "resolve_approval", 200],
    [true, false, null, "停下", "dispatch", 550],
    [true, true, null, "请先帮我看看这个报错是怎么回事", "dispatch", 550],
    [false, false, null, "前方左转", "dispatch", 1200],
    [false, true, null, "停下", "dispatch", 1200],
  ] as const)(
    "applies the correct settle time to %s %s %s %s",
    async (enabled, agentBusy, pendingApproval, text, kind, delay) => {
      const { turns, clean, finals } = fixture(enabled);
      if (kind === "abort_agent") clean.mockResolvedValueOnce({ kind });
      if (kind === "resolve_approval")
        clean.mockResolvedValueOnce({ kind, decision: "approve", optionIndex: 2 });
      turns.setContext({ agentBusy, pendingApproval });
      turns.onResult(text, true);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(clean).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(finals()).toMatchObject([{ action: { kind } }]);
      turns.setContext(context);
      turns.onResult("下一句", true);
      await turns.flushPending();
      expect(finals().at(-1)).toMatchObject({
        action: { rawTranscript: "下一句" },
      });
    },
  );

  it("uses the newest completed reply at cleanup time and can clear it", async () => {
    const { turns, clean } = fixture(true);
    turns.setContext({ ...context, lastAssistantText: "先看第一步。" });
    turns.onResult("嗯。", true);
    turns.setContext({ ...context, lastAssistantText: "要继续吗？", ttsPlaying: false });
    await turns.flushPending();
    expect(clean.mock.calls[0][1]).toEqual({
      ...defaultCtx,
      lastAssistantText: "要继续吗？",
      ttsPlaying: false,
    });
    turns.setContext(context);
    turns.onResult("嗯。", true);
    await turns.flushPending();
    expect(clean.mock.calls[1][1]).toEqual({
      ...defaultCtx,
      lastAssistantText: null,
      ttsPlaying: false,
    });
  });

  it("invalidates a decision if the pending card changes while classifying", async () => {
    const { turns, finals, clean } = fixture(true);
    clean.mockResolvedValueOnce({ kind: "resolve_approval", decision: "approve" });
    turns.setContext({ ...context, pendingApproval: "授权一" });
    turns.onResult("允许", true);
    const done = turns.flushPending();
    turns.setContext({ ...context, pendingApproval: "授权二" });
    await done;
    expect(finals()).toMatchObject([{ action: { kind: "ignore" } }]);
  });

  it("drops an unfinished breath on pause, reschedules the final draft and starts fresh speech", async () => {
    const { turns, messages, clean } = fixture(true);
    turns.onResult("保留这句", true);
    turns.onResult("未说完", false);
    expect(turns.isActive()).toBe(true);
    turns.setPaused(true);
    expect(turns.isActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(clean).not.toHaveBeenCalled();
    turns.setPaused(false);
    await vi.advanceTimersByTimeAsync(550);
    expect(clean).toHaveBeenCalledExactlyOnceWith(
      "保留这句",
      defaultCtx,
      expect.any(AbortSignal),
      false,
    );
    messages.length = 0;
    turns.onResult("新一句", false);
    expect(messages.map(({ type }) => type)).toEqual(["user_speech_started", "user_transcript"]);
  });

  it("retains a draft across pause, recovers failed cleanup and never submits after closing", async () => {
    const { turns, clean, finals } = fixture();
    turns.onResult("我我说的话", true);
    turns.setPaused(true);
    turns.onResult("不应录制", true);
    await turns.flushPending();
    await vi.advanceTimersByTimeAsync(2000);
    expect(clean).not.toHaveBeenCalled();
    turns.setPaused(false);
    clean.mockRejectedValueOnce(new Error("offline"));
    await turns.flushPending();
    expect(finals()).toMatchObject([
      {
        action: {
          kind: "dispatch",
          text: "我我说的话",
          rawTranscript: "我我说的话",
        },
      },
    ]);
    turns.onResult("不再提交", true);
    const pending = turns.flushPending();
    turns.close();
    await pending;
    expect(clean.mock.calls[1][2].aborted).toBe(true);
    expect(finals()).toHaveLength(1);
  });

  it("blocks same-text approval card swaps via approvalId and suppresses late user_speech_started", async () => {
    const { turns, messages, clean, finals } = fixture(true);
    let resolve!: (action: VoiceCopilotAction) => void;
    clean.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    turns.setContext({
      ...context,
      pendingApproval: "是否允许执行？",
      approvalId: "req-A:0",
      ttsPlaying: true,
      playbackId: "pb-1",
    });
    turns.onFinalBatch([{ text: "好", speakerId: "2", durationMs: 700 }]);
    await vi.advanceTimersByTimeAsync(0);
    turns.setContext({
      ...context,
      pendingApproval: "是否允许执行？",
      approvalId: "req-B:0",
      ttsPlaying: true,
      playbackId: "pb-1",
    });
    resolve({ kind: "resolve_approval", decision: "approve" });
    await vi.advanceTimersByTimeAsync(0);
    expect(finals()).toEqual([]);
    expect(messages).toEqual([]);
  });

  it("drops an entire discarded batch, splits mixed speakers, and guards playback on Ark errors", async () => {
    const { turns, clean, cancel, finals } = fixture(true);
    turns.onResult("杂音", false);
    turns.discardPending();
    turns.onFinalBatch([
      { text: "第一段", speakerId: "1" },
      { text: "第二段", speakerId: "1" },
    ]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(clean).not.toHaveBeenCalled();

    cancel.mockClear();
    turns.setContext({ ...context, ttsPlaying: true, playbackId: "pb-2" });
    clean.mockRejectedValueOnce(new Error("timeout"));
    turns.onFinalBatch([{ text: "啊。", speakerId: "2", durationMs: 500 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).not.toHaveBeenCalled();
    expect(finals()).toEqual([]);

    clean
      .mockResolvedValueOnce({
        kind: "dispatch",
        text: "帮我检查手机布局问题",
        rawTranscript: "帮我检查手机布局问题",
      })
      .mockResolvedValueOnce({ kind: "ignore", transcript: "前方右转" });
    turns.setContext({ ...context, ttsPlaying: false, speakerLockEnabled: true });
    turns.onFinalBatch([
      { text: "帮我检查手机布局问题", speakerId: "2", durationMs: 2000 },
      { text: "前方右转", speakerId: "1", durationMs: 1500 },
    ]);
    await vi.advanceTimersByTimeAsync(600);
    expect(clean.mock.calls[1][0]).toBe("帮我检查手机布局问题");
    expect(clean.mock.calls[1][1].speaker).toBe("unknown");
    await vi.advanceTimersByTimeAsync(600);
    expect(clean.mock.calls[2][0]).toBe("前方右转");
    expect(clean.mock.calls[2][1].speaker).toBe("other");
  });

  it("handles stop_speaking with targeted playbackId and soft-lock 2-streak switch", async () => {
    const states: Array<{ asrEpoch: number; locked: boolean }> = [];
    const messages: VoiceRealtimeServerMessage[] = [];
    const cancel = vi.fn(() => true);
    const clean = vi.fn<ArkCleaner["clean"]>(async (text) => ({
      kind: "dispatch",
      text,
      rawTranscript: text,
    }));
    const turns = new RealtimeTurns(
      (msg) => messages.push(msg),
      { clean, enabled: true },
      cancel,
      undefined,
      undefined,
      undefined,
      () => "pb-9",
      (s) => states.push(s),
    );
    turns.resetEpoch(1);
    turns.setContext({ ...context, speakerLockEnabled: true });
    turns.onFinalBatch([{ text: "帮我检查手机端键盘布局", speakerId: "2", durationMs: 2000 }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(states.at(-1)).toEqual({ asrEpoch: 1, locked: true });

    // First command from "other" passes immediately without flipping lock.
    turns.onFinalBatch([{ text: "帮我查看一下登录接口", speakerId: "3", durationMs: 2000 }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(clean.mock.calls.at(-1)?.[1].speaker).toBe("other");

    // Second consecutive strong command promotes "3" to primary.
    turns.onFinalBatch([{ text: "顺便运行一下单元测试吧", speakerId: "3", durationMs: 2000 }]);
    await vi.advanceTimersByTimeAsync(600);
    turns.onFinalBatch([{ text: "好", speakerId: "3", durationMs: 600 }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(clean.mock.calls.at(-1)?.[1].speaker).toBe("primary");

    // Targeted stop_speaking during playback cancels pb-9 and leaves pending intact.
    turns.setContext({
      ...context,
      ttsPlaying: true,
      playbackId: "pb-9",
      speakerLockEnabled: true,
    });
    clean.mockResolvedValueOnce({ kind: "stop_speaking", playbackId: "pb-9" });
    turns.onFinalBatch([{ text: "闭嘴", speakerId: "3", durationMs: 700 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledWith("pb-9");
    expect(messages.at(-1)).toMatchObject({
      type: "copilot_action",
      action: { kind: "stop_speaking", playbackId: "pb-9" },
    });

    // Epoch reset clears soft-lock.
    turns.resetEpoch(2);
    expect(states.at(-1)).toEqual({ asrEpoch: 2, locked: false });
  });

  it("leaves speaker role unknown when speakerLockEnabled is off and clears lock on disable", async () => {
    const states: Array<{ asrEpoch: number; locked: boolean }> = [];
    const clean = vi.fn<ArkCleaner["clean"]>(async (text) => ({
      kind: "dispatch",
      text,
      rawTranscript: text,
    }));
    const turns = new RealtimeTurns(
      () => {},
      { clean, enabled: true },
      () => false,
      undefined,
      undefined,
      undefined,
      undefined,
      (s) => states.push(s),
    );
    turns.resetEpoch(1);
    turns.onFinalBatch([{ text: "帮我检查手机端键盘布局", speakerId: "2", durationMs: 2000 }]);
    await vi.advanceTimersByTimeAsync(600);
    turns.onFinalBatch([{ text: "前方右转", speakerId: "3", durationMs: 1500 }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(clean.mock.calls.at(-1)?.[1].speaker).toBe("unknown");
    expect(states.some((s) => s.locked)).toBe(false);

    turns.setContext({ ...context, speakerLockEnabled: true });
    turns.onFinalBatch([{ text: "帮我检查手机端键盘布局", speakerId: "2", durationMs: 2000 }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(states.at(-1)).toEqual({ asrEpoch: 1, locked: true });
    turns.setContext({ ...context, speakerLockEnabled: false });
    expect(states.at(-1)).toEqual({ asrEpoch: 1, locked: false });
  });

  it("pins approvalId on first interim during playback, allows Ark-disabled barge-in, advances speaker-split incomplete drafts, and preserves draft on playback controls", async () => {
    // 1. P0: freeze approvalId on first non-empty interim during playback.
    const approvalMsgs: VoiceRealtimeServerMessage[] = [];
    const approvalClean = vi.fn<ArkCleaner["clean"]>(async () => ({
      kind: "resolve_approval",
      decision: "approve",
    }));
    const t0 = new RealtimeTurns(
      (msg) => approvalMsgs.push(msg),
      { clean: approvalClean, enabled: true },
      () => true,
    );
    t0.setContext({
      ...context,
      ttsPlaying: true,
      playbackId: "pb-a",
      pendingApproval: "Run A",
      approvalId: "req-a:0",
    });
    t0.onResult("允", false);
    // Card swaps to B before definite arrives.
    t0.setContext({
      ...context,
      ttsPlaying: true,
      playbackId: "pb-a",
      pendingApproval: "Run B",
      approvalId: "req-b:0",
    });
    t0.onResult("允许", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(approvalMsgs).toEqual([]);

    // 2. P1: Ark disabled during playback allows valid definite speech (non-echo).
    const disabledMsgs: VoiceRealtimeServerMessage[] = [];
    const disabledCancel = vi.fn(() => true);
    const t1 = new RealtimeTurns(
      (msg) => disabledMsgs.push(msg),
      {
        clean: async (raw) => ({ kind: "dispatch", text: raw, rawTranscript: raw }),
        cleanDetailed: async (raw) => ({
          action: { kind: "dispatch", text: raw, rawTranscript: raw },
          status: "disabled",
        }),
        enabled: false,
      },
      disabledCancel,
    );
    t1.setContext({ ...context, ttsPlaying: true, playbackId: "pb-d" });
    t1.onResult("请检查第二个文件", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(disabledCancel).toHaveBeenCalledWith("pb-d");
    expect(disabledMsgs.at(-1)).toMatchObject({
      type: "copilot_action",
      action: { kind: "dispatch", text: "请检查第二个文件" },
    });

    // 3. P1: speaker-boundary incomplete draft advances queue without spinning and restores on ignore.
    const splitClean = vi
      .fn<ArkCleaner["clean"]>()
      .mockResolvedValueOnce({ kind: "chat" })
      .mockResolvedValueOnce({ kind: "ignore", transcript: "旁白" })
      .mockResolvedValueOnce({
        kind: "dispatch",
        text: "先看一下登录页",
        rawTranscript: "先看一下登录页",
      });
    const splitMsgs: VoiceRealtimeServerMessage[] = [];
    const t2 = new RealtimeTurns(
      (msg) => splitMsgs.push(msg),
      { clean: splitClean, enabled: true },
      () => false,
    );
    t2.onFinalBatch([
      { text: "先看一下", speakerId: "1" },
      { text: "旁白", speakerId: "2" },
    ]);
    await vi.advanceTimersByTimeAsync(600);
    expect(splitClean).toHaveBeenCalledTimes(2);
    t2.onFinalBatch([{ text: "登录页", speakerId: "1" }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(splitMsgs.at(-1)).toMatchObject({
      type: "copilot_action",
      action: { kind: "dispatch", text: "先看一下登录页" },
    });

    // 4. P1: replay_last preserves prior draft on Relay side.
    const replayClean = vi
      .fn<ArkCleaner["clean"]>()
      .mockResolvedValueOnce({ kind: "chat" })
      .mockResolvedValueOnce({ kind: "replay_last" })
      .mockResolvedValueOnce({
        kind: "dispatch",
        text: "先看一下",
        rawTranscript: "先看一下",
      });
    const replayMsgs: VoiceRealtimeServerMessage[] = [];
    const t3 = new RealtimeTurns(
      (msg) => replayMsgs.push(msg),
      { clean: replayClean, enabled: true },
      () => false,
    );
    t3.onFinalBatch([{ text: "先看一下", speakerId: "1" }]);
    await vi.advanceTimersByTimeAsync(600);
    t3.onFinalBatch([{ text: "再念一遍", speakerId: "1" }]);
    await vi.advanceTimersByTimeAsync(600);
    t3.flushPending(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(replayMsgs.at(-1)).toMatchObject({
      type: "copilot_action",
      action: { kind: "dispatch", text: "先看一下" },
    });
  });

  it("clears empty-retracted approval snapshot, freezes non-deferred approvalId, restores draft to web, and clears deferred control words", async () => {
    // 1. Empty definite retraction clears prior deferred approval snapshot before card B arrives.
    const rMsgs: VoiceRealtimeServerMessage[] = [];
    const rClean = vi.fn<ArkCleaner["clean"]>(async () => ({
      kind: "resolve_approval",
      decision: "approve",
    }));
    const tA = new RealtimeTurns(
      (msg) => rMsgs.push(msg),
      { clean: rClean, enabled: true },
      () => true,
    );
    tA.setContext({
      ...context,
      ttsPlaying: true,
      playbackId: "pb-1",
      pendingApproval: "Run A",
      approvalId: "req-a:0",
    });
    tA.onResult("啊", false);
    tA.onResult("", true);
    tA.setContext({
      ...context,
      ttsPlaying: true,
      playbackId: "pb-1",
      pendingApproval: "Run B",
      approvalId: "req-b:0",
    });
    tA.onResult("允许", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(rMsgs.at(-1)).toMatchObject({
      type: "copilot_action",
      action: { kind: "resolve_approval", decision: "approve", approvalId: "req-b:0" },
    });

    // 2. Non-deferred utterance freezes approvalId from first speech frame even if card swaps during settle.
    const ndMsgs: VoiceRealtimeServerMessage[] = [];
    const tB = new RealtimeTurns(
      (msg) => ndMsgs.push(msg),
      { clean: rClean, enabled: true },
      () => false,
    );
    tB.setContext({
      ...context,
      ttsPlaying: false,
      pendingApproval: "Run",
      approvalId: "req-1:0",
    });
    tB.onResult("允许", true);
    tB.setContext({
      ...context,
      ttsPlaying: false,
      pendingApproval: "Run",
      approvalId: "req-2:0",
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(ndMsgs.at(-1)).toMatchObject({
      type: "copilot_action",
      action: { kind: "ignore" },
    });

    // 2b. Speaking when no card is visible freezes null, so a card arriving before flush is rejected.
    const ncMsgs: VoiceRealtimeServerMessage[] = [];
    const tNull = new RealtimeTurns(
      (msg) => ncMsgs.push(msg),
      { clean: rClean, enabled: true },
      () => false,
    );
    tNull.setContext({ ...context, ttsPlaying: false, pendingApproval: null, approvalId: null });
    tNull.onResult("允许", true);
    tNull.setContext({
      ...context,
      ttsPlaying: false,
      pendingApproval: "Run B",
      approvalId: "req-b:0",
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(ncMsgs.at(-1)).toMatchObject({
      type: "copilot_action",
      action: { kind: "ignore" },
    });

    // 3. Deferred stop_speaking drops control phrase instead of leaking into next utterance.
    const dClean = vi
      .fn<ArkCleaner["clean"]>()
      .mockResolvedValueOnce({ kind: "stop_speaking", playbackId: "pb-2" })
      .mockResolvedValueOnce({
        kind: "dispatch",
        text: "查看新日志",
        rawTranscript: "查看新日志",
      });
    const dMsgs: VoiceRealtimeServerMessage[] = [];
    const tC = new RealtimeTurns(
      (msg) => dMsgs.push(msg),
      { clean: dClean, enabled: true },
      () => true,
    );
    tC.setContext({ ...context, ttsPlaying: true, playbackId: "pb-2" });
    tC.onResult("停", true);
    await vi.advanceTimersByTimeAsync(0);
    tC.setContext({ ...context, ttsPlaying: false });
    tC.onResult("查看新日志", true);
    await vi.advanceTimersByTimeAsync(600);
    expect(dClean.mock.calls[1][0]).toBe("查看新日志");

    // 4. Restored savedDraft after ignored split utterance re-emits transcript + chat for Web sync.
    const sClean = vi
      .fn<ArkCleaner["clean"]>()
      .mockResolvedValueOnce({ kind: "chat" })
      .mockResolvedValueOnce({ kind: "ignore", transcript: "旁白" });
    const sMsgs: VoiceRealtimeServerMessage[] = [];
    const tD = new RealtimeTurns(
      (msg) => sMsgs.push(msg),
      { clean: sClean, enabled: true },
      () => false,
    );
    tD.onFinalBatch([
      { text: "先看一下", speakerId: "1" },
      { text: "旁白", speakerId: "2" },
    ]);
    await vi.advanceTimersByTimeAsync(600);
    expect(sMsgs.slice(-2)).toMatchObject([
      { type: "user_transcript", text: "先看一下", final: true },
      { type: "copilot_action", action: { kind: "chat" } },
    ]);
  });
});
