import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { sendControl } = vi.hoisted(() => ({
  sendControl: vi.fn(),
}));

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    sendControl,
  },
}));

import { ToolApprovalCard } from "./tool-approval-card";
import type { ToolApprovalRequest } from "@/stores/chat-store";
import { useAppStore } from "@/stores/app-store";

afterEach(() => {
  cleanup();
  sendControl.mockReset();
  useAppStore.setState({ connected: false, proxyOnline: false });
});

function makeApproval(overrides: Partial<ToolApprovalRequest> = {}): ToolApprovalRequest {
  return {
    requestId: "tool-1",
    toolName: "Bash",
    input: {
      command:
        "ls -la /Users/catli/MyApps/CyberVita/11m /Users/catli/MyApps/CyberVita/11m/proxy /Users/catli/MyApps/CyberVita/11m/apps",
    },
    status: "pending",
    ...overrides,
  };
}

describe("ToolApprovalCard", () => {
  function markTransportReady() {
    useAppStore.setState({ connected: true, proxyOnline: true });
    sendControl.mockReturnValue(true);
  }

  it("sends a session whitelist approval when Always Allow is clicked", async () => {
    markTransportReady();

    render(<ToolApprovalCard approval={makeApproval()} sessionId="s1" container="inline" />);
    fireEvent.click(screen.getByRole("button", { name: /^始终允许$/ }));

    await waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith({
        type: "tool_approve",
        sessionId: "s1",
        payload: { toolId: "tool-1", whitelistTool: true },
      }),
    );
  });

  it("sends a one-shot approval when Allow is clicked", async () => {
    markTransportReady();

    render(<ToolApprovalCard approval={makeApproval()} sessionId="s1" container="inline" />);
    fireEvent.click(screen.getByRole("button", { name: /^允许$/ }));

    await waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith({
        type: "tool_approve",
        sessionId: "s1",
        payload: { toolId: "tool-1", whitelistTool: false },
      }),
    );
  });

  it("renders every provider-defined option instead of the legacy decision buttons", () => {
    markTransportReady();

    render(
      <ToolApprovalCard
        approval={makeApproval({
          options: [
            { optionId: "once", name: "Approve this command", kind: "allow_once" },
            { optionId: "always", name: "Approve for this session", kind: "allow_always" },
            { optionId: "skip", name: "Skip this command", kind: "reject_once" },
            { optionId: "block", name: "Block for this session", kind: "reject_always" },
          ],
        })}
        sessionId="s1"
        container="inline"
      />,
    );

    for (const name of [
      "Approve this command",
      "Approve for this session",
      "Skip this command",
      "Block for this session",
    ]) {
      expect(screen.getByRole("button", { name })).not.toBeNull();
    }
    expect(screen.queryByRole("button", { name: /^始终允许$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^允许$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^拒绝$/ })).toBeNull();
  });

  it.each([
    {
      kind: "allow_once" as const,
      optionId: "allow-once",
      name: "Approve once",
      type: "tool_approve" as const,
      whitelistTool: false,
    },
    {
      kind: "allow_always" as const,
      optionId: "allow-always",
      name: "Approve always",
      type: "tool_approve" as const,
      whitelistTool: true,
    },
    {
      kind: "reject_once" as const,
      optionId: "reject-once",
      name: "Reject once",
      type: "tool_deny" as const,
    },
    {
      kind: "reject_always" as const,
      optionId: "reject-always",
      name: "Reject always",
      type: "tool_deny" as const,
    },
  ])("routes $kind with its exact option id", async (decision) => {
    markTransportReady();

    render(
      <ToolApprovalCard
        approval={makeApproval({
          options: [
            {
              optionId: decision.optionId,
              name: decision.name,
              kind: decision.kind,
            },
          ],
        })}
        sessionId="s1"
        container="inline"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: decision.name }));

    await waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith(
        decision.type === "tool_approve"
          ? {
              type: "tool_approve",
              sessionId: "s1",
              payload: {
                toolId: "tool-1",
                optionId: decision.optionId,
                whitelistTool: decision.whitelistTool,
              },
            }
          : {
              type: "tool_deny",
              sessionId: "s1",
              payload: { toolId: "tool-1", optionId: decision.optionId },
            },
      ),
    );
  });

  it("shows approval queue position when multiple tool approvals are pending", () => {
    render(
      <ToolApprovalCard
        approval={makeApproval()}
        sessionId="s1"
        container="inline"
        queuePosition={2}
        queueSize={3}
      />,
    );

    expect(screen.getByText("2/3")).not.toBeNull();
    expect(screen.getByLabelText("第 2 个审批，共 3 个")).not.toBeNull();
  });

  it("renders Edit approval details as a diff preview instead of raw parameter JSON", () => {
    const { container } = render(
      <ToolApprovalCard
        approval={makeApproval({
          toolName: "Edit",
          input: {
            file_path: "/tmp/result.txt",
            old_string: "same\nold",
            new_string: "same\nnew",
          },
        })}
        sessionId="s1"
        container="inline"
      />,
    );

    fireEvent.click(container.querySelector("button[aria-expanded]")!);

    expect(container.querySelector('[data-slot="tool-approval-preview"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="tool-approval-json"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-slot="activity-diff-row"][data-kind="remove"]'),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('[data-slot="activity-diff-row"][data-kind="add"]'),
    ).toHaveLength(1);
  });

  it("re-enables a submitted card on a fresh pending snapshot and preserves the original option id", () => {
    markTransportReady();
    const approval = makeApproval({
      toolName: "custom-bin --help",
      input: { kind: "execute" },
      options: [{ kind: "reject_once", name: "No", optionId: "vendor:42" }],
    });
    const { rerender } = render(
      <ToolApprovalCard
        approval={approval}
        sessionId="s1"
        container="inline"
        queuePosition={1}
        queueSize={2}
      />,
    );
    expect(screen.getByText("运行命令")).toBeInTheDocument();
    expect(screen.getByText("custom-bin --help")).toBeInTheDocument();
    expect(screen.getByText("1/2")).toBeInTheDocument();
    const deny = screen.getByRole("button", { name: "No" });
    fireEvent.click(deny);
    expect(sendControl).toHaveBeenCalledWith({
      type: "tool_deny",
      sessionId: "s1",
      payload: { toolId: "tool-1", optionId: "vendor:42" },
    });
    expect(deny).toBeDisabled();
    rerender(<ToolApprovalCard approval={{ ...approval }} sessionId="s1" container="inline" />);
    expect(screen.getByRole("button", { name: "No" })).toBeEnabled();
  });

  it("truncates multiline ACP command titles inside the card and reveals the full command on expand", () => {
    const longCommand =
      'python3 -c \'assert 333 * 444 == 147852, "mismatch"; print("Verified: 333 * 444 = 147852")\' && dev-anywhere delegate reply --message-id="YMD80Y" --mode=directive <<\'RESULT\'\n333 * 444 = 147852\nRESULT';

    const { container, rerender } = render(
      <ToolApprovalCard
        approval={makeApproval({
          toolName: longCommand,
          input: {},
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        })}
        sessionId="s1"
        container="inline"
      />,
    );

    const card = container.querySelector('[data-slot="tool-approval-card"]');
    const nameEl = container.querySelector('[data-slot="tool-approval-name"]');
    expect(card?.className).toContain("overflow-hidden");
    expect(nameEl?.className).toContain("min-w-0");
    expect(nameEl?.className).toContain("truncate");
    expect(nameEl?.className).not.toContain("shrink-0");
    expect(nameEl?.textContent).not.toContain("\n");
    expect(nameEl?.textContent).toBe("运行命令");
    const summary = container.querySelector('[data-slot="tool-approval-summary"]');
    expect(summary?.textContent).toContain("python3 -c");
    expect(summary?.className).toContain("line-clamp-2");
    expect(summary?.textContent).not.toContain("\n");

    fireEvent.click(container.querySelector("button[aria-expanded]")!);

    const expandedPre = container.querySelector('[data-slot="tool-approval-json"]');
    expect(expandedPre?.textContent).toBe(longCommand);

    rerender(
      <ToolApprovalCard
        approval={makeApproval({
          toolName: longCommand,
          input: {},
          status: "approved",
        })}
        sessionId="s1"
        container="inline"
      />,
    );

    expect(container.querySelector('[data-slot="tool-approval-card"]')).toBeNull();
  });

  it("renders a non-interactive exiting card when exiting is true", () => {
    const { container } = render(
      <ToolApprovalCard
        approval={makeApproval({ status: "approved" })}
        sessionId="s1"
        container="inline"
        exiting
      />,
    );

    const card = container.querySelector('[data-slot="tool-approval-card"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute("data-status")).toBe("exiting");
    expect(card?.getAttribute("data-exiting")).toBe("true");
    expect(card?.getAttribute("aria-hidden")).toBe("true");
    expect(card).toHaveAttribute("inert");

    const allow = container.querySelector<HTMLButtonElement>('[data-action="allow"]')!;
    expect(allow.disabled).toBe(true);
    fireEvent.click(allow);
    expect(sendControl).not.toHaveBeenCalled();
  });
});
