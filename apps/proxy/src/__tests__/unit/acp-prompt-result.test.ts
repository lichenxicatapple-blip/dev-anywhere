import { describe, expect, it } from "vitest";
import { AcpEventMapper } from "#src/serve/acp-event-mapper.js";
import { CursorAcpEventMapper } from "#src/serve/cursor-acp-event-mapper.js";

describe.each(["antigravity", "grok", "cursor"] as const)("%s native compaction", (provider) => {
  const mapper = () =>
    provider === "cursor" ? new CursorAcpEventMapper() : new AcpEventMapper(provider);
  it("emits one notice before the successful turn result, only for a tagged compact", () => {
    const params = { response: { stopReason: "end_turn" } };
    const method = "session/prompt/result";
    expect(mapper().map("s", 1, { method, params })).toHaveLength(1);
    const events = mapper().map("s", 2, { method, params: { ...params, compact: true } });
    expect(events).toMatchObject([
      {
        kind: "envelope",
        envelope: {
          type: "assistant_message",
          payload: { role: "system", text: "上下文已压缩", status: "completed" },
        },
      },
      { kind: "control", notifyTurnResult: true },
    ]);
    if (events[1].kind !== "control") throw new Error("missing control");
    expect(JSON.parse(events[1].raw)).toEqual({
      type: "turn_result",
      sessionId: "s",
      success: true,
      isError: false,
    });
  });
  it.each([
    ["session/prompt/result", { response: { stopReason: "cancelled" } }, "cancelled"],
    [
      "session/prompt/error",
      { error: { message: "no history", data: { kind: "compact_failed" } } },
      "no history",
    ],
  ] as const)(
    "sends one terminal failure with no success notice on %s",
    (method, extra, reason) => {
      const events = mapper().map("s", 2, { method, params: { ...extra, compact: true } });
      expect(events).toMatchObject([{ kind: "control", notifyTurnResult: true }]);
      if (events[0].kind !== "control") throw new Error("missing control");
      expect(JSON.parse(events[0].raw)).toMatchObject({
        type: "turn_result",
        success: false,
        isError: true,
        result: expect.stringContaining(reason),
      });
    },
  );
});
