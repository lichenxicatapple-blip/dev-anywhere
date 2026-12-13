import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { VoicePilotStatus } from "./voice-pilot-status";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";

describe("VoicePilotStatus", () => {
  beforeEach(() => {
    useVoicePilotStore.getState().resetAll();
  });

  afterEach(() => cleanup());

  it("stays hidden while Voice Pilot is disabled", () => {
    const { container } = render(<VoicePilotStatus sessionId="s1" />);

    expect(container.querySelector('[data-slot="voice-pilot-status"]')).toBeNull();
  });

  it("offers manual pause and describes voice resume only when the wake microphone is ready", () => {
    const store = useVoicePilotStore.getState();
    store.enable("s1");
    store.setPhase("s1", "listening");
    const panel = () => (
      <TooltipProvider>
        <VoicePilotStatus sessionId="s1" />
      </TooltipProvider>
    );
    const view = render(panel());
    fireEvent.click(screen.getByRole("button", { name: "暂停语音助手" }));
    expect(useVoicePilotStore.getState().bySessionId.s1?.pauseRequestSeq).toBe(1);
    store.setPhase("s1", "standby");
    view.rerender(panel());
    expect(screen.getByText("正在准备语音唤醒…")).not.toBeNull();
    store.setWakeStatus("s1", "ready");
    view.rerender(panel());
    expect(screen.queryByText("已暂停")).toBeNull();
    expect(screen.getByText("说「继续语音助手」恢复")).toHaveClass("text-center", "text-base");
    expect(screen.getByRole("button", { name: "继续" })).toHaveTextContent(/^$/);
    store.setWakeStatus("s1", "unavailable");
    view.rerender(panel());
    expect(screen.getByText("语音唤醒不可用，点播放键继续")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(useVoicePilotStore.getState().bySessionId.s1?.resumeRequestSeq).toBe(1);
  });

  it("shows the current state and can stop Voice Pilot", () => {
    useVoicePilotStore.getState().enable("s1");
    useVoicePilotStore.getState().setActivityLevel("s1", 0.72);
    useVoicePilotStore.getState().appendWaveform("s1", [
      { min: -0.25, max: 0.5 },
      { min: -0.5, max: 0.25 },
    ]);
    useVoicePilotStore.getState().setPhase("s1", "speaking");

    const { container } = render(
      <TooltipProvider>
        <VoicePilotStatus sessionId="s1" />
      </TooltipProvider>,
    );

    expect(screen.getByText("Voice Pilot")).not.toBeNull();
    expect(screen.getByText("播报")).not.toBeNull();
    expect(screen.queryByText("正在播报")).toBeNull();
    expect(
      container
        .querySelector('[data-slot="voice-pilot-waveform"]')
        ?.getAttribute("data-activity-level"),
    ).toBe("72");
    expect(
      container
        .querySelector('[data-slot="voice-pilot-waveform"]')
        ?.getAttribute("data-waveform-bins"),
    ).toBe("2");
    expect(
      container.querySelector('[data-slot="voice-pilot-waveform-curve"]')?.getAttribute("d"),
    ).toContain("L");
    expect(
      container.querySelector('[data-slot="voice-pilot-status"]')?.getAttribute("data-tone"),
    ).toBe("speak");
    const stopButton = screen.getByRole("button", { name: "停止 Voice Pilot" });
    expect(stopButton.textContent).toBe("");
    expect(stopButton.querySelector("svg")).not.toBeNull();
    fireEvent.click(stopButton);

    expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
      enabled: false,
      phase: "idle",
    });
  });

  it("distinguishes initialization from listening and requires opt-in to continue without the lock", () => {
    const store = useVoicePilotStore.getState();
    store.enable("s1", true);
    store.setSpeaker("s1", "initializing");
    const view = render(
      <TooltipProvider>
        <VoicePilotStatus sessionId="s1" />
      </TooltipProvider>,
    );
    expect(screen.getByText("正在验证声纹")).toBeVisible();
    expect(screen.queryByText("聆听")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    view.unmount();
    store.setSpeaker("s1", "failed");
    store.setPhase("s1", "suspended");
    render(
      <TooltipProvider>
        <VoicePilotStatus sessionId="s1" />
      </TooltipProvider>,
    );
    expect(useVoicePilotStore.getState().bySessionId.s1?.speaker).toBe("failed");
    fireEvent.click(screen.getByRole("button", { name: "本次关闭声纹锁定" }));
    expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
      speaker: "off",
      resumeRequestSeq: 1,
    });
  });

  it("shows concrete error text instead of repeating the error chip", () => {
    useVoicePilotStore.getState().enable("s1");
    useVoicePilotStore.getState().setError("s1", "语音识别连接不可用");

    render(
      <TooltipProvider>
        <VoicePilotStatus sessionId="s1" />
      </TooltipProvider>,
    );

    expect(screen.getByText("异常")).not.toBeNull();
    expect(screen.getByText("语音识别连接不可用")).not.toBeNull();
    expect(screen.queryByText("需要处理")).toBeNull();
  });

  it("requires an explicit action to resume after background suspension", () => {
    useVoicePilotStore.getState().enable("s1");
    useVoicePilotStore.getState().setPhase("s1", "suspended");

    render(
      <TooltipProvider>
        <VoicePilotStatus sessionId="s1" />
      </TooltipProvider>,
    );

    expect(screen.queryByText("已暂停")).toBeNull();
    expect(screen.getByText("麦克风已关闭，点播放键继续")).toHaveClass("text-center", "text-base");
    expect(document.querySelector('[data-slot="voice-pilot-waveform"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(useVoicePilotStore.getState().bySessionId.s1?.resumeRequestSeq).toBe(1);
  });
});
