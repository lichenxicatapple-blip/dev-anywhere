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

  it("waits for a second spoken code point during playback and skips withdrawn noise", () => {
    const { turns, messages, cancel, clean } = fixture(true);
    turns.setContext({ ...context, ttsPlaying: true });
    turns.onResult("啊！", false);
    turns.onResult("", true);
    turns.onResult("𠮷。", false);
    expect(messages).toEqual([]);
    expect(cancel).not.toHaveBeenCalled();
    expect(clean).not.toHaveBeenCalled();
    turns.onResult("𠮷野", false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(messages.map((m) => m.type)).toEqual(["user_speech_started", "user_transcript"]);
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
        context,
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
      context,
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
      context,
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
      ...context,
      lastAssistantText: "要继续吗？",
      ttsPlaying: false,
    });
    turns.setContext(context);
    turns.onResult("嗯。", true);
    await turns.flushPending();
    expect(clean.mock.calls[1][1]).toEqual({
      ...context,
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
      context,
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
});
