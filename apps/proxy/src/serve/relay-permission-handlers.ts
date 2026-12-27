import {
  serializeControl,
  describeToolActivity,
  type RecentDecision,
  type ApprovalOption,
  type ControlMessage,
  type CursorAnswer,
  type CursorPrompt,
} from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import type { HookEventRouter } from "./hook-event-router.js";
import type { PermissionBroker } from "./permission-broker.js";
import type { RelaySend } from "./relay-router-types.js";
import type { WorkerRegistry } from "./worker-registry.js";

interface RelayPermissionHandlersDeps {
  relaySend: RelaySend;
  permissionBroker: PermissionBroker;
  hookEventRouter: HookEventRouter;
  workerRegistry: WorkerRegistry;
}

// Only the provider receives the original decision. Build the client copy
// from known question IDs so neither secrets nor unrecognized fields leak.
function publicQuestionAnswer(
  prompt: CursorPrompt | undefined,
  answer: CursorAnswer | undefined,
): CursorAnswer | undefined {
  if (prompt?.type !== "ask_question" || answer?.type !== "ask_question") return;
  const { type, outcome, answers } = answer;
  if (outcome !== "answered" || !answers) return { type, outcome };
  return {
    type,
    outcome,
    answers: prompt.questions.flatMap((question) => {
      const entry = answers.find((item) => item.questionId === question.id);
      if (!entry) return [];
      const { questionId, selectedOptionIds, freeText } = entry;
      if (question.secret) {
        return [
          {
            questionId,
            selectedOptionIds: [],
            ...(freeText || selectedOptionIds.length ? { freeText: "••••••" } : {}),
          },
        ];
      }
      return [
        {
          questionId,
          selectedOptionIds: selectedOptionIds.filter((id) =>
            question.options.some((o) => o.id === id),
          ),
          ...(freeText !== undefined ? { freeText } : {}),
        },
      ];
    }),
  };
}

type Pending = NonNullable<ReturnType<PermissionBroker["get"]>>;

function matchesPrompt(
  prompt: CursorPrompt | undefined,
  answer: CursorAnswer | undefined,
  allowed: boolean,
) {
  if (!answer) return true; // Voice Pilot may submit a bare allow/deny.
  if (prompt?.type !== answer.type) return false;
  return answer.type === "create_plan"
    ? answer.outcome === (allowed ? "accepted" : "rejected")
    : answer.outcome === (allowed ? "answered" : "skipped");
}

function publicDecision(pending: Pending, allowed: boolean): RecentDecision | undefined {
  const plan = pending.cursorPrompt?.type === "create_plan";
  if (!plan && (allowed || pending.cursorPrompt)) return;

  // Reconnect snapshots outlive the interactive prompt. Keep just the action,
  // never shell arguments, user text, plan body, or the denial reason.
  const action = describeToolActivity(pending.toolName, pending.input);
  const file =
    (action.kind === "read" || action.kind === "edit") && action.target
      ? action.target.split(/[\\/]/u).at(-1)
      : undefined;
  return {
    requestId: pending.requestId,
    ...(pending.toolCallId ? { toolCallId: pending.toolCallId } : {}),
    decisionKind: plan ? (allowed ? "plan_accepted" : "plan_rejected") : "tool_denied",
    summary: plan ? "执行计划" : file ? `${action.verb}：${file}`.slice(0, 512) : action.verb,
    decidedAt: Date.now(),
  };
}

function validateDecisionOption(
  options: ApprovalOption[] | undefined,
  optionId: string | undefined,
  behavior: "allow" | "deny",
): string | null {
  if (!options?.length) {
    return optionId ? "The selected permission option is not available." : null;
  }
  if (!optionId) return "A permission option must be selected.";
  const option = options.find((candidate) => candidate.optionId === optionId);
  if (!option) return "The selected permission option is no longer available.";
  const expectedPrefix = behavior === "allow" ? "allow_" : "reject_";
  if (!option.kind.startsWith(expectedPrefix)) {
    return `The selected permission option cannot ${behavior} this request.`;
  }
  return null;
}

export class RelayPermissionHandlers {
  constructor(private readonly deps: RelayPermissionHandlersDeps) {}

  onToolApprove(msg: ControlMessage<"tool_approve">): void {
    this.decide(msg);
  }

  onToolDeny(msg: ControlMessage<"tool_deny">): void {
    this.decide(msg);
  }

