import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SendButton, StopButton } from "./send-button";

afterEach(() => {
  cleanup();
});

describe("SendButton", () => {
  it("disables stop after click and shows an indeterminate progress ring", () => {
    const onStop = vi.fn();
    const { rerender } = render(<StopButton isStopping={false} onStop={onStop} />);

    const button = screen.getByRole("button", { name: "停止响应" });
    fireEvent.click(button);

    expect(onStop).toHaveBeenCalledTimes(1);
    rerender(<StopButton isStopping onStop={onStop} />);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByTestId("stop-progress-ring")).not.toBeNull();
  });

  it("keeps one send action during work and queues through the same button", () => {
    const onQueue = vi.fn();
    render(<SendButton isWorking canSend={false} canQueue onSend={vi.fn()} onQueue={onQueue} />);

    const button = screen.getByRole("button", { name: "排队发送" });
    fireEvent.click(button);

    expect(onQueue).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("data-busy-queue")).toBe("true");
    expect(screen.queryByRole("button", { name: "停止响应" })).toBeNull();
  });

  it("replaces send with stop while working with an empty draft, and pairs both when queueing", () => {
    const onStop = vi.fn();
    const { rerender } = render(
      <SendButton
        isWorking
        showStop
        canSend={false}
        canQueue={false}
        onSend={vi.fn()}
        onStop={onStop}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "停止响应" }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "发送" })).toBeNull();

    rerender(
      <SendButton
        isWorking
        showStop
        canSend={false}
        canQueue
        onSend={vi.fn()}
        onQueue={vi.fn()}
        onStop={onStop}
      />,
    );
    expect(screen.getByRole("button", { name: "停止响应" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "排队发送" })).not.toBeNull();
  });

  it("does not disappear while work is active and the draft cannot queue", () => {
    render(
      <SendButton isWorking canSend={false} canQueue={false} onSend={vi.fn()} onQueue={vi.fn()} />,
    );

    const button = screen.getByRole("button", { name: "发送" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});
