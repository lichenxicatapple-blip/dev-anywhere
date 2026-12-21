import { describe, expect, it } from "vitest";
import {
  VoiceCopilotActionSchema,
  VoiceRealtimeClientMessageSchema,
  VoiceRealtimeServerMessageSchema,
} from "../voice-stream.js";

describe("Voice Pilot realtime controls", () => {
  it("distinguishes an idle timeout from recoverable upstream errors", () => {
    const message = { type: "session_ended", reason: "idle_timeout", idleMinutes: 5 };
    expect(VoiceRealtimeServerMessageSchema.parse(message)).toEqual(message);
    for (const override of [
      { reason: "connection_lost" },
      { idleMinutes: 0 },
      { idleMinutes: 1.5 },
    ]) {
      expect(VoiceRealtimeServerMessageSchema.safeParse({ ...message, ...override }).success).toBe(
        false,
      );
    }
  });

  it("preserves explicit playback tones only from the supported set", () => {
    for (const action of [
      { kind: "ignore", transcript: "原话" },
      { kind: "dispatch", text: "问题", rawTranscript: "原话" },
    ]) {
      expect(VoiceCopilotActionSchema.parse({ ...action, tone: "playful" })).toEqual({
        ...action,
        tone: "playful",
      });
      expect(VoiceCopilotActionSchema.safeParse({ ...action, tone: "auto" }).success).toBe(false);
    }
  });
  it("accepts the duplex session controls and distinguishes agent events", () => {
    for (const message of [
      { type: "start", sessionId: "s", sessionTitle: "t" },
      ...["result", "approval", "progress"].map((kind) => ({
        type: "agent_event",
        kind,
        content: "x",
      })),
      { type: "speak_text", content: "你好" },
      { type: "session_context", agentBusy: true, pendingApproval: "是否允许执行？" },
      { type: "session_context", agentBusy: false, pendingApproval: null },
      { type: "session_context", agentBusy: false, pendingApproval: null, lastAssistantText: null },
      {
        type: "session_context",
        agentBusy: false,
        pendingApproval: null,
        lastAssistantText: "要继续吗？",
        ttsPlaying: true,
      },
      { type: "pause" },
      { type: "resume" },
      { type: "flush_pending" },
      { type: "discard_pending" },
      { type: "stop" },
    ]) {
      expect(VoiceRealtimeClientMessageSchema.parse(message)).toEqual(message);
    }
    expect(
      VoiceRealtimeClientMessageSchema.safeParse({ type: "start", sessionId: "" }).success,
    ).toBe(false);
    expect(
      VoiceRealtimeClientMessageSchema.safeParse({
        type: "agent_event",
        kind: "dispatch",
        content: "x",
      }).success,
    ).toBe(false);
  });

  it("preserves reply identifiers, incremental text and final actions", () => {
    const ids = { replyId: "r", questionId: "q" };
    const actions = [
      { kind: "ignore", transcript: "前方左转" },
      { kind: "dispatch", text: "跑测试", rawTranscript: "帮忙跑测试" },
      { kind: "abort_agent" },
      { kind: "chat" },
      { kind: "resolve_approval", decision: "approve", optionIndex: 2 },
      { kind: "resolve_approval", decision: "approve_always" },
      { kind: "resolve_approval", decision: "deny" },
    ];
    for (const message of [
      { type: "ready", dialogId: "d", speaker: "VV" },
      { type: "user_speech_started", questionId: "q", interrupted: true },
      { type: "user_transcript", text: "测试", final: false },
      { type: "user_speech_ended" },
      { type: "assistant_text", ...ids, delta: "了", text: "好了", final: true },
      { type: "tts_started", replyId: "r" },
      { type: "tts_finished" },
      ...actions.map((action) => ({ type: "copilot_action", ...ids, action })),
      { type: "error", error: "连接断开", errorCode: "connection_lost", recoverable: true },
    ]) {
      expect(VoiceRealtimeServerMessageSchema.parse(message)).toEqual(message);
    }
    for (const optionIndex of [0, 21, -1, 1.2, "1"]) {
      expect(
        VoiceCopilotActionSchema.safeParse({
          kind: "resolve_approval",
          decision: "approve",
          optionIndex,
        }).success,
      ).toBe(false);
    }
  });
});
