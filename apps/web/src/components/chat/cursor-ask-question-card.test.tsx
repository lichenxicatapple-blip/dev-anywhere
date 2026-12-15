import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useAppStore } from "@/stores/app-store";
import type { ToolApprovalRequest } from "@/stores/chat-store";
import { CursorAskQuestionCard } from "./cursor-ask-question-card";

const { sendControl } = vi.hoisted(() => ({
  sendControl: vi.fn(),
}));

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    sendControl,
  },
}));

afterEach(() => {
  cleanup();
  sendControl.mockReset();
  useAppStore.setState({ connected: false, proxyOnline: false });
});

function makeApproval(): ToolApprovalRequest {
  return {
    requestId: "q-1",
    toolName: "AskQuestion",
    input: {},
    status: "pending",
    cursorPrompt: {
      type: "ask_question",
      title: "Need input",
      questions: [
        {
          id: "q1",
          prompt: "Which mode?",
          options: [
            { id: "agent", label: "Agent" },
            { id: "plan", label: "Plan" },
          ],
        },
      ],
    },
  };
}

describe("CursorAskQuestionCard", () => {
  it("uses the localized fallback and requires a preset or nonblank custom response for paired fields", () => {
    useAppStore.setState({ connected: true, proxyOnline: true });
    const approval = makeApproval();
    if (approval.cursorPrompt?.type !== "ask_question") throw new Error("missing question");
    delete approval.cursorPrompt.title;
    Object.assign(approval.cursorPrompt.questions[0], { allowOther: true, optional: false });
    render(<CursorAskQuestionCard approval={approval} sessionId="s1" />);
    expect(screen.getByText("需要你选择")).toBeInTheDocument();
    expect(screen.queryByText("可选")).not.toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "提交" });
    const input = screen.getByPlaceholderText("输入其他回答…");
    expect(submit).toBeDisabled();
    fireEvent.change(input, { target: { value: "   " } });
    expect(submit).toBeDisabled();
    fireEvent.change(input, { target: { value: "我有其他想法" } });
    expect(submit).toBeEnabled();
    fireEvent.change(input, { target: { value: "" } });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Plan" }));
    expect(submit).toBeEnabled();
  });

  it("submits selected answers", async () => {
    useAppStore.setState({ connected: true, proxyOnline: true });
    sendControl.mockReturnValue(true);
    render(<CursorAskQuestionCard approval={makeApproval()} sessionId="s1" />);
    fireEvent.click(screen.getByRole("radio", { name: "Agent" }));
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith({
        type: "tool_approve",
        sessionId: "s1",
        payload: {
          toolId: "q-1",
          cursorAnswer: {
            type: "ask_question",
            outcome: "answered",
            answers: [{ questionId: "q1", selectedOptionIds: ["agent"] }],
          },
        },
      }),
    );
  });

  it("can skip the question", async () => {
    useAppStore.setState({ connected: true, proxyOnline: true });
    sendControl.mockReturnValue(true);
    render(<CursorAskQuestionCard approval={makeApproval()} sessionId="s1" />);
    fireEvent.click(screen.getByRole("button", { name: "跳过" }));
    await waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith({
        type: "tool_deny",
        sessionId: "s1",
        payload: {
          toolId: "q-1",
          cursorAnswer: { type: "ask_question", outcome: "skipped" },
        },
      }),
    );
  });
  it("keeps a single choice and free text mutually exclusive and validates required answers", () => {
    useAppStore.setState({ connected: true, proxyOnline: true });
    sendControl.mockReturnValue(true);
    const approval: ToolApprovalRequest = {
      ...makeApproval(),
      cursorPrompt: {
        type: "ask_question",
        questions: [
          {
            id: "q1",
            header: "存储",
            prompt: "存在哪里？",
            options: [
              { id: "a", label: "本地", description: "保存在这台开发机", recommended: true },
            ],
            allowOther: true,
            otherPlaceholder: "其他位置",
          },
          { id: "q2", prompt: "请输入口令", secret: true, options: [] },
          { id: "q3", prompt: "备注", optional: true, options: [] },
        ],
      },
    };
    const { rerender } = render(<CursorAskQuestionCard approval={approval} sessionId="s1" />);
    expect(screen.getByText("需要你选择")).toBeInTheDocument();
    expect(screen.getByText("存储")).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "存在哪里？" })).toBeInTheDocument();
    const preset = screen.getByRole("radio", { name: /本地.*推荐.*保存在这台开发机/ });
    const other = screen.getByRole("textbox", { name: "存在哪里？" });
    const secret = screen.getByLabelText("请输入口令");
    expect(other).toHaveAttribute("placeholder", "其他位置");
    expect(secret).toHaveAttribute("type", "password");
    const submit = screen.getByRole("button", { name: "提交" });
    fireEvent.click(screen.getByText("保存在这台开发机"));
    expect(preset).toBeChecked();
    fireEvent.change(other, { target: { value: "  移动硬盘  " } });
    expect(preset).not.toBeChecked();
    fireEvent.click(preset);
    expect(other).toHaveValue("");
    fireEvent.change(secret, { target: { value: "   " } });
    expect(submit).toBeDisabled();
    fireEvent.change(secret, { target: { value: "test-only" } });
    fireEvent.change(other, { target: { value: "  移动硬盘  " } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(sendControl.mock.calls[0][0].payload.cursorAnswer.answers).toEqual([
      { questionId: "q1", selectedOptionIds: [], freeText: "移动硬盘" },
      { questionId: "q2", selectedOptionIds: [], freeText: "test-only" },
      { questionId: "q3", selectedOptionIds: [] },
    ]);
    expect(submit).toBeDisabled();
    rerender(
      <CursorAskQuestionCard approval={{ ...approval, status: "approved" }} sessionId="s1" />,
    );
    expect(screen.getByText("已回答：提问")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("test-only")).not.toBeInTheDocument();
  });

  it("combines multiple options with free text and retries a failed send or renewed pending request", () => {
    useAppStore.setState({ connected: true, proxyOnline: true });
    sendControl.mockReturnValueOnce(false).mockReturnValue(true);
    const approval = makeApproval();
    if (approval.cursorPrompt?.type !== "ask_question") throw new Error("missing question");
    Object.assign(approval.cursorPrompt.questions[0], { allowMultiple: true, allowOther: true });
    const { rerender } = render(<CursorAskQuestionCard approval={approval} sessionId="s1" />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Agent" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Plan" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: " Extra " } });
    const submit = screen.getByRole("button", { name: "提交" });
    fireEvent.click(submit);
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    expect(sendControl.mock.calls[1][0].payload.cursorAnswer.answers).toEqual([
      { questionId: "q1", selectedOptionIds: ["agent", "plan"], freeText: "Extra" },
    ]);
    rerender(<CursorAskQuestionCard approval={{ ...approval }} sessionId="s1" />);
    expect(submit).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Agent" }));
    fireEvent.click(submit);
    expect(sendControl.mock.calls[2][0].payload.cursorAnswer.answers[0].selectedOptionIds).toEqual([
      "plan",
    ]);
  });
});
