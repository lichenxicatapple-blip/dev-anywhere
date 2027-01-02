import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { VoicePilotContext, type VoicePilotControls } from "@/voice/voice-pilot-context";
import { DEFAULT_VOICE_PILOT_STATE, useVoicePilotStore } from "@/voice/voice-pilot-store";
import { VoiceDrivingReturnHandle, VoiceDrivingSheet } from "./voice-driving-sheet";

const sendControl = vi.fn(() => true);
vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    sendControl: (...args: Parameters<typeof sendControl>) => sendControl(...args),
  },
}));

function makeControls(): VoicePilotControls {
  return {
    start: vi.fn(),
    stop: vi.fn(),
    updateTitle: vi.fn(),
    togglePause: vi.fn(),
    flushPendingDispatchNow: vi.fn(),
    flushHeldTranscriptNow: vi.fn(),
    discardDraft: vi.fn(),
    stopSpeaking: vi.fn(),
    replayLast: vi.fn(),
    startOnEntry: vi.fn(),
  };
}

function renderSheet(controls = makeControls()) {
  const result = render(
    <VoicePilotContext.Provider value={controls}>
      <VoiceDrivingSheet sessionId="s1" />
    </VoicePilotContext.Provider>,
  );
  return { ...result, controls };
}

describe("VoiceDrivingSheet", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    sendControl.mockReset().mockReturnValue(true);
    useChatStore.setState({ bySessionId: {} });
    useSessionStore.setState({
      sessions: [],
      agentStatusBySessionId: {},
      ptyStateBySessionId: {},
    });
    useVoicePilotStore.getState().resetAll();
    useVoicePilotStore.getState().patch("s1", {
      ...DEFAULT_VOICE_PILOT_STATE,
      enabled: true,
      phase: "listening",
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("renders natural Chinese listening, speaking interrupt, and mute controls", () => {
    const { controls } = renderSheet();
    expect(screen.getByRole("status")).toHaveTextContent("正在聆听");
    expect(screen.getByRole("button", { name: "静音" })).toBeVisible();
    expect(screen.getByRole("button", { name: "长按结束语音" })).toBeVisible();

    act(() => useVoicePilotStore.getState().patch("s1", { phase: "speaking" }));
    expect(screen.getByRole("status")).toHaveTextContent("正在播报");
    fireEvent.click(screen.getByRole("button", { name: "点击打断" }));
    expect(controls.stopSpeaking).toHaveBeenCalledOnce();
    expect(controls.togglePause).not.toHaveBeenCalled();

    act(() => useVoicePilotStore.getState().patch("s1", { phase: "paused" }));
    expect(screen.getByRole("status")).toHaveTextContent("已静音");
    expect(screen.getByRole("button", { name: "取消静音" })).toBeVisible();
  });

  it("shows thinking status while the agent is busy before speech starts", () => {
    renderSheet();
    expect(screen.getByRole("status")).toHaveTextContent("正在聆听");

    act(() =>
      useSessionStore.getState().setAgentStatus("s1", {
        provider: "codex",
        phase: "thinking",
        seq: 1,
        updatedAt: Date.now(),
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("正在思考");

    act(() => useVoicePilotStore.getState().patch("s1", { phase: "speaking" }));
    expect(screen.getByRole("status")).toHaveTextContent("正在播报");

    act(() => useVoicePilotStore.getState().patch("s1", { phase: "paused" }));
    expect(screen.getByRole("status")).toHaveTextContent("已静音");

    act(() => {
      useVoicePilotStore.getState().patch("s1", { phase: "listening" });
      useSessionStore.getState().setAgentStatus("s1", {
        provider: "codex",
        phase: "idle",
        seq: 2,
        updatedAt: Date.now(),
      });
    });
    expect(screen.getByRole("status")).toHaveTextContent("正在聆听");
  });

  function pointerEvent(
    type: string,
    init: { pointerId: number; clientX?: number; clientY?: number },
  ) {
    return Object.assign(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: init.clientX ?? 10,
        clientY: init.clientY ?? 10,
      }),
      { pointerId: init.pointerId, isPrimary: true },
    );
  }

  it("requires a 600ms hold to end voice and cancels on early release", () => {
    const { controls } = renderSheet();
    const end = screen.getByRole("button", { name: "长按结束语音" });

    fireEvent(end, pointerEvent("pointerdown", { pointerId: 1 }));
    expect(end).toHaveAttribute("data-holding", "true");
    act(() => vi.advanceTimersByTime(450));
    fireEvent(end, pointerEvent("pointerup", { pointerId: 1 }));
    expect(end).not.toHaveAttribute("data-holding");
    act(() => vi.advanceTimersByTime(300));
    expect(controls.stop).not.toHaveBeenCalled();

    fireEvent(end, pointerEvent("pointerdown", { pointerId: 2 }));
    expect(end).toHaveAttribute("data-holding", "true");
    act(() => vi.advanceTimersByTime(600));
    expect(controls.stop).toHaveBeenCalledOnce();
  });

  it("peeks chat without stopping voice and omits manual rotation controls", () => {
    const { controls } = renderSheet();
    expect(screen.queryByRole("button", { name: "旋转界面" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "查看聊天记录" }));
    expect(useVoicePilotStore.getState().bySessionId.s1?.surface).toBe("chat");
    expect(controls.stop).not.toHaveBeenCalled();
  });

  it("handles simple single-shot approvals and sends complex prompts back to chat", () => {
    renderSheet();
    act(() =>
      useChatStore.getState().replacePendingApprovals("s1", [
        {
          requestId: "req-1",
          toolName: "Bash",
          input: { command: "pnpm test" },
          status: "pending",
        },
      ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    expect(sendControl).toHaveBeenCalledWith({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "req-1", whitelistTool: false },
    });

    act(() =>
      useChatStore.getState().replacePendingApprovals("s1", [
        {
          requestId: "req-2",
          toolName: "AskQuestion",
          input: {},
          status: "pending",
          cursorPrompt: { type: "ask_question", questions: [] },
        },
      ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "回聊天处理" }));
    expect(useVoicePilotStore.getState().bySessionId.s1?.surface).toBe("chat");
  });

  it("returns to driving mode from the chat peek handle", () => {
    useVoicePilotStore.getState().patch("s1", { surface: "chat" });
    render(<VoiceDrivingReturnHandle sessionId="s1" />);
    fireEvent.click(screen.getByRole("button", { name: "返回驾驶模式" }));
    expect(useVoicePilotStore.getState().bySessionId.s1?.surface).toBe("driving");
  });
});
