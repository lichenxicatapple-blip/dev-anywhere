import { useState } from "react";
import type { CursorAnswer } from "@dev-anywhere/shared";
import { toast } from "@/components/toast";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { useAppStore } from "@/stores/app-store";
import { useChatStore, type ToolApprovalRequest } from "@/stores/chat-store";

export function usePromptAnswer(approval: ToolApprovalRequest, sessionId: string) {
  // A fresh pending snapshot after reconnect allows retrying an unacknowledged answer.
  const [submitted, setSubmitted] = useState<ToolApprovalRequest>();
  const online = useAppStore((state) => state.connected && state.proxyOnline);
  const resolved = approval.status !== "pending";
  const disabled = !online || resolved || approval.submitted || submitted === approval;

  function send(answer: CursorAnswer): void {
    if (disabled) return;
    const payload = { toolId: approval.requestId, cursorAnswer: answer };
    const sent =
      answer.outcome === "answered" || answer.outcome === "accepted"
        ? relayClientRef?.sendControl({ type: "tool_approve", sessionId, payload })
        : relayClientRef?.sendControl({ type: "tool_deny", sessionId, payload });
    if (sent) {
      setSubmitted(approval);
      useChatStore.getState().markApprovalSubmitted(sessionId, approval.requestId);
    } else toast.warning(answer.type === "ask_question" ? "连接恢复后再回答" : "连接恢复后再审批");
  }

  return { disabled, resolved, send };
}
