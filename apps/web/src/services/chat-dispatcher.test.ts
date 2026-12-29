import { beforeEach, describe, expect, it, vi } from "vitest";

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/components/toast", () => ({
  toast: {
    loading: vi.fn(),
    success: toastSuccess,
    error: toastError,
  },
}));

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: null,
  wsManagerRef: null,
}));

import { createChatMessageHandler } from "./chat-dispatcher";
import { EMPTY_SLICE, useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import type { MessageEnvelope, RelayControlMessage } from "@dev-anywhere/shared";

function envelope(overrides: Partial<MessageEnvelope>): MessageEnvelope {
  return {
    type: "tool_use_request",
    sessionId: "s1",
    seq: 1,
    timestamp: Date.now(),
    source: "proxy",
    version: "1.0",
    payload: {
      toolId: "req-1",
      toolName: "Bash",
      parameters: { command: "pwd" },
    },
    ...overrides,
  } as MessageEnvelope;
}

describe("chat-dispatcher permission flow", () => {
  beforeEach(() => {
    useChatStore.getState().clearAllSessions();
    useSessionStore.setState({ sessions: [] });
    toastSuccess.mockReset();
    toastError.mockReset();
  });

  it("acks delivered permission requests and waits for proxy decision result", () => {
    const sendControl = vi.fn();
    const handle = createChatMessageHandler({ sendControl });

    handle(envelope({}));

    expect(sendControl).toHaveBeenCalledWith({
      type: "permission_request_delivered",
      sessionId: "s1",
      requestId: "req-1",
    });
    expect(useChatStore.getState().bySessionId.s1.pendingApprovals[0].status).toBe("pending");

    handle({
      type: "permission_decision_result",
      sessionId: "s1",
      requestId: "req-1",
      outcome: "allow",
      delivered: true,
    } as RelayControlMessage);

    expect(useChatStore.getState().bySessionId.s1.pendingApprovals[0].status).toBe("approved");
  });

  it("preserves provider-defined options from live permission requests", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });
    const options = [
      { optionId: "allow-1", name: "Allow this time", kind: "allow_once" as const },
      { optionId: "reject-1", name: "Do not continue", kind: "reject_once" as const },
    ];

    handle(
      envelope({
        payload: {
          toolId: "req-dynamic",
          toolName: "AskUserQuestion",
          parameters: { question: "Continue?" },
          options,
        },
      }),
    );

    expect(useChatStore.getState().bySessionId.s1.pendingApprovals[0]).toMatchObject({
      requestId: "req-dynamic",
      options,
      status: "pending",
    });
  });

  const question = {
    id: "color",
    header: "配色",
    prompt: "喜欢哪些颜色？",
    options: [
      { id: "red", label: "红色" },
      { id: "blue", label: "蓝色" },
    ],
    allowMultiple: true,
    allowOther: true,
  };

  it("upgrades the original activity in place and ignores later tool inputs", () => {
    const handle = createChatMessageHandler(null);
    const messages = () => useChatStore.getState().bySessionId.s1.messages;
    const tool = envelope({
      type: "assistant_tool_use",
      payload: { toolId: "native", toolName: "Run ask_question", parameters: {} },
    });
    handle(tool);
    const id = messages()[0].id;
    handle(
      envelope({
        payload: {
          toolId: "approval",
          toolName: "AskQuestion",
          parameters: {},
          cursorPrompt: { type: "ask_question", toolCallId: "native", questions: [question] },
        },
      }),
    );
    handle(tool);
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toBe("提问：喜欢哪些颜色？");
    expect(messages()[0].activity?.details).toEqual([
      { title: "选项", content: "1. 红色\n2. 蓝色" },
    ]);
    handle({
      type: "permission_decision_result",
      sessionId: "s1",
      requestId: "approval",
      delivered: true,
      outcome: "allow",
      cursorAnswer: {
        type: "ask_question",
        outcome: "answered",
        answers: [{ questionId: "color", selectedOptionIds: ["blue", "red"], freeText: "浅绿" }],
      },
    });
    const resolved = messages()[0];
    expect(resolved).toMatchObject({
      id,
      text: "提问：喜欢哪些颜色？",
      isPartial: false,
      activity: {
        id: "native",
        status: "done",
        details: [{ title: "你的回答", content: "蓝色、红色、浅绿" }],
      },
    });
    handle(tool);
    expect(messages()).toEqual([resolved]);
  });

  it("applies another client's answer to a replayed approval, masking password fields even on unmasked input", () => {
    const handle = createChatMessageHandler(null);
    handle({
      type: "pending_approvals_push",
      sessionId: "s1",
      approvals: [
        {
          requestId: "replayed",
          toolName: "requestUserInput",
          input: {},
          cursorPrompt: {
            type: "ask_question",
            questions: [{ id: "token", prompt: "访问密钥？", options: [], secret: true }, question],
          },
        },
      ],
    });
    handle({
      type: "permission_decision_result",
      sessionId: "s1",
      requestId: "replayed",
      delivered: true,
      outcome: "allow",
      cursorAnswer: {
        type: "ask_question",
        outcome: "answered",
        answers: [
          { questionId: "color", selectedOptionIds: ["red"] },
          { questionId: "token", selectedOptionIds: [], freeText: "private-input" },
        ],
      },
    });
    const slice = useChatStore.getState().bySessionId.s1;
    expect(JSON.stringify(slice)).not.toContain("private-input");
    expect(slice.messages).toHaveLength(1);
    expect(slice.messages[0]).toMatchObject({
      text: "提问：访问密钥？（共 2 题）",
      activity: {
        id: "replayed",
        details: [
          { title: "问题 1", content: "访问密钥？" },
          { title: "你的回答", content: "••••••" },
          { title: "问题 2（配色）", content: question.prompt },
          { title: "你的回答", content: "红色" },
        ],
      },
    });
  });

  it("falls back to the request ID and records a skipped question without a preceding tool call", () => {
    const handle = createChatMessageHandler(null);
    handle(
      envelope({
        payload: {
          toolId: "kimi",
          toolName: "AskUserQuestion",
          parameters: {},
          cursorPrompt: { type: "ask_question", questions: [question] },
        },
      }),
    );
    handle({
      type: "permission_decision_result",
      sessionId: "s1",
      requestId: "kimi",
      delivered: true,
      outcome: "deny",
    });
    const { messages } = useChatStore.getState().bySessionId.s1;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      text: "提问：喜欢哪些颜色？",
      activity: { id: "kimi", status: "done" },
    });
    expect(messages[0].activity?.details).toEqual([{ title: "你的回答", content: "已跳过" }]);
  });

  it("removes a stale approval when the proxy can no longer deliver the decision", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });
    handle(envelope({}));
    useChatStore.getState().markApprovalSubmitted("s1", "req-1");

    handle({
      type: "permission_decision_result",
      sessionId: "s1",
      requestId: "req-1",
      outcome: "deny",
      delivered: false,
      message: "Permission request is no longer pending.",
    } as RelayControlMessage);

    expect(useChatStore.getState().bySessionId.s1.pendingApprovals).toEqual([]);
    expect(toastError).toHaveBeenCalledWith("审批请求已失效，已刷新状态");
  });

  it("only notifies the submitting viewer once and restores the still-pending prompt", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });
    handle(envelope({}));
    const failure = {
      type: "permission_decision_result",
      sessionId: "s1",
      requestId: "req-1",
      outcome: "deny",
      delivered: false,
    } as const;
    handle(failure);
    expect(toastError).not.toHaveBeenCalled();
    const store = useChatStore.getState();
    store.markApprovalSubmitted("s1", "req-1");
    handle(failure);
    handle(failure);
    expect(toastError).toHaveBeenCalledTimes(1);
    const pending = () => useChatStore.getState().bySessionId.s1.pendingApprovals[0];
    expect(pending()).toMatchObject({ status: "pending", submitted: false });
    store.markApprovalSubmitted("s1", "req-1");
    expect(pending().submitted).toBe(true);
    handle({
      type: "pending_approvals_push",
      sessionId: "s1",
      approvals: [{ requestId: "req-1", toolName: "Bash", input: {} }],
    });
    expect(pending().submitted).toBeFalsy();
  });

  it.each([true, false])(
    "merges decision, failure and delayed tool use in either order (result first = %s)",
    (resultFirst) => {
      const handle = createChatMessageHandler({ sendControl: vi.fn() });
      const slice = () => useChatStore.getState().bySessionId.s1;
      const use = envelope({
        type: "assistant_tool_use",
        payload: { toolName: "Bash", toolId: "call", parameters: { command: "pwd" } },
      });
      const failure = envelope({
        type: "tool_result",
        payload: { toolId: "call", isError: true, denied: true, result: "private stderr" },
      });
      const receipt = {
        requestId: "rq",
        toolCallId: "call",
        decisionKind: "tool_denied",
        summary: "运行命令",
        decidedAt: 20,
      } as const;
      const decision = {
        type: "permission_decision_result",
        sessionId: "s1",
        ...receipt,
        outcome: "deny",
        delivered: true,
      } as const;
      handle(
        envelope({
          payload: { toolId: "rq", toolCallId: "call", toolName: "Bash", parameters: {} },
        }),
      );
      if (resultFirst) handle(failure);
      else handle(use);
      const originalKey = slice().messages[0].id;
      expect(slice().pendingApprovals[0].status).toBe("pending");
      handle(decision);
      handle(resultFirst ? use : failure);
      handle(decision);
      handle(
        envelope({
          type: "tool_result",
          payload: { toolId: "call", isError: false, result: "ok" },
        }),
      );
      handle({
        type: "pending_approvals_push",
        sessionId: "s1",
        approvals: [{ requestId: "rq", toolCallId: "call", toolName: "Bash", input: {} }],
        recentDecisions: [receipt],
      });
      expect(slice().pendingApprovals).toHaveLength(0);
      expect(slice().messages).toMatchObject([
        {
          id: originalKey,
          text: "已拒绝运行命令：pwd",
          isPartial: false,
          activity: { status: "error", denied: true },
        },
      ]);
      expect(JSON.stringify(slice().messages)).not.toContain("private stderr");
    },
  );

  it("does not approve or deny a request merely because a tool with a colliding id finished", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });
    handle(envelope({}));
    handle(
      envelope({
        type: "tool_result",
        payload: { toolId: "req-1", result: "stderr --password hidden", isError: true },
      }),
    );
    handle(
      envelope({
        type: "assistant_tool_use",
        payload: { toolId: "req-1", toolName: "Read", parameters: {} },
      }),
    );
    expect(useChatStore.getState().bySessionId.s1.pendingApprovals[0].status).toBe("pending");
    handle({
      type: "permission_decision_result",
      sessionId: "s1",
      requestId: "req-1",
      outcome: "deny",
      delivered: true,
    });
    const messages = useChatStore.getState().bySessionId.s1.messages;
    expect(messages).toMatchObject([
      { activity: { status: "error", output: "stderr --password [redacted]" } },
    ]);
    expect(messages[0].activity?.denied).toBeFalsy();
  });

  it("keeps an unbound hook denial, permissions and plan decisions separate without interrupting a stream", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });
    const store = useChatStore.getState();
    store.upsertAssistantSnapshot("s1", {
      turnId: "t",
      revision: 1,
      text: "partial",
      status: "streaming",
    });
    const decisions = [
      {
        requestId: "hook",
        decisionKind: "tool_denied" as const,
        summary: "运行命令",
        decidedAt: Date.now(),
      },
      {
        requestId: "grant",
        decisionKind: "tool_denied" as const,
        summary: "权限请求",
        decidedAt: Date.now(),
      },
      {
        requestId: "yes",
        decisionKind: "plan_accepted" as const,
        summary: "执行计划",
        decidedAt: Date.now(),
      },
      {
        requestId: "no",
        decisionKind: "plan_rejected" as const,
        summary: "执行计划",
        decidedAt: Date.now(),
      },
    ];
    for (const item of decisions)
      handle({
        type: "permission_decision_result",
        sessionId: "s1",
        ...item,
        outcome: item.decisionKind === "plan_accepted" ? "allow" : "deny",
        delivered: true,
      });
    const replay = {
      type: "pending_approvals_push" as const,
      sessionId: "s1",
      approvals: [],
      recentDecisions: decisions,
    };
    handle(replay);
    const rows = () => useChatStore.getState().bySessionId.s1.messages;
    expect(rows()[0]).toMatchObject({ text: "partial", isPartial: true });
    store.upsertAssistantSnapshot("s1", {
      turnId: "t",
      revision: 2,
      text: "updated",
      status: "streaming",
    });
    const expected = ["已拒绝运行命令", "已拒绝权限请求", "已接受执行计划", "已拒绝执行计划"];
    for (const mode of ["refresh", "replace", "prepend"] as const) {
      store.loadHistoryPage("s1", { mode, messages: [] });
      expect(rows().map((m) => m.text)).toEqual(["updated", ...expected]);
    }
    store.clearSession("s1");
    handle(replay);
    handle(replay);
    expect(rows().map((m) => m.text)).toEqual(expected);
    expect(rows()[2].activity?.status).toBe("done");
    expect(rows()[3].activity?.denied).toBe(true);
    // The same string in the unrelated tool-id namespace must not inherit a refusal.
    handle(
      envelope({
        type: "assistant_tool_use",
        payload: { toolId: "grant", toolName: "Bash", parameters: { command: "ls" } },
      }),
    );
    expect(rows().at(-1)?.activity?.status).toBe("running");
  });

  it("replaces stale local approvals with the pending queue replayed after refresh", () => {
    const sendControl = vi.fn();
    const handle = createChatMessageHandler({ sendControl });

    handle(envelope({ payload: { toolId: "req-1", toolName: "Bash", parameters: {} } }));
    handle(envelope({ payload: { toolId: "req-2", toolName: "Read", parameters: {} } }));
    handle(envelope({ payload: { toolId: "req-3", toolName: "Write", parameters: {} } }));
    handle({
      type: "permission_decision_result",
      sessionId: "s1",
      requestId: "req-1",
      outcome: "allow",
      delivered: true,
    } as RelayControlMessage);

    handle({
      type: "pending_approvals_push",
      sessionId: "s1",
      approvals: [
        {
          requestId: "req-2",
          toolName: "Read",
          input: { file_path: "/tmp/a" },
          options: [
            { optionId: "allow-2", name: "Allow read", kind: "allow_once" },
            { optionId: "deny-2", name: "Skip read", kind: "reject_once" },
          ],
        },
        { requestId: "req-3", toolName: "Write", input: { file_path: "/tmp/b" } },
      ],
    } as RelayControlMessage);

    expect(useChatStore.getState().bySessionId.s1.pendingApprovals).toEqual([
      {
        requestId: "req-2",
        toolName: "Read",
        input: { file_path: "/tmp/a" },
        options: [
          { optionId: "allow-2", name: "Allow read", kind: "allow_once" },
          { optionId: "deny-2", name: "Skip read", kind: "reject_once" },
        ],
        status: "pending",
      },
      {
        requestId: "req-3",
        toolName: "Write",
        input: { file_path: "/tmp/b" },
        status: "pending",
      },
    ]);
    expect(sendControl).toHaveBeenCalledWith({
      type: "permission_request_delivered",
      sessionId: "s1",
      requestId: "req-2",
    });
    expect(sendControl).toHaveBeenCalledWith({
      type: "permission_request_delivered",
      sessionId: "s1",
      requestId: "req-3",
    });
  });

  it("uses turn_result.result as JSON fallback when no assistant message arrived", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });

    handle({
      type: "turn_result",
      sessionId: "s1",
      success: true,
      isError: false,
      result: "OK",
    } as RelayControlMessage);

    const messages = useChatStore.getState().bySessionId.s1.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "assistant",
      text: "OK",
      isPartial: false,
    });
  });

  it("loads session history messages into chat store", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });

    handle({
      type: "session_history_messages",
      sessionId: "s1",
      messages: [
        { role: "user", text: "历史问题", timestamp: 100, cursor: "b:100" },
        { role: "assistant", text: "历史回复", timestamp: 200, cursor: "b:200" },
      ],
    } as RelayControlMessage);

    const messages = useChatStore.getState().bySessionId.s1.messages;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      id: "history-s1-b:100",
      role: "user",
      text: "历史问题",
      timestamp: 100,
    });
    expect(messages[1]).toMatchObject({
      id: "history-s1-b:200",
      role: "assistant",
      text: "历史回复",
      timestamp: 200,
    });
  });

  it("does not duplicate turn_result.result after streamed assistant text", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });

    handle(
      envelope({
        type: "assistant_message",
        payload: {
          turnId: "turn-1",
          revision: 1,
          text: "OK",
          status: "streaming",
        },
      }),
    );
    handle({
      type: "turn_result",
      sessionId: "s1",
      success: true,
      isError: false,
      result: "OK",
    } as RelayControlMessage);

    const messages = useChatStore.getState().bySessionId.s1.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "assistant",
      text: "OK",
      isPartial: false,
    });
  });

  it.each([
    { success: false, isError: false, result: "provider stopped unexpectedly" },
    { success: true, isError: true, result: "runtime reported an error" },
  ])(
    "shows the failure reason and fails running tools for $success/$isError turn_result",
    ({ success, isError, result }) => {
      const handle = createChatMessageHandler({ sendControl: vi.fn() });

      handle(
        envelope({
          type: "assistant_tool_use",
          payload: {
            toolId: "tool-running",
            toolName: "Bash",
            parameters: { command: "pnpm test" },
          },
        }),
      );
      handle(
        envelope({
          type: "assistant_message",
          payload: {
            turnId: "turn-streaming",
            revision: 1,
            text: "partial streamed answer",
            status: "streaming",
          },
        }),
      );

      handle({ type: "turn_result", sessionId: "s1", success, isError, result });

      const slice = useChatStore.getState().bySessionId.s1;
      expect(
        slice.messages
          .filter((message) => message.role === "assistant")
          .map((message) => message.text),
      ).toEqual(["partial streamed answer", result]);
      expect(slice.messages.find((message) => message.role === "activity")?.activity?.status).toBe(
        "error",
      );
      expect(slice.messages.every((message) => !message.isPartial)).toBe(true);
      expect(slice.turnCompletionVersion).toBe(1);
    },
  );

  it("shows a generic failure reason when turn_result has no result text", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });

    handle({
      type: "turn_result",
      sessionId: "s1",
      success: false,
      isError: true,
      result: "  ",
    });

    expect(useChatStore.getState().bySessionId.s1.messages.at(-1)).toMatchObject({
      role: "assistant",
      text: "本轮执行失败",
      isPartial: false,
    });
  });

  it("does not duplicate a failure reason already emitted as the final assistant snapshot", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });

    handle(
      envelope({
        type: "assistant_message",
        payload: {
          turnId: "turn-failed",
          revision: 1,
          text: "compaction failed",
          status: "completed",
        },
      }),
    );
    handle({
      type: "turn_result",
      sessionId: "s1",
      success: false,
      isError: true,
      result: "compaction failed",
    });

    expect(useChatStore.getState().bySessionId.s1.messages).toHaveLength(1);
  });

  it("flushes the queued user input batch as one prompt after a JSON turn completes", () => {
    const relay = { sendControl: vi.fn(), sendEnvelope: vi.fn() };
    const handler = createChatMessageHandler(relay);
    useChatStore.setState({
      bySessionId: {
        s1: {
          ...EMPTY_SLICE,
          messages: [
            {
              id: "queued-1",
              role: "user",
              text: "first queued",
              isPartial: false,
              timestamp: 1,
              toolCalls: [],
              deliveryStatus: "queued",
            },
            {
              id: "queued-2",
              role: "user",
              text: "second queued",
              isPartial: false,
              timestamp: 2,
              toolCalls: [],
              deliveryStatus: "queued",
            },
          ],
        },
      },
    });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          state: "idle",
          provider: "claude",
          mode: "json",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });

    handler({
      type: "turn_result",
      sessionId: "s1",
      success: true,
      isError: false,
      result: "",
    });

    expect(relay.sendEnvelope).toHaveBeenCalledTimes(1);
    expect(relay.sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "user_input",
        sessionId: "s1",
        payload: { text: "first queued\n\nsecond queued", messageId: "queued-1" },
      }),
    );
    expect(useChatStore.getState().bySessionId.s1.messages[0].deliveryStatus).toBeUndefined();
    expect(useChatStore.getState().bySessionId.s1.messages[1].deliveryStatus).toBeUndefined();
    expect(useSessionStore.getState().sessions.find((s) => s.sessionId === "s1")?.state).toBe(
      "working",
    );
  });

  it("also flushes queued input after a failed turn instead of stranding it", () => {
    const relay = { sendControl: vi.fn(), sendEnvelope: vi.fn() };
    const handler = createChatMessageHandler(relay);
    useChatStore.setState({
      bySessionId: {
        s1: {
          ...EMPTY_SLICE,
          messages: [
            {
              id: "queued-after-failure",
              role: "user",
              text: "continue with this",
              isPartial: false,
              timestamp: 1,
              toolCalls: [],
              deliveryStatus: "queued",
            },
          ],
        },
      },
    });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          state: "idle",
          provider: "claude",
          mode: "json",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });

    handler({
      type: "turn_result",
      sessionId: "s1",
      success: false,
      isError: true,
      result: "previous turn failed",
    });

    expect(relay.sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "user_input",
        sessionId: "s1",
        payload: { text: "continue with this", messageId: "queued-after-failure" },
      }),
    );
    expect(
      useChatStore
        .getState()
        .bySessionId.s1.messages.find((message) => message.id === "queued-after-failure")
        ?.deliveryStatus,
    ).toBeUndefined();
    expect(useSessionStore.getState().sessions.find((s) => s.sessionId === "s1")?.state).toBe(
      "working",
    );
  });

  it("turns native assistant tool use into an activity bubble boundary", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });

    handle(
      envelope({
        type: "assistant_message",
        payload: {
          turnId: "turn-1",
          revision: 1,
          text: "我先跑一下测试。",
          status: "completed",
        },
      }),
    );
    handle(
      envelope({
        type: "assistant_tool_use",
        payload: {
          toolId: "tool-1",
          toolName: "Bash",
          parameters: { command: "pnpm test -- --token=abc123" },
        },
      }),
    );
    handle(
      envelope({
        type: "assistant_message",
        payload: {
          turnId: "turn-2",
          revision: 1,
          text: "测试跑完了。",
          status: "streaming",
        },
      }),
    );

    const messages = useChatStore.getState().bySessionId.s1.messages;
    expect(messages.map((m) => m.role)).toEqual(["assistant", "activity", "assistant"]);
    expect(messages[0]).toMatchObject({ text: "我先跑一下测试。", isPartial: false });
    expect(messages[1]).toMatchObject({
      role: "activity",
      activity: {
        id: "tool-1",
        source: "claude-native",
        kind: "tool",
        status: "running",
        toolName: "Bash",
      },
    });
    expect(messages[1].text).toContain("运行命令");
    expect(messages[1].text).not.toContain("abc123");
    expect(messages[2]).toMatchObject({ text: "测试跑完了。", isPartial: true });
  });

  it("replaces a full snapshot and ignores older or duplicate revisions", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });
    const snapshot = (revision: number, text: string) =>
      envelope({
        type: "assistant_message",
        payload: { turnId: "turn-reconnect", revision, text, status: "streaming" },
      });

    handle(snapshot(2, "完整前半段和后半段。"));
    handle(snapshot(1, "完整前半段"));
    handle(snapshot(2, "重复版本不应覆盖"));
    handle(snapshot(3, "完整前半段和后半段。继续。"));

    expect(useChatStore.getState().bySessionId.s1.messages).toHaveLength(1);
    expect(useChatStore.getState().bySessionId.s1.messages[0]).toMatchObject({
      text: "完整前半段和后半段。继续。",
      revision: 3,
      isPartial: true,
    });
  });

  it("attaches raw file edit details to native activity bubbles", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });

    handle(
      envelope({
        type: "assistant_tool_use",
        payload: {
          toolId: "tool-edit",
          toolName: "Edit",
          parameters: {
            file_path: "/tmp/output.txt",
            old_string: "before\ntext",
            new_string: "after\ntext",
          },
        },
      }),
    );

    const message = useChatStore.getState().bySessionId.s1.messages[0];
    expect(message.text).toBe("编辑文件：/tmp/output.txt");
    expect(message.activity?.details).toEqual([
      {
        kind: "diff",
        title: "变更预览",
        content: "before\ntext\nafter\ntext",
        oldContent: "before\ntext",
        newContent: "after\ntext",
      },
    ]);
  });

  it("keeps native permission requests in the approval queue without duplicate activity bubbles", () => {
    const sendControl = vi.fn();
    const handle = createChatMessageHandler({ sendControl });

    handle(
      envelope({
        type: "tool_use_request",
        payload: {
          toolId: "req-approval",
          toolName: "Write",
          parameters: { file_path: "/tmp/output.txt", content: "secret=123" },
        },
      }),
    );

    const messages = useChatStore.getState().bySessionId.s1.messages;
    expect(messages).toHaveLength(0);
    expect(useChatStore.getState().bySessionId.s1.pendingApprovals[0].status).toBe("pending");
    expect(sendControl).toHaveBeenCalledWith({
      type: "permission_request_delivered",
      sessionId: "s1",
      requestId: "req-approval",
    });
  });

  it("replays pending approvals without inserting waiting activity bubbles", () => {
    const sendControl = vi.fn();
    const handle = createChatMessageHandler({ sendControl });

    handle({
      type: "pending_approvals_push",
      sessionId: "s1",
      approvals: [{ requestId: "req-1", toolName: "Grep", input: { pattern: "LLMClient" } }],
    } as RelayControlMessage);

    const slice = useChatStore.getState().bySessionId.s1;
    expect(slice.messages).toHaveLength(0);
    expect(slice.pendingApprovals).toEqual([
      {
        requestId: "req-1",
        toolName: "Grep",
        input: { pattern: "LLMClient" },
        status: "pending",
      },
    ]);
    expect(sendControl).toHaveBeenCalledWith({
      type: "permission_request_delivered",
      sessionId: "s1",
      requestId: "req-1",
    });
  });

  it("marks native tool activity terminal when tool_result arrives", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });

    handle(
      envelope({
        type: "assistant_tool_use",
        payload: {
          toolId: "tool-1",
          toolName: "Read",
          parameters: { file_path: "/tmp/input.txt" },
        },
      }),
    );
    handle(
      envelope({
        type: "tool_result",
        payload: { toolId: "tool-1", result: "ok", isError: false },
      }),
    );

    const message = useChatStore.getState().bySessionId.s1.messages[0];
    expect(message.activity?.status).toBe("done");
    expect(message.isPartial).toBe(false);
  });

  it("shows a completion toast for compact turn_result while the session is compacting", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "compacting",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });

    handle({
      type: "turn_result",
      sessionId: "s1",
      success: true,
      isError: false,
      result: "上下文压缩完成。",
    } as RelayControlMessage);

    expect(toastSuccess).toHaveBeenCalledWith("上下文压缩完成", { id: "compact-s1" });
    expect(toastError).not.toHaveBeenCalled();
  });

  it("shows an error toast when compact turn_result fails", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "compacting",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
    });

    handle({
      type: "turn_result",
      sessionId: "s1",
      success: false,
      isError: true,
      result: "上下文压缩失败：No messages to compact",
    } as RelayControlMessage);

    expect(toastError).toHaveBeenCalledWith("上下文压缩失败：No messages to compact", {
      id: "compact-s1",
    });
    expect(useChatStore.getState().bySessionId.s1.messages).toMatchObject([
      { role: "assistant", text: "上下文压缩失败：No messages to compact" },
    ]);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it.each(["idle", "compacting"] as const)(
    "reports a compact start rejection once without adding a message (state: %s)",
    (state) => {
      const handle = createChatMessageHandler(null);
      useSessionStore.setState({
        sessions: [
          {
            sessionId: "s1",
            kind: "agent",
            mode: "json",
            provider: "antigravity",
            state,
            cwd: "/tmp/project",
            lastActive: 1,
          },
        ],
      });
      const result = "上下文压缩失败：当前还没有可压缩的对话历史";
      handle({
        type: "turn_result",
        sessionId: "s1",
        success: false,
        isError: true,
        compactStartFailed: true,
        result,
      });

      expect(toastError).toHaveBeenCalledExactlyOnceWith(result, { id: "compact-s1" });
      expect(useSessionStore.getState().sessions[0].state).toBe("idle");
      expect(useChatStore.getState().bySessionId.s1).toMatchObject({
        messages: [],
        turnCompletionVersion: 1,
      });
    },
  );

  it("renders accepted user_input envelopes idempotently across clients", () => {
    const handle = createChatMessageHandler({ sendControl: vi.fn() });
    const acceptedInput = envelope({
      type: "user_input",
      sessionId: "s1",
      timestamp: 1234,
      source: "proxy",
      payload: { text: "hello from phone", messageId: "s1-user-client-1" },
    });

    handle(acceptedInput);
    handle(acceptedInput);

    const messages = useChatStore.getState().bySessionId.s1.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: "s1-user-client-1",
      role: "user",
      text: "hello from phone",
      isPartial: false,
      timestamp: 1234,
    });
  });

  it("flushes locally queued follow-up prompts when authoritative session_list or session_status reports idle after reconnect", () => {
    const sendEnvelope = vi.fn();
    const handle = createChatMessageHandler({ sendControl: vi.fn(), sendEnvelope });
    useChatStore.getState().addUserMessage("s1", {
      id: "queued-1",
      role: "user",
      text: "重连后继续执行",
      isPartial: false,
      timestamp: 100,
      toolCalls: [],
      deliveryStatus: "queued",
    });

    handle(
      envelope({
        type: "session_status",
        sessionId: "s1",
        payload: { sessionId: "s1", state: "idle", lastActive: 200 },
      }),
    );

    expect(sendEnvelope).toHaveBeenCalledTimes(1);
    expect(sendEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "user_input",
        sessionId: "s1",
        payload: { text: "重连后继续执行", messageId: "queued-1" },
      }),
    );
    expect(useChatStore.getState().bySessionId.s1.messages[0].deliveryStatus).toBeUndefined();
  });
});
