import { describe, expect, it } from "vitest";
import { MessageEnvelopeSchema, RelayControlSchema } from "@dev-anywhere/shared";
import { CursorAcpEventMapper } from "#src/serve/cursor-acp-event-mapper.js";

function update(sessionUpdate: string, fields: Record<string, unknown>) {
  return {
    type: "cursor_acp",
    method: "session/update",
    params: { sessionId: "cursor-session-1", update: { sessionUpdate, ...fields } },
  };
}

describe("CursorAcpEventMapper", () => {
  it("keeps real workflows and filters terminal commands in ACP updates", () => {
    const mapper = new CursorAcpEventMapper();
    const [event] = mapper.map(
      "s1",
      1,
      update("available_commands_update", {
        availableCommands: [
          { name: "model" },
          { name: "/clear" },
          { name: "context" },
          { name: "/HELP" },
          { name: "review", description: "Review changes" },
        ],
      }),
    );
    if (event?.kind !== "control") throw new Error("expected commands");
    expect(JSON.parse(event.raw)).toEqual({
      type: "command_list_push",
      sessionId: "s1",
      commands: [{ name: "/review", description: "Review changes", source: "cursor" }],
    });
  });

  it("maps agent message chunks to assistant text snapshots", () => {
    const mapper = new CursorAcpEventMapper();
    expect(
      mapper.map(
        "s1",
        1,
        update("agent_message_chunk", { content: { type: "text", text: "你好" } }),
      ),
    ).toEqual([{ kind: "assistant_text", text: "你好" }]);
  });

  it("maps todos and generated images onto the existing chat protocol", () => {
    const mapper = new CursorAcpEventMapper();
    const todos = mapper.map("s1", 2, {
      type: "cursor_acp",
      method: "cursor/update_todos",
      params: {
        merge: true,
        todos: [{ id: "1", content: "Setup", status: "completed" }],
      },
    });
    expect(todos).toHaveLength(1);
    const todoControl = todos[0];
    expect(todoControl?.kind).toBe("control");
    if (todoControl?.kind !== "control") throw new Error("expected control");
    expect(RelayControlSchema.parse(JSON.parse(todoControl.raw))).toMatchObject({
      type: "cursor_session_ui",
      payload: {
        kind: "todos",
        merge: true,
        todos: [{ id: "1", content: "Setup", status: "completed" }],
      },
    });

    const image = mapper.map("s1", 3, {
      type: "cursor_acp",
      method: "cursor/generate_image",
      params: {
        toolCallId: "img-1",
        description: "App icon",
        filePath: "/tmp/icon.png",
      },
    });
    expect(image.map((item) => item.kind)).toEqual(["envelope", "envelope", "control"]);
    const toolUse = image[0];
    expect(toolUse?.kind).toBe("envelope");
    if (toolUse?.kind !== "envelope") throw new Error("expected envelope");
    expect(MessageEnvelopeSchema.parse(toolUse.envelope)).toMatchObject({
      type: "assistant_tool_use",
      payload: { toolName: "GenerateImage", toolId: "img-1" },
    });
  });
});

it.each(["cancelled", "canceled"])(
  "settles %s once without inventing a human decision",
  (status) => {
    const mapper = new CursorAcpEventMapper();
    mapper.map(
      "s",
      1,
      update("tool_call", {
        toolCallId: "call",
        title: "rg hello",
        kind: "execute",
        status: "pending",
      }),
    );
    const terminal = mapper.map("s", 2, update("tool_call_update", { toolCallId: "call", status }));
    expect(terminal).toMatchObject([
      {
        kind: "envelope",
        envelope: { type: "tool_result", payload: { toolId: "call", isError: true } },
      },
    ]);
    expect(terminal[0]).not.toHaveProperty("envelope.payload.denied");
    expect(
      mapper.map(
        "s",
        3,
        update("tool_call_update", { toolCallId: "call", status: "pending", title: "late" }),
      ),
    ).toEqual([]);
  },
);
