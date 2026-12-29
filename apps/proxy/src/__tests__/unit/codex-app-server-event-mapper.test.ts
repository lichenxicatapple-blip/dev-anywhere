import { describe, expect, it } from "vitest";
import { RelayControlSchema } from "@dev-anywhere/shared";
import { mapCodexAppServerEvent } from "#src/serve/codex-app-server-event-mapper.js";

describe("mapCodexAppServerEvent", () => {
  it("maps agent message deltas to assistant text events", () => {
    const mapped = mapCodexAppServerEvent("s1", 11, {
      type: "codex_app_server",
      method: "item/agentMessage/delta",
      params: { itemId: "msg-1", delta: "OK" },
    });

    expect(mapped).toEqual([
      {
        kind: "assistant_text",
        text: "OK",
        turnId: "msg-1",
      },
    ]);
  });

  it("maps completed agent messages to assistant completion markers", () => {
    const mapped = mapCodexAppServerEvent("s1", 12, {
      type: "codex_app_server",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-1", text: "OK" } },
    });

    expect(mapped).toEqual([
      {
        kind: "assistant_completed",
        turnId: "msg-1",
      },
    ]);
  });

  it("maps completed turns to turn_result controls", () => {
    const mapped = mapCodexAppServerEvent("s1", 12, {
      type: "codex_app_server",
      method: "turn/completed",
      params: { turn: { id: "turn-1", status: "failed", error: "boom" } },
    });

    expect(mapped).toHaveLength(1);
    const first = mapped[0];
    expect(first.kind).toBe("control");
    if (first.kind !== "control") throw new Error("expected control mapping");
    expect(first.notifyTurnResult).toBe(true);
    expect(RelayControlSchema.parse(JSON.parse(first.raw))).toMatchObject({
      type: "turn_result",
      sessionId: "s1",
      success: false,
      isError: true,
      result: "boom",
    });
  });

  it("maps file changes to patch activity envelopes", () => {
    const mapped = mapCodexAppServerEvent("s1", 15, {
      type: "codex_app_server",
      method: "item/completed",
      params: {
        item: {
          type: "fileChange",
          id: "patch-1",
          status: "completed",
          changes: [
            {
              path: "/tmp/project/a.txt",
              kind: { type: "update", move_path: null },
              diff: "@@ -1 +1 @@\n-old\n+new\n",
            },
          ],
        },
      },
    });

    expect(mapped).toHaveLength(2);
    expect(mapped[0]).toMatchObject({
      kind: "envelope",
      envelope: {
        type: "assistant_tool_use",
        sessionId: "s1",
        seq: 15,
        payload: {
          toolName: "Patch",
          toolId: "patch-1",
          parameters: {
            file_path: "/tmp/project/a.txt",
            content: "@@ -1 +1 @@\n-old\n+new\n",
            changes: [
              {
                path: "/tmp/project/a.txt",
                kind: "update",
                diff: "@@ -1 +1 @@\n-old\n+new\n",
              },
            ],
          },
        },
      },
    });
    expect(mapped[1]).toMatchObject({
      kind: "envelope",
      envelope: {
        type: "tool_result",
        sessionId: "s1",
        seq: 15,
        payload: { toolId: "patch-1", result: "completed", isError: false },
      },
    });
  });
});

it.each(["commandExecution", "fileChange"])(
  "treats a declined %s as a failure without inferring human intent",
  (type) => {
    const events = mapCodexAppServerEvent("s1", 1, {
      type: "codex_app_server",
      method: "item/completed",
      params: { item: { id: "declined", type, status: "declined", command: "ls", changes: [] } },
    });
    expect(events.at(-1)).toMatchObject({
      kind: "envelope",
      envelope: { type: "tool_result", payload: { isError: true } },
    });
    expect(events.at(-1)).not.toHaveProperty("envelope.payload.denied");
  },
);
