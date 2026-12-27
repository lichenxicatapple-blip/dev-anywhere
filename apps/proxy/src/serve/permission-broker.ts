import { serviceLogger } from "../common/logger.js";
import {
  validToolCallId,
  type ApprovalOption,
  type CursorAnswer,
  type CursorPrompt,
  type ProviderId,
  type RecentDecision,
} from "@dev-anywhere/shared";

interface PermissionRequest {
  requestId: string;
  toolCallId?: string;
  sessionId: string;
  provider: ProviderId;
  toolName: string;
  input: Record<string, unknown>;
  options?: ApprovalOption[];
  cursorPrompt?: CursorPrompt;
}

export interface PermissionDecision {
  behavior: "allow" | "deny";
  message?: string;
  remember?: boolean;
  optionId?: string;
  cursorAnswer?: CursorAnswer;
}

interface PendingPermission extends PermissionRequest {
  source: "hook" | "worker";
  // Only an explicit false means the worker could not accept the response.
  resolve: (decision: PermissionDecision) => unknown;
  createdAt: number;
  deliveredAt?: number;
}

type PendingPermissionView = Omit<PendingPermission, "resolve">;

const DUPLICATE_DECISION: PermissionDecision = {
  behavior: "deny",
  message: "Duplicate permission request id.",
};

function snapshot(pending: PendingPermission): PendingPermissionView {
  return {
    requestId: pending.requestId,
    ...(pending.toolCallId ? { toolCallId: pending.toolCallId } : {}),
    sessionId: pending.sessionId,
    provider: pending.provider,
    source: pending.source,
    toolName: pending.toolName,
    input: pending.input,
    ...(pending.options ? { options: pending.options } : {}),
    ...(pending.cursorPrompt ? { cursorPrompt: pending.cursorPrompt } : {}),
    createdAt: pending.createdAt,
    ...(pending.deliveredAt !== undefined ? { deliveredAt: pending.deliveredAt } : {}),
  };
}

export class PermissionBroker {
  private readonly pending = new Map<string, PendingPermission>();

  constructor(private readonly onChange?: (sessionId: string) => void) {}

  // Keep receipts across turn cleanup and worker socket replacement, never beyond
  // the lifetime of this serve session. The array only contains public fields.
  private readonly receipts = new Map<string, RecentDecision[]>();

  recordDecision(sessionId: string, decision: RecentDecision): void {
    const recent = this.recentDecisions(sessionId);
    if (recent.some((item) => item.requestId === decision.requestId)) return;
    this.receipts.set(sessionId, [...recent.slice(-31), decision]);
  }

  recentDecisions(sessionId: string): readonly RecentDecision[] {
    return this.receipts.get(sessionId) ?? [];
  }

  forgetDecisions(sessionId: string): void {
    this.receipts.delete(sessionId);
  }

  request(request: PermissionRequest, onRegistered?: () => void): Promise<PermissionDecision> {
    if (this.pending.has(request.requestId)) {
      return Promise.resolve(DUPLICATE_DECISION);
    }
    return new Promise((resolve) => {
      this.pending.set(request.requestId, {
        ...request,
        toolCallId: validToolCallId(request.toolCallId ?? request.cursorPrompt?.toolCallId),
        source: "hook",
        resolve,
        createdAt: Date.now(),
      });
      this.onChange?.(request.sessionId);
      onRegistered?.();
    });
  }

  registerWorkerRequest(
    request: PermissionRequest,
    onDecision: (decision: PermissionDecision) => unknown,
  ): boolean {
    if (this.pending.has(request.requestId)) {
      onDecision(DUPLICATE_DECISION);
      return false;
    }
    this.pending.set(request.requestId, {
      ...request,
      toolCallId: validToolCallId(request.toolCallId ?? request.cursorPrompt?.toolCallId),
      source: "worker",
      resolve: onDecision,
      createdAt: Date.now(),
    });
    this.onChange?.(request.sessionId);
    return true;
  }

  // The provider already closed this request. Never send a second decision to the worker.
  cancelWorkerRequest(sessionId: string, requestId: string): PendingPermissionView | null {
    const pending = this.pending.get(requestId);
    if (pending?.source !== "worker" || pending.sessionId !== sessionId) return null;
    this.pending.delete(requestId);
    this.onChange?.(sessionId);
    return snapshot(pending);
  }

  resolve(requestId: string, decision: PermissionDecision): boolean {
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    this.pending.delete(requestId);
    try {
      return pending.resolve(decision) !== false;
    } catch {
      serviceLogger.warn(
        { sessionId: pending.sessionId, requestId },
        "Approval response could not be delivered",
      );
      return false;
    } finally {
      this.onChange?.(pending.sessionId);
    }
  }

  markDelivered(requestId: string): boolean {
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    pending.deliveredAt = Date.now();
    return true;
  }

  get(requestId: string): PendingPermissionView | null {
    const pending = this.pending.get(requestId);
    return pending ? snapshot(pending) : null;
  }

  cleanupSession(sessionId: string, reason: string): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.sessionId !== sessionId) continue;
      this.pending.delete(requestId);
      pending.resolve({ behavior: "deny", message: reason });
      serviceLogger.info({ sessionId, requestId, reason }, "Pending hook permission dropped");
    }
    this.onChange?.(sessionId);
  }

  cancelHookRequests(reason: string): void {
    for (const pending of [...this.pending.values()]) {
      if (pending.source === "hook") {
        this.resolve(pending.requestId, { behavior: "deny", message: reason });
      }
    }
  }

  listSession(sessionId: string): PendingPermissionView[] {
    const out: PendingPermissionView[] = [];
    for (const pending of this.pending.values()) {
      if (pending.sessionId !== sessionId) continue;
      out.push(snapshot(pending));
    }
    return out;
  }
}
