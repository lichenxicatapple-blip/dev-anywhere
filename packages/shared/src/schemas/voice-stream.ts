import { z } from "zod";

// Text frames carry these controls. Binary frames carry mono PCM s16le (16 kHz up, 24 kHz down).
export const VoiceRealtimeClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    sessionId: z.string().min(1),
    sessionTitle: z.string().optional(),
  }),
  z.object({
    type: z.literal("session_context"),
    agentBusy: z.boolean(),
    pendingApproval: z.string().nullable(),
    approvalId: z.string().nullable().optional(),
    lastAssistantText: z.string().nullable().optional(),
    ttsPlaying: z.boolean().optional(),
    playbackId: z.string().nullable().optional(),
    speakerLockEnabled: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("agent_event"),
    kind: z.enum(["result", "approval", "progress"]),
    content: z.string(),
  }),
  z.object({ type: z.literal("speak_text"), content: z.string() }),
  z.object({
    type: z.literal("speak_stream"),
    streamId: z.string().min(1),
    chunk: z.string(),
    final: z.boolean(),
  }),
  z.object({ type: z.literal("stop_playback"), playbackId: z.string().optional() }),
  z.object({ type: z.literal("pause") }),
  z.object({ type: z.literal("resume") }),
  z.object({ type: z.literal("flush_pending") }),
  z.object({ type: z.literal("discard_pending") }),
  z.object({ type: z.literal("stop") }),
]);
export type VoiceRealtimeClientMessage = z.infer<typeof VoiceRealtimeClientMessageSchema>;

export const voiceTtsToneValues = ["natural", "gentle", "playful", "serious"] as const;
export type VoiceTtsTone = (typeof voiceTtsToneValues)[number];
const tone = z.enum(voiceTtsToneValues).optional();

export const VoiceCopilotActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ignore"), transcript: z.string(), tone }),
  z.object({ kind: z.literal("dispatch"), text: z.string(), rawTranscript: z.string(), tone }),
  z.object({ kind: z.literal("abort_agent") }),
  z.object({ kind: z.literal("stop_speaking"), playbackId: z.string().optional() }),
  z.object({ kind: z.literal("replay_last") }),
  z.object({
    kind: z.literal("resolve_approval"),
    decision: z.enum(["approve", "approve_always", "deny"]),
    optionIndex: z.number().int().min(1).max(20).optional(),
    approvalId: z.string().optional(),
  }),
  z.object({ kind: z.literal("chat") }),
]);
export type VoiceCopilotAction = z.infer<typeof VoiceCopilotActionSchema>;

const questionId = z.string().optional();
const replyId = z.string().optional();

export const VoiceRealtimeServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    dialogId: z.string(),
    speaker: z.string(),
    asrEpoch: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("speaker_state"),
    asrEpoch: z.number().int().nonnegative(),
    locked: z.boolean(),
  }),
  z.object({
    type: z.literal("session_ended"),
    reason: z.literal("idle_timeout"),
    idleMinutes: z.number().int().positive(),
  }),
  z.object({ type: z.literal("user_speech_started"), questionId, interrupted: z.boolean() }),
  z.object({
    type: z.literal("user_transcript"),
    questionId,
    text: z.string(),
    final: z.boolean(),
  }),
  z.object({ type: z.literal("user_speech_ended"), questionId }),
  z.object({
    type: z.literal("assistant_text"),
    replyId,
    questionId,
    delta: z.string(),
    text: z.string(),
    final: z.boolean(),
  }),
  z.object({ type: z.literal("tts_started"), replyId, playbackId: z.string().optional() }),
  z.object({ type: z.literal("tts_finished"), replyId, playbackId: z.string().optional() }),
  z.object({
    type: z.literal("copilot_action"),
    replyId,
    questionId,
    action: VoiceCopilotActionSchema,
  }),
  z.object({
    type: z.literal("error"),
    error: z.string(),
    errorCode: z
      .enum(["not_configured", "auth_failed", "upstream_error", "connection_lost"])
      .optional(),
    recoverable: z.boolean().optional(),
  }),
]);
export type VoiceRealtimeServerMessage = z.infer<typeof VoiceRealtimeServerMessageSchema>;
