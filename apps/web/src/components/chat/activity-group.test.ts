import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@/stores/chat-store";
import { buildChatDisplayItems, findDisplayItemIndexByMessageId } from "./activity-group";

function makeActivity(
  id: string,
  text: string,
  overrides: Partial<NonNullable<ChatMessage["activity"]>> = {},
): ChatMessage {
  return {
    id,
    role: "activity",
    text,
    isPartial: false,
    timestamp: 1,
    toolCalls: [],
    activity: {
      id: `tool-${id}`,
      source: "claude-native",
      kind: "tool",
      status: "done",
      text,
      durable: true,
      ...overrides,
    },
  };
}

function makeText(id: string, role: "user" | "assistant" | "system", text: string): ChatMessage {
  return {
    id,
    role,
    text,
    isPartial: false,
    timestamp: 1,
    toolCalls: [],
  };
}

describe("activity-group", () => {
  it("groups single and consecutive activity runs uniformly into collapsible groups", () => {
    const items = buildChatDisplayItems([
      makeText("u1", "user", "hi"),
      makeActivity("a1", "读取 a.ts"),
      makeText("s1", "assistant", "step"),
      makeActivity("a2", "读取 b.ts"),
      makeActivity("a3", "运行测试"),
      makeText("s2", "assistant", "done"),
    ]);

    expect(items).toHaveLength(5);
    expect(items[1]).toMatchObject({
      kind: "activity-group",
      key: "ag-a1",
      status: "done",
      summary: "已执行 1 个操作",
      defaultExpanded: false,
      lockExpanded: false,
    });
    expect(items[3]).toMatchObject({
      kind: "activity-group",
      key: "ag-a3",
      status: "done",
      summary: "已执行 2 个操作",
      defaultExpanded: false,
      lockExpanded: false,
    });
  });

  it("keeps the group key anchored on the trailing message id when older history is prepended", () => {
    const initial = buildChatDisplayItems([
      makeActivity("a2", "读取 b.ts"),
      makeActivity("a3", "运行测试"),
    ]);
    const prepended = buildChatDisplayItems([
      makeActivity("a1", "读取 a.ts"),
      makeActivity("a2", "读取 b.ts"),
      makeActivity("a3", "运行测试"),
    ]);

    expect(initial[0].key).toBe("ag-a3");
    expect(prepended[0].key).toBe("ag-a3");
  });

  it("keeps groups collapsed by default unless search matches inside them", () => {
    const withApproval = buildChatDisplayItems(
      [makeActivity("a1", "read"), makeActivity("a2", "edit")],
      { pendingApprovalToolCallIds: new Set(["tool-a2"]) },
    );
    expect(withApproval[0]).toMatchObject({
      kind: "activity-group",
      status: "waiting_approval",
      defaultExpanded: false,
      lockExpanded: false,
    });

    const withError = buildChatDisplayItems([
      makeActivity("a1", "read"),
      makeActivity("a2", "run", { status: "error" }),
    ]);
    expect(withError[0]).toMatchObject({
      kind: "activity-group",
      status: "error",
      summary: "2 个操作，1 失败",
      defaultExpanded: false,
      lockExpanded: false,
    });

    const withFind = buildChatDisplayItems(
      [makeActivity("a1", "needle"), makeActivity("a2", "other")],
      { findMatchIdSet: new Set(["a1"]) },
    );
    expect(withFind[0]).toMatchObject({
      kind: "activity-group",
      defaultExpanded: true,
      lockExpanded: true,
    });
    expect(findDisplayItemIndexByMessageId(withFind, "a1")).toBe(0);
    expect(findDisplayItemIndexByMessageId(withFind, "missing")).toBe(-1);
  });

  it("uses the latest running activity text as the summary while running", () => {
    const items = buildChatDisplayItems([
      makeActivity("a1", "读取 package.json"),
      makeActivity("a2", "执行构建", { status: "running" }),
    ]);
    expect(items[0]).toMatchObject({
      kind: "activity-group",
      status: "running",
      summary: "执行构建",
      defaultExpanded: false,
      lockExpanded: false,
    });

    const emptyRunning = buildChatDisplayItems([
      makeActivity("a1", "读取 package.json"),
      makeActivity("a2", "   ", { status: "running" }),
    ]);
    expect(emptyRunning[0]).toMatchObject({
      kind: "activity-group",
      status: "running",
      summary: "正在执行",
    });
  });
});
