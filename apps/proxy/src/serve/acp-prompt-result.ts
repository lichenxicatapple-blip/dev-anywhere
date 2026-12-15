import { randomUUID } from "node:crypto";
import { buildMessage, serializeControl, type MessageEnvelope } from "@dev-anywhere/shared";
import { asRecord } from "./hook-payload-helpers.js";
import { COMPACT_HISTORY_MARKER } from "./history/compact.js";

type PromptEvent =
  | { kind: "envelope"; envelope: MessageEnvelope }
  | { kind: "control"; raw: string; notifyTurnResult: true };

export function acpPromptResult(
  sessionId: string,
  seq: number,
  label: string,
  method: "session/prompt/result" | "session/prompt/error",
  params: Record<string, unknown>,
): PromptEvent[] {
  const response = asRecord(params.response ?? params);
  const stopReason = typeof response.stopReason === "string" ? response.stopReason : "unknown";
  const success = method === "session/prompt/result" && stopReason === "end_turn";
  const events: PromptEvent[] = [];
  if (params.compact === true && success) {
    events.push({
      kind: "envelope",
      envelope: buildMessage(
        "assistant_message",
        sessionId,
        seq,
        {
          turnId: randomUUID(),
          status: "completed",
          role: "system",
          text: COMPACT_HISTORY_MARKER,
          revision: 1,
        },
        "proxy",
      ),
    });
  }
  const message = params.message ?? asRecord(params.error).message;
  const failure =
    method === "session/prompt/result"
      ? label + " ACP stopped: " + stopReason
      : typeof message === "string" && message.trim()
        ? message
        : label + " ACP prompt failed";
  events.push({
    kind: "control",
    raw: serializeControl({
      type: "turn_result",
      sessionId,
      success,
      isError: !success,
      ...(!success ? { result: failure } : {}),
    }),
    notifyTurnResult: true,
  });
  return events;
}
