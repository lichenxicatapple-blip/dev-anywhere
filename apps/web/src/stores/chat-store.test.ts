// chat-store per-session slice map 单测, 覆盖会话独立性 + CustomEvent 桥接替换
import { describe, it, expect, beforeEach } from "vitest";
import { EMPTY_SLICE, useChatStore } from "./chat-store";

describe("chat-store per-session", () => {
  beforeEach(() => {
    useChatStore.getState().clearAllSessions();
  });

  it("appendAssistantText creates a slice for new session", () => {
    useChatStore.getState().appendAssistantText("s1", "hello");
    const slice = useChatStore.getState().bySessionId["s1"];
    expect(slice.messages).toHaveLength(1);
    expect(slice.messages[0].text).toBe("hello");
    expect(useChatStore.getState().bySessionId["s2"]).toBeUndefined();
  });

  it("two sessions maintain independent state", () => {
    useChatStore.getState().appendAssistantText("s1", "A");
    useChatStore.getState().appendAssistantText("s2", "B");
    expect(useChatStore.getState().bySessionId["s1"].messages[0].text).toBe("A");
    expect(useChatStore.getState().bySessionId["s2"].messages[0].text).toBe("B");
  });

  it("streaming appends to last partial assistant message of same session", () => {
    useChatStore.getState().appendAssistantText("s1", "hel");
    useChatStore.getState().appendAssistantText("s1", "lo");
    const slice = useChatStore.getState().bySessionId["s1"];
    expect(slice.messages.length).toBe(1);
    expect(slice.messages[0].text).toBe("hello");
  });

  it("activity messages split assistant streaming into separate bubbles", () => {
    useChatStore.getState().appendAssistantText("s1", "我先看一下。");
    useChatStore.getState().upsertActivityMessage("s1", {
      id: "tool-1",
      source: "claude-native",
      kind: "tool",
      status: "running",
      text: "运行命令：pnpm test",
      durable: false,
    });
    useChatStore.getState().appendAssistantText("s1", "结果出来了。");

    const messages = useChatStore.getState().bySessionId["s1"].messages;
    expect(messages.map((m) => m.role)).toEqual(["assistant", "activity", "assistant"]);
    expect(messages[0]).toMatchObject({ text: "我先看一下。", isPartial: false });
    expect(messages[1]).toMatchObject({
      role: "activity",
      text: "运行命令：pnpm test",
      activity: {
        id: "tool-1",
        source: "claude-native",
        kind: "tool",
        status: "running",
      },
    });
    expect(messages[2]).toMatchObject({ text: "结果出来了。", isPartial: true });
    expect(new Set(messages.map((m) => m.id)).size).toBe(3);
  });

  it("markTurnComplete flips isPartial false on last message of given session only", () => {
    useChatStore.getState().appendAssistantText("s1", "done?");
    useChatStore.getState().appendAssistantText("s2", "still going");
    useChatStore.getState().markTurnComplete("s1");
    expect(useChatStore.getState().bySessionId["s1"].messages[0].isPartial).toBe(false);
    expect(useChatStore.getState().bySessionId["s2"].messages[0].isPartial).toBe(true);
    expect(useChatStore.getState().bySessionId["s1"].turnCompletionVersion).toBe(1);
    expect(useChatStore.getState().bySessionId["s2"].turnCompletionVersion).toBe(0);
  });

  it("markTurnFailed advances the formal turn completion signal", () => {
    useChatStore.getState().appendAssistantText("s1", "failed");

    useChatStore.getState().markTurnFailed("s1");

    expect(useChatStore.getState().bySessionId.s1.turnCompletionVersion).toBe(1);
  });

  it("completeActivityMessage marks the native activity terminal without touching other sessions", () => {
    useChatStore.getState().upsertActivityMessage("s1", {
      id: "tool-1",
      source: "claude-native",
      kind: "tool",
      status: "running",
      text: "运行命令：pnpm test",
      durable: false,
    });
    useChatStore.getState().upsertActivityMessage("s2", {
      id: "tool-1",
      source: "claude-native",
      kind: "tool",
      status: "running",
      text: "运行命令：pnpm build",
      durable: false,
    });

    useChatStore.getState().completeActivityMessage("s1", "tool-1", "done");

    expect(useChatStore.getState().bySessionId.s1.messages[0].activity?.status).toBe("done");
    expect(useChatStore.getState().bySessionId.s1.messages[0].isPartial).toBe(false);
    expect(useChatStore.getState().bySessionId.s2.messages[0].activity?.status).toBe("running");
  });

  it("markTurnComplete finishes running activity messages", () => {
    useChatStore.getState().upsertActivityMessage("s1", {
      id: "tool-1",
      source: "claude-native",
      kind: "tool",
      status: "running",
      text: "运行命令：pnpm test",
      durable: false,
    });

    useChatStore.getState().markTurnComplete("s1");

    const [tool] = useChatStore.getState().bySessionId.s1.messages;
    expect(tool.activity?.status).toBe("done");
    expect(tool.isPartial).toBe(false);
  });

  it("addApprovalRequest + updateApprovalStatus scoped by session", () => {
    useChatStore.getState().addApprovalRequest("s1", {
      requestId: "r1",
      toolName: "Bash",
      input: {},
      status: "pending",
    });
    useChatStore.getState().addApprovalRequest("s2", {
      requestId: "r2",
      toolName: "Read",
      input: {},
      status: "pending",
    });
    useChatStore.getState().updateApprovalStatus("s1", "r1", "approved");
    expect(useChatStore.getState().bySessionId["s1"].pendingApprovals[0].status).toBe("approved");
    expect(useChatStore.getState().bySessionId["s2"].pendingApprovals[0].status).toBe("pending");
  });

  it("addApprovalRequest dedupes by requestId (proxy worker may replay pending on reconnect)", () => {
    useChatStore.getState().addApprovalRequest("s1", {
      requestId: "r-dupe",
      toolName: "Write",
      input: { file_path: "/tmp/x" },
      status: "pending",
    });
    // 同一 requestId 第二次 add，应被静默吞掉而不是追加
    useChatStore.getState().addApprovalRequest("s1", {
      requestId: "r-dupe",
      toolName: "Write",
      input: { file_path: "/tmp/x" },
      status: "pending",
    });
    expect(useChatStore.getState().bySessionId["s1"].pendingApprovals).toHaveLength(1);
    // 状态已变 approved 后再 replay 也不应把 status 倒退回 pending
    useChatStore.getState().updateApprovalStatus("s1", "r-dupe", "approved");
    useChatStore.getState().addApprovalRequest("s1", {
      requestId: "r-dupe",
      toolName: "Write",
      input: { file_path: "/tmp/x" },
      status: "pending",
    });
    expect(useChatStore.getState().bySessionId["s1"].pendingApprovals[0].status).toBe("approved");
  });

  it("clearSession removes only one slice", () => {
    useChatStore.getState().appendAssistantText("s1", "x");
    useChatStore.getState().appendAssistantText("s2", "y");
    useChatStore.getState().clearSession("s1");
    expect(useChatStore.getState().bySessionId["s1"]).toBeUndefined();
    // s2 不只是"还存在"，内容必须保留
    expect(useChatStore.getState().bySessionId["s2"].messages[0].text).toBe("y");
  });

  it("setInputDraft scoped by session", () => {
    useChatStore.getState().setInputDraft("s1", "draft1");
    useChatStore.getState().setInputDraft("s2", "draft2");
    expect(useChatStore.getState().bySessionId["s1"].inputDraft).toBe("draft1");
    expect(useChatStore.getState().bySessionId["s2"].inputDraft).toBe("draft2");
  });

  it("setQuotedMessage scoped by session", () => {
    useChatStore.getState().setQuotedMessage("s1", { from: "assistant", text: "q1" });
    expect(useChatStore.getState().bySessionId["s1"].quotedMessage?.text).toBe("q1");
    expect(useChatStore.getState().bySessionId["s2"]).toBeUndefined();
    useChatStore.getState().setQuotedMessage("s1", null);
    expect(useChatStore.getState().bySessionId["s1"].quotedMessage).toBeNull();
  });

  it("addToolCall + updateToolResult scoped to message within session", () => {
    useChatStore.getState().appendAssistantText("s1", "streaming");
    const msgId = useChatStore.getState().bySessionId["s1"].messages[0].id;
    useChatStore.getState().addToolCall("s1", msgId, {
      toolName: "Bash",
      input: { cmd: "ls" },
      collapsed: false,
    });
    useChatStore.getState().updateToolResult("s1", msgId, 0, "file1\nfile2");
    const tool = useChatStore.getState().bySessionId["s1"].messages[0].toolCalls[0];
    expect(tool.toolName).toBe("Bash");
    expect(tool.output).toBe("file1\nfile2");
  });

  it("clearAllSessions wipes every slice", () => {
    useChatStore.getState().appendAssistantText("s1", "x");
    useChatStore.getState().appendAssistantText("s2", "y");
    useChatStore.getState().clearAllSessions();
    expect(useChatStore.getState().bySessionId).toEqual({});
  });

  it("scopes explicit follow-latest requests to the submitting session", () => {
    useChatStore.getState().requestFollowLatest("s1");
    useChatStore.getState().requestFollowLatest("s1");
    useChatStore.getState().requestFollowLatest("s2");

    expect(useChatStore.getState().bySessionId.s1.followLatestRequest).toBe(2);
    expect(useChatStore.getState().bySessionId.s2.followLatestRequest).toBe(1);
  });

  it("prepends older history pages without duplicating existing or live messages", () => {
    useChatStore.getState().loadHistoryPage("s1", {
      mode: "replace",
      hasMore: true,
      nextBefore: "b:200",
      messages: [
        { role: "user", text: "recent user", cursor: "b:300" },
        { role: "assistant", text: "recent assistant", cursor: "b:400" },
      ],
    });
    useChatStore.getState().addUserMessage("s1", {
      id: "s1-live-1",
      role: "user",
      text: "live",
      isPartial: false,
      timestamp: 500,
      toolCalls: [],
    });

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "prepend",
      hasMore: false,
      messages: [
        { role: "user", text: "oldest", cursor: "b:100" },
        { role: "user", text: "recent user duplicate", cursor: "b:300" },
      ],
    });

    const slice = useChatStore.getState().bySessionId.s1;
    expect(slice.historyHasMore).toBe(false);
    expect(slice.historyNextBefore).toBeNull();
    expect(slice.messages.map((m) => m.text)).toEqual([
      "oldest",
      "recent user",
      "recent assistant",
      "live",
    ]);
  });

  it("keeps compact notices as a single system message when a final snapshot is replayed", () => {
    const notice = {
      turnId: "compact-turn",
      role: "system",
      revision: 1,
      status: "completed",
      text: "上下文已压缩",
    } as const;
    useChatStore.getState().upsertAssistantSnapshot("s1", notice);
    useChatStore.getState().upsertAssistantSnapshot("s1", notice);
    expect(useChatStore.getState().bySessionId.s1.messages).toMatchObject([
      { role: "system", text: "上下文已压缩" },
    ]);
  });
  it("keeps a replayed full snapshot while initial history loads", () => {
    useChatStore.getState().upsertAssistantSnapshot("s1", {
      turnId: "turn-active",
      revision: 7,
      text: "截至刷新的完整回复。",
      status: "streaming",
    });

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "replace",
      messages: [{ role: "user", text: "历史问题", timestamp: 1_000, cursor: "b:user" }],
    });

    expect(useChatStore.getState().bySessionId.s1.messages.map((message) => message.text)).toEqual([
      "历史问题",
      "截至刷新的完整回复。",
    ]);
  });

  it("keeps a live fragment while authoritative history has not captured its message yet", () => {
    useChatStore.setState({
      bySessionId: {
        s1: {
          ...EMPTY_SLICE,
          messages: [
            {
              id: "still-streaming",
              role: "assistant",
              text: "仍在生成的实时片段。",
              isPartial: true,
              timestamp: 3_000,
              toolCalls: [],
            },
          ],
        },
      },
    });

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "replace",
      messages: [{ role: "user", text: "已落盘的问题", timestamp: 2_000, cursor: "b:user" }],
    });

    expect(useChatStore.getState().bySessionId.s1.messages.map((message) => message.text)).toEqual([
      "已落盘的问题",
      "仍在生成的实时片段。",
    ]);
  });

  it("keeps completed live messages that race the initial history response", () => {
    const historyRequestedAt = 2_000;
    useChatStore.setState({
      bySessionId: {
        s1: {
          ...EMPTY_SLICE,
          messages: [
            {
              id: "live-user",
              role: "user",
              text: "刚发送的问题",
              isPartial: false,
              timestamp: historyRequestedAt + 10,
              toolCalls: [],
            },
            {
              id: "live-assistant",
              role: "assistant",
              text: "已经完成的实时回复",
              isPartial: false,
              timestamp: historyRequestedAt + 20,
              toolCalls: [],
              revision: 2,
            },
          ],
        },
      },
    });

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "replace",
      preserveLiveSince: historyRequestedAt,
      messages: [],
    });

    expect(useChatStore.getState().bySessionId.s1.messages.map((message) => message.text)).toEqual([
      "刚发送的问题",
      "已经完成的实时回复",
    ]);
  });

  it("does not duplicate live messages already captured by initial history", () => {
    const historyRequestedAt = 2_000;
    useChatStore.setState({
      bySessionId: {
        s1: {
          ...EMPTY_SLICE,
          messages: [
            {
              id: "live-user",
              role: "user",
              text: "已被历史捕获的问题",
              isPartial: false,
              timestamp: historyRequestedAt + 10,
              toolCalls: [],
            },
            {
              id: "live-assistant",
              role: "assistant",
              text: "已被历史捕获的回复",
              isPartial: false,
              timestamp: historyRequestedAt + 20,
              toolCalls: [],
            },
          ],
        },
      },
    });

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "replace",
      preserveLiveSince: historyRequestedAt,
      messages: [
        {
          role: "user",
          text: "已被历史捕获的问题",
          timestamp: historyRequestedAt + 10,
          cursor: "history-user",
        },
        {
          role: "assistant",
          text: "已被历史捕获的回复",
          timestamp: historyRequestedAt + 20,
          cursor: "history-assistant",
        },
      ],
    });

    expect(useChatStore.getState().bySessionId.s1.messages.map((message) => message.text)).toEqual([
      "已被历史捕获的问题",
      "已被历史捕获的回复",
    ]);
  });

  it("dedupes a replayed streaming paragraph and late completion snapshot when JSONL history already persisted it with clock skew", () => {
    const paragraph =
      "已确认候选配方要从 revision 58 升到 59。我会用合成数据在内存里复现这两处问题。";
    useChatStore.getState().upsertAssistantSnapshot("s1", {
      turnId: "msg-59",
      revision: 4,
      text: paragraph,
      status: "streaming",
    });

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "replace",
      preserveLiveSince: Date.now() - 100,
      messages: [
        {
          role: "activity",
          toolId: "call-exec-1",
          toolName: "exec",
          text: "使用工具: exec",
          status: "done",
          cursor: "b:1",
        },
        {
          role: "assistant",
          text: paragraph,
          timestamp: Date.now() - 15_000,
          cursor: "b:2",
        },
      ],
    });

    useChatStore.getState().upsertAssistantSnapshot("s1", {
      turnId: "msg-59",
      revision: 5,
      text: paragraph,
      status: "completed",
    });
    useChatStore.getState().upsertActivityMessage("s1", {
      id: "cmd-live-1",
      source: "claude-native",
      kind: "tool",
      toolName: "Bash",
      status: "running",
      text: "运行命令: /bin/zsh -lc python",
      durable: false,
    });

    expect(useChatStore.getState().bySessionId.s1.messages.map((message) => message.text)).toEqual([
      "使用工具: exec",
      paragraph,
      "运行命令: /bin/zsh -lc python",
    ]);
  });

  it("preserves an identical assistant reply emitted after a subsequent tool call in the same turn", () => {
    const now = Date.now();
    useChatStore.setState({
      bySessionId: {
        s1: {
          ...EMPTY_SLICE,
          historyInitialized: true,
          messages: [
            {
              id: "history-s1-b:1",
              historyId: "history-s1-b:1",
              role: "user",
              text: "检查状态",
              isPartial: false,
              timestamp: now - 20_000,
              toolCalls: [],
            },
            {
              id: "history-s1-b:2",
              historyId: "history-s1-b:2",
              role: "assistant",
              text: "OK",
              isPartial: false,
              timestamp: now - 15_000,
              toolCalls: [],
            },
            {
              id: "s1-activity-tool-after",
              role: "activity",
              text: "运行命令: ls",
              isPartial: false,
              timestamp: now - 100,
              toolCalls: [],
              activity: {
                id: "tool-after",
                source: "claude-native",
                kind: "tool",
                status: "done",
                text: "运行命令: ls",
                durable: false,
              },
            },
            {
              id: "s1-assistant-msg-2",
              role: "assistant",
              text: "OK",
              isPartial: false,
              timestamp: now - 50,
              toolCalls: [],
              revision: 2,
            },
          ],
        },
      },
    });

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "refresh",
      preserveLiveSince: now - 200,
      messages: [
        { role: "user", text: "检查状态", timestamp: now - 20_000, cursor: "b:1" },
        { role: "assistant", text: "OK", timestamp: now - 15_000, cursor: "b:2" },
        {
          role: "activity",
          toolId: "tool-after",
          toolName: "Bash",
          text: "运行命令: ls",
          status: "done",
          cursor: "b:3",
        },
      ],
    });

    expect(useChatStore.getState().bySessionId.s1.messages.map((message) => message.text)).toEqual([
      "检查状态",
      "OK",
      "运行命令: ls",
      "OK",
    ]);
  });

  it("preserves a new turn reply with identical text when a new live user prompt arrived during refresh, and allows post-tool completed snapshots", () => {
    const now = Date.now();
    useChatStore.setState({
      bySessionId: {
        s1: {
          ...EMPTY_SLICE,
          historyInitialized: true,
          messages: [
            {
              id: "history-s1-b:1",
              historyId: "history-s1-b:1",
              role: "user",
              text: "检查 A",
              isPartial: false,
              timestamp: now - 20_000,
              toolCalls: [],
            },
            {
              id: "history-s1-b:2",
              historyId: "history-s1-b:2",
              role: "assistant",
              text: "OK",
              isPartial: false,
              timestamp: now - 19_000,
              toolCalls: [],
            },
            {
              id: "live-user-b",
              role: "user",
              text: "检查 B",
              isPartial: false,
              timestamp: now - 50,
              toolCalls: [],
            },
            {
              id: "s1-assistant-turn-b",
              role: "assistant",
              text: "OK",
              isPartial: false,
              timestamp: now - 20,
              toolCalls: [],
              revision: 1,
            },
          ],
        },
      },
    });

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "refresh",
      preserveLiveSince: now - 100,
      messages: [
        { role: "user", text: "检查 A", timestamp: now - 20_000, cursor: "b:1" },
        { role: "assistant", text: "OK", timestamp: now - 19_000, cursor: "b:2" },
      ],
    });
    expect(useChatStore.getState().bySessionId.s1.messages.map((m) => m.text)).toEqual([
      "检查 A",
      "OK",
      "检查 B",
      "OK",
    ]);

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "replace",
      messages: [
        { role: "user", text: "检查 A", timestamp: now - 20_000, cursor: "b:1" },
        { role: "assistant", text: "OK", timestamp: now - 19_000, cursor: "b:2" },
        {
          role: "activity",
          toolId: "persisted-tool-1",
          toolName: "Bash",
          text: "运行命令: pwd",
          status: "done",
          cursor: "b:3",
        },
      ],
    });
    useChatStore.getState().upsertAssistantSnapshot("s1", {
      turnId: "fresh-post-tool-turn",
      revision: 1,
      text: "OK",
      status: "completed",
    });
    expect(useChatStore.getState().bySessionId.s1.messages.map((m) => m.text)).toEqual([
      "检查 A",
      "OK",
      "运行命令: pwd",
      "OK",
    ]);
  });

  it("restores historical tool calls as durable activity messages", () => {
    useChatStore.getState().loadHistoryPage("s1", {
      mode: "replace",
      messages: [
        { role: "user", text: "运行测试", cursor: "b:1" },
        {
          role: "activity",
          text: "运行命令：pnpm test",
          toolId: "tool-history",
          toolName: "Bash",
          parameters: { command: "pnpm test" },
          status: "done",
          cursor: "b:2:1",
        },
        { role: "assistant", text: "测试通过。", cursor: "b:3" },
      ],
    });

    const activity = useChatStore.getState().bySessionId.s1.messages[1];
    expect(activity).toMatchObject({
      role: "activity",
      text: "运行命令：pnpm test",
      isPartial: false,
      activity: {
        id: "tool-history",
        toolName: "Bash",
        status: "done",
        details: [
          {
            title: "工具参数",
            content: '{\n  "command": "pnpm test"\n}',
          },
        ],
        durable: true,
      },
    });
  });

  it("refreshes stale chat state after reconnect while preserving queued and racing messages", () => {
    const refreshStartedAt = Date.now() + 10_000;
    useChatStore.getState().loadHistoryPage("s1", {
      mode: "replace",
      messages: [{ role: "user", text: "stale history", timestamp: 100 }],
    });
    useChatStore.getState().upsertActivityMessage("s1", {
      id: "stale-tool",
      source: "claude-native",
      kind: "tool",
      status: "running",
      text: "stale activity",
      durable: false,
    });
    useChatStore.getState().addUserMessage("s1", {
      id: "queued-user",
      role: "user",
      text: "queued locally",
      isPartial: false,
      timestamp: 200,
      toolCalls: [],
      deliveryStatus: "queued",
    });
    useChatStore.getState().addUserMessage("s1", {
      id: "racing-live",
      role: "user",
      text: "arrived during refresh",
      isPartial: false,
      timestamp: refreshStartedAt + 1,
      toolCalls: [],
    });
    useChatStore.getState().addUserMessage("s1", {
      id: "racing-live-duplicate",
      role: "user",
      text: "already captured by history",
      isPartial: false,
      timestamp: refreshStartedAt + 2,
      toolCalls: [],
    });
    useChatStore.getState().setInputDraft("s1", "unsent draft");

    useChatStore.getState().loadHistoryPage("s1", {
      mode: "refresh",
      preserveLiveSince: refreshStartedAt,
      hasMore: true,
      nextBefore: "before:1",
      messages: [
        { role: "user", text: "server old", timestamp: 100, cursor: "c:1" },
        { role: "assistant", text: "server while locked", timestamp: 300, cursor: "c:2" },
        {
          role: "user",
          text: "already captured by history",
          timestamp: refreshStartedAt + 2,
          cursor: "c:3",
        },
      ],
    });

    const slice = useChatStore.getState().bySessionId.s1;
    expect(slice.messages.map((message) => message.text)).toEqual([
      "server old",
      "server while locked",
      "already captured by history",
      "queued locally",
      "arrived during refresh",
    ]);
    expect(slice.messages.some((message) => message.isPartial)).toBe(false);
    expect(slice.messages.some((message) => message.role === "activity")).toBe(false);
    expect(slice.inputDraft).toBe("unsent draft");
    expect(slice.historyHasMore).toBe(true);
    expect(slice.historyNextBefore).toBe("before:1");
    expect(slice.historyLoading).toBe(false);
  });
});

