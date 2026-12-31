import {
  buildMessage,
  serializeControl,
  SessionState,
  type AgentStatusPayload,
  type ProviderId,
} from "@dev-anywhere/shared";
import { createScopedApprovalRequestIdFactory } from "../common/approval-request-id.js";
import { getSeqCounterFor } from "../common/seq-counter.js";
import { serviceLogger } from "../common/logger.js";
import type { RelayConnection } from "./relay-connection.js";
import { toolInputFromPayload, toolNameFromPayload } from "./hook-payload-helpers.js";
import type { AuthenticatedHookEvent } from "./hook-server.js";
import type { AgentStatusRegistry } from "./agent-status-registry.js";

type AgentStatusEvent = Omit<AuthenticatedHookEvent, "provider"> & { provider: ProviderId };

interface HookEventRouterDeps {
  relayConnection: RelayConnection;
  agentStatusRegistry: AgentStatusRegistry;
  changeSessionState: (sessionId: string, next: SessionState) => boolean;
  getSessionMode?: (sessionId: string) => "json" | "pty" | undefined;
  hasPendingApprovals?: (sessionId: string) => boolean;
  updateSessionCwd?: (sessionId: string, cwd: string) => boolean;
  nextSeq?: (sessionId: string) => number;
}

export class HookEventRouter {
  private readonly activeHookTurns = new Set<string>();
  private readonly nextFallbackRequestId = createScopedApprovalRequestIdFactory();

  constructor(private readonly deps: HookEventRouterDeps) {}

  isHookTurnActive(sessionId: string): boolean {
    return this.activeHookTurns.has(sessionId);
  }

  clearSession(sessionId: string): void {
    this.activeHookTurns.delete(sessionId);
  }

  private forwardTurnStatus(
    event: AuthenticatedHookEvent,
    phase: "idle" | "thinking" | "tool_use" | "outputting",
  ): void {
    const { sessionId } = event;
    const active = phase !== "idle";
    if (active) {
      this.activeHookTurns.add(sessionId);
      // Concurrent tools confirm a live turn, but a pending permission still owns the UI.
      if (this.deps.hasPendingApprovals?.(sessionId)) return;
    } else {
      this.clearSession(sessionId);
    }
    this.deps.changeSessionState(sessionId, active ? SessionState.WORKING : SessionState.IDLE);
    if (this.deps.getSessionMode?.(sessionId) === "pty") {
      this.deps.relayConnection.sendRaw(
        serializeControl({
          type: "pty_state",
          sessionId,
          payload: { state: active ? "working" : "turn_complete", seq: this.nextSeq(sessionId) },
        }),
      );
    }
    this.forwardAgentStatus(
      event,
      phase,
      phase === "tool_use"
        ? {
            toolName: toolNameFromPayload(event.payload),
            toolInput: toolInputFromPayload(event.payload),
          }
        : undefined,
    );
  }

  handle(event: AuthenticatedHookEvent): void {
    switch (event.event) {
      case "CwdChanged":
        if (event.provider === "claude" && typeof event.payload.new_cwd === "string") {
          this.deps.updateSessionCwd?.(event.sessionId, event.payload.new_cwd);
        }
        break;
      case "SessionStart":
      case "Stop":
        this.forwardTurnStatus(event, "idle");
        break;
      case "UserPromptSubmit":
        this.forwardTurnStatus(event, "thinking");
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        this.forwardTurnStatus(event, "outputting");
        break;
      case "PermissionRequest":
        this.forwardPermissionRequest(event);
        break;
      case "PreToolUse":
        this.forwardTurnStatus(event, "tool_use");
        break;
      default:
        serviceLogger.debug(
          { sessionId: event.sessionId, provider: event.provider, event: event.event },
          "Unknown provider hook event ignored",
        );
        break;
    }
  }

  onPermissionResolved(
    sessionId: string,
    provider: ProviderId,
    requestId: string,
    outcome: "allow" | "deny",
    context?: {
      toolName?: string;
      toolInput?: Record<string, unknown>;
      hasPendingApprovals?: boolean;
      continuesPrompt?: boolean;
    },
  ): void {
    // Skipping an interactive question can continue the same prompt until the real turn result.
    const waitsForApproval = context?.hasPendingApprovals === true;
    const continuesPrompt =
      outcome === "allow" || provider === "kimi" || context?.continuesPrompt === true;
    this.deps.changeSessionState(
      sessionId,
      waitsForApproval
        ? SessionState.WAITING_APPROVAL
        : continuesPrompt
          ? SessionState.WORKING
          : SessionState.IDLE,
    );
    this.forwardAgentStatus(
      {
        sessionId,
        provider,
        event: "PermissionResolved",
        requestId,
        payload: {},
      },
      waitsForApproval
        ? "waiting_permission"
        : outcome === "allow"
          ? "tool_use"
          : continuesPrompt
            ? "thinking"
            : "idle",
      {
        toolName: context?.toolName,
        toolInput: context?.toolInput,
        permissionResolution: { requestId, outcome },
      },
    );
    serviceLogger.info({ sessionId, requestId, outcome }, "Hook permission resolved");
  }

  private forwardPermissionRequest(event: AuthenticatedHookEvent): void {
    const requestId = event.requestId ?? this.nextFallbackRequestId(event.sessionId);
    const toolName = toolNameFromPayload(event.payload);
    const input = toolInputFromPayload(event.payload);

    this.deps.changeSessionState(event.sessionId, SessionState.WAITING_APPROVAL);
    this.forwardAgentStatus(event, "waiting_permission", {
      toolName,
      toolInput: input,
      permissionRequest: {
        requestId,
        toolName,
        input,
      },
    });

    const seq = this.deps.nextSeq?.(event.sessionId) ?? getSeqCounterFor(event.sessionId).next();
    const envelope = buildMessage(
      "tool_use_request",
      event.sessionId,
      seq,
      {
        toolName,
        toolId: requestId,
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        parameters: input,
        ...(event.cursorPrompt ? { cursorPrompt: event.cursorPrompt } : {}),
      },
      "proxy",
    );
    this.deps.relayConnection.sendEnvelope(envelope);
  }

  private forwardAgentStatus(
    event: AgentStatusEvent,
    phase: AgentStatusPayload["phase"],
    extra?: Partial<AgentStatusPayload>,
  ): void {
    const payload: AgentStatusPayload = {
      provider: event.provider,
      phase,
      seq: this.nextSeq(event.sessionId),
      updatedAt: Date.now(),
      ...extra,
    };
    this.deps.agentStatusRegistry.set(event.sessionId, payload);
    this.deps.relayConnection.sendRaw(
      serializeControl({
        type: "agent_status",
        sessionId: event.sessionId,
        payload,
      }),
    );
  }

  private nextSeq(sessionId: string): number {
    return this.deps.nextSeq?.(sessionId) ?? getSeqCounterFor(sessionId).next();
  }
}