  private decide(msg: ControlMessage<"tool_approve"> | ControlMessage<"tool_deny">): void {
    const { sessionId, payload } = msg;
    if (!sessionId || !payload?.toolId) return;
    const { toolId: requestId, optionId, cursorAnswer } = payload;
    const allowed = msg.type === "tool_approve";
    const outcome = allowed ? "allow" : "deny";
    const broker = this.deps.permissionBroker;
    const pending = broker.get(requestId);
    if (!pending || pending.sessionId !== sessionId) {
      this.pushPermissionDecisionResult(
        sessionId,
        requestId,
        outcome,
        false,
        "Permission request is no longer pending.",
      );
      return;
    }

    const prompt = pending.cursorPrompt;
    if (!matchesPrompt(prompt, cursorAnswer, allowed)) {
      this.pushPermissionDecisionResult(
        sessionId,
        requestId,
        outcome,
        false,
        "Invalid prompt answer.",
      );
      return;
    }
    const optionError = prompt ? null : validateDecisionOption(pending.options, optionId, outcome);
    if (optionError) {
      this.resolveInvalidOption(pending, requestId, optionError);
      return;
    }

    const remember =
      allowed &&
      !prompt &&
      msg.payload.whitelistTool &&
      (!optionId ||
        pending.options?.some(
          (option) => option.optionId === optionId && option.kind === "allow_always",
        ));
    const planAnswer: CursorAnswer | undefined =
      prompt?.type === "create_plan"
        ? { type: "create_plan", outcome: allowed ? "accepted" : "rejected" }
        : undefined;
    const answer = cursorAnswer ?? planAnswer;
    const delivered = broker.resolve(requestId, {
      behavior: outcome,
      ...(!allowed ? { message: msg.payload.reason ?? "Denied by remote user" } : {}),
      ...(remember ? { remember: true } : {}),
      ...(optionId ? { optionId } : {}),
      ...(answer ? { cursorAnswer: answer } : {}),
    });
    if (!delivered) {
      this.pushPermissionDecisionResult(
        sessionId,
        requestId,
        outcome,
        false,
        "Permission response could not be delivered.",
      );
      return;
    }
    const receipt = publicDecision(pending, allowed);
    if (receipt) broker.recordDecision(sessionId, receipt);
    this.deps.hookEventRouter.onPermissionResolved(
      sessionId,
      pending.provider,
      requestId,
      outcome,
      {
        toolName: pending.toolName,
        toolInput: pending.input,
        ...(prompt && pending.provider !== "claude" ? { continuesPrompt: true } : {}),
        ...(this.hasPendingApprovals(sessionId) ? { hasPendingApprovals: true } : {}),
      },
    );
    if (pending.source === "worker" && remember && pending.toolName) {
      this.deps.workerRegistry.send(sessionId, {
        type: "worker_whitelist_add",
        toolName: pending.toolName,
      });
    }
    const publicAnswer =
      planAnswer ??
      (prompt?.type === "ask_question" && !allowed
        ? ({ type: "ask_question", outcome: "skipped" } as const)
        : publicQuestionAnswer(prompt, cursorAnswer));
    this.pushPermissionDecisionResult(
      sessionId,
      requestId,
      outcome,
      true,
      undefined,
      publicAnswer,
      receipt,
      pending.toolCallId,
    );
    serviceLogger.info({ sessionId, requestId, outcome }, "Tool approval delivered via relay");
  }

  onPermissionRequestDelivered(msg: ControlMessage<"permission_request_delivered">): void {
    const { sessionId, requestId } = msg;
    const broker = this.deps.permissionBroker;
    if (!sessionId || !requestId || broker.get(requestId)?.sessionId !== sessionId) return;
    broker.markDelivered(requestId);
  }

  private resolveInvalidOption(pending: Pending, requestId: string, message: string): void {
    const resolved = this.deps.permissionBroker.resolve(requestId, {
      behavior: "deny",
      message,
    });
    if (!resolved) {
      this.pushPermissionDecisionResult(
        pending.sessionId,
        requestId,
        "deny",
        false,
        "Permission request is no longer pending.",
      );
      return;
    }
    this.deps.hookEventRouter.onPermissionResolved(
      pending.sessionId,
      pending.provider,
      requestId,
      "deny",
      {
        toolName: pending.toolName,
        toolInput: pending.input,
        ...(pending.cursorPrompt && pending.provider !== "claude" ? { continuesPrompt: true } : {}),
        ...(this.hasPendingApprovals(pending.sessionId) ? { hasPendingApprovals: true } : {}),
      },
    );
    this.pushPermissionDecisionResult(pending.sessionId, requestId, "deny", true, message);
    serviceLogger.warn(
      { sessionId: pending.sessionId, requestId, provider: pending.provider, message },
      "Invalid permission option failed closed",
    );
  }

  private hasPendingApprovals(sessionId: string): boolean {
    return this.deps.permissionBroker.listSession(sessionId).length > 0;
  }

  private pushPermissionDecisionResult(
    sessionId: string,
    requestId: string,
    outcome: "allow" | "deny",
    delivered: boolean,
    message?: string,
    cursorAnswer?: CursorAnswer,
    receipt?: RecentDecision,
    toolCallId?: string,
  ): void {
    this.deps.relaySend(
      serializeControl({
        type: "permission_decision_result",
        sessionId,
        requestId,
        outcome,
        delivered,
        ...(toolCallId ? { toolCallId } : {}),
        ...receipt,
        ...(message ? { message } : {}),
        ...(cursorAnswer ? { cursorAnswer } : {}),
      }),
    );
  }
}