describe("decision overlays", () => {
  const chat = useChatStore.getState;
  const id = "history-merge";
  const rows = () => chat().bySessionId[id].messages;
  const tool = {
    role: "activity",
    toolId: "tool",
    toolName: "Bash",
    text: "运行命令：pwd",
    cursor: "c1",
    status: "running",
  } as const;
  const decision = {
    requestId: "req",
    toolCallId: "tool",
    decisionKind: "tool_denied",
    summary: "运行命令",
    decidedAt: 50,
  } as const;
  it.each(["replace", "refresh", "prepend"] as const)(
    "joins a missing tool, stale history and a late receipt in %s",
    (mode) => {
      chat().clearSession(id);
      chat().replacePendingApprovals(id, [], [decision]);
      const key = rows()[0].id;
      chat().loadHistoryPage(id, { mode, messages: [tool] });
      chat().loadHistoryPage(id, {
        mode: "refresh",
        messages: [tool, { ...tool, toolId: "other", cursor: "c2" }],
      });
      expect(rows()).toMatchObject([
        { id: key, text: "已拒绝运行命令：pwd", activity: { denied: true, durable: true } },
        { text: "运行命令：pwd", activity: { status: "running" } },
      ]);
      chat().loadHistoryPage(id, { mode: "replace", messages: [] });
      expect(rows()).toMatchObject([{ id: key, text: "已拒绝运行命令：pwd" }]);
    },
  );
  it("does not split an assistant reply around a hook decision", () => {
    chat().clearSession(id);
    chat().appendAssistantText(id, "first");
    chat().replacePendingApprovals(
      id,
      [],
      [{ ...decision, toolCallId: undefined, decidedAt: Date.now() + 10 }],
    );
    chat().appendAssistantText(id, " second");
    expect(rows()).toMatchObject([
      { role: "assistant", text: "first second", isPartial: true },
      { text: "已拒绝运行命令" },
    ]);
  });
  it("keeps newer decisions when an old full snapshot arrives after a live denial", () => {
    chat().clearSession(id);
    const recent = Array.from({ length: 33 }, (_, i) => ({
      ...decision,
      toolCallId: undefined,
      requestId: `hook-${i}`,
      decidedAt: i + 1,
    }));
    chat().replacePendingApprovals(id, [], recent.slice(1));
    chat().replacePendingApprovals(id, [], recent.slice(0, 32));
    chat().loadHistoryPage(id, { mode: "refresh", messages: [] });
    expect(rows().map((m) => m.activity?.id)).toEqual(recent.slice(1).map((d) => d.requestId));
  });
  it("does not evict a live hook receipt or reinsert old refusals when paging", () => {
    chat().clearSession(id);
    chat().replacePendingApprovals(id, [], [{ ...decision, toolCallId: undefined }]);
    const receiptId = rows()[0].id;
    chat().loadHistoryPage(id, {
      mode: "prepend",
      messages: Array.from({ length: 40 }, (_, i) => ({
        ...tool,
        status: "error",
        denied: true,
        toolId: `old-${i}`,
        cursor: undefined,
      })),
    });
    expect(new Set(rows().map((m) => m.id)).size).toBe(41);
    chat().loadHistoryPage(id, { mode: "replace", messages: [] });
    expect(rows()).toMatchObject([{ id: receiptId, text: "已拒绝运行命令" }]);
  });
  it("merges an overlapping older page with new denial evidence in place", () => {
    chat().clearSession(id);
    chat().loadHistoryPage(id, { mode: "replace", messages: [tool] });
    const key = rows()[0].id;
    chat().loadHistoryPage(id, {
      mode: "prepend",
      messages: [{ ...tool, status: "error", denied: true }],
    });
    chat().loadHistoryPage(id, { mode: "refresh", messages: [tool] });
    expect(rows()).toMatchObject([
      { id: key, text: "已拒绝运行命令：pwd", activity: { denied: true } },
    ]);
  });
  it("preserves a history denial on late patches and keeps the original order on replay", () => {
    chat().clearSession(id);
    chat().loadHistoryPage(id, {
      mode: "replace",
      messages: [
        { role: "user", text: "start" },
        { ...tool, status: "error", denied: true },
        { role: "assistant", text: "end" },
      ],
    });
    const ids = rows().map((m) => m.id);
    chat().upsertActivityMessage(id, {
      id: "tool",
      kind: "tool",
      source: "claude-native",
      durable: false,
      text: tool.text,
      status: "running",
    });
    chat().completeActivityMessage(id, "tool", "done");
    chat().replacePendingApprovals(id, [], [decision]);
    expect(rows().map((m) => m.id)).toEqual(ids);
    expect(rows()[1]).toMatchObject({
      text: "已拒绝运行命令：pwd",
      isPartial: false,
      activity: { denied: true, status: "error" },
    });
    chat().loadHistory(id, [tool]);
    expect(rows()[0].activity?.denied).toBe(true);
  });
});
