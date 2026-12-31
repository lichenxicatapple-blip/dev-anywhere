import type { Socket } from "node:net";
import {
  buildMessage,
  MessageEnvelopeSchema,
  type ControlMessage,
  type Envelope,
  type DelegationResult,
} from "@dev-anywhere/shared";
import { getSeqCounterFor } from "../common/seq-counter.js";
import { serviceLogger } from "../common/logger.js";
import { isPtyInterruptInput } from "../common/pty-semantic-machine.js";
import type { HookEventRouter } from "./hook-event-router.js";
import { serializeRawPtyInput } from "./pty-input.js";
import { PtyDelegationQueue, type PtyDelegationSubmission } from "./pty-delegation-queue.js";
import type { PermissionBroker } from "./permission-broker.js";
import type { JsonObserver } from "./json-observer.js";
import type { RelayConnection } from "./relay-connection.js";
import type { SessionManager } from "./session-manager.js";
import type { WorkerRegistry } from "./worker-registry.js";

interface RelayInputHandlersDeps {
  platform?: NodeJS.Platform;
  sessionManager: SessionManager;
  workerRegistry: WorkerRegistry;
  relayConnection: RelayConnection;
  terminalSockets: Map<string, Socket>;
  hookEventRouter?: Pick<HookEventRouter, "clearSession">;
  ptyDelegations?: PtyDelegationQueue;
  permissionBroker?: PermissionBroker;
  jsonObserver: JsonObserver;
}

export class RelayInputHandlers {
  readonly ptyDelegations: PtyDelegationQueue;

  constructor(private readonly deps: RelayInputHandlersDeps) {
    this.ptyDelegations = deps.ptyDelegations ?? new PtyDelegationQueue(deps);
  }

  onUserInput(
    msg: Envelope<"user_input">,
    displayText = msg.payload.text,
    reference?: string,
  ): boolean {
    const { sessionId } = msg;
    if (!sessionId) return false;

    const session = this.deps.sessionManager.getSession(sessionId);
    if (!session) {
      serviceLogger.warn({ sessionId }, "Remote input dropped: session not found");
      return false;
    }

    const text = msg.payload.text;

    if (session.mode === "json") {
      const replies = session.parentSessionId
        ? this.deps.workerRegistry.subagentReplies
        : undefined;
      if (reference && replies && !replies.hasRoom(session)) return false;
      // 必须先 send 成功再 onTurnStart：onTurnStart 把 session 推到 WORKING，但 send 失败时
      // 没有 onTurnResult / onChannelBroken 回到 IDLE，session 会卡 WORKING 直到 60s reaper。
      const sent = this.deps.workerRegistry.send(sessionId, {
        type: "worker_input",
        content: text,
      });
      if (!sent) {
        serviceLogger.warn({ sessionId }, "Remote input dropped: JSON worker socket not available");
        return false;
      }
      const messageId =
        msg.payload.messageId && msg.payload.messageId.length > 0
          ? msg.payload.messageId
          : `${sessionId}-user-${msg.timestamp}`;
      replies?.submitted(session, reference ? { messageId, reference } : undefined);
      this.deps.jsonObserver.onTurnStart(sessionId);
      this.deps.relayConnection.sendEnvelope(
        MessageEnvelopeSchema.parse({
          type: "user_input",
          sessionId,
          seq: msg.seq,
          timestamp: msg.timestamp,
          source: "proxy",
          version: msg.version,
          payload: { text: displayText, messageId },
        }),
      );
      serviceLogger.info({ sessionId }, "Remote input forwarded to JSON worker");
      return true;
    }

    serviceLogger.warn(
      { sessionId, mode: session.mode },
      "Remote batch input dropped: PTY sessions require remote_input_raw",
    );
    return false;
  }

  queuedDeliveryId(messageId: string) {
    return this.ptyDelegations.queuedDeliveryId(messageId);
  }

  checkDelegation(
    sessionId: string,
    submission?: PtyDelegationSubmission,
  ): "session_missing" | "target_unavailable" | undefined {
    const session = this.deps.sessionManager.getSession(sessionId);
    if (!session) return "session_missing";
    if (session.kind !== "agent" || session.state === "terminated") return "target_unavailable";
    const writable =
      session.mode === "json"
        ? this.deps.workerRegistry.canSend(sessionId)
        : this.ptyDelegations.canAccept(session, submission);
    return writable ? undefined : "target_unavailable";
  }

  onDelegation(
    sessionId: string,
    text: string,
    displayText: string,
    messageId: string,
    deliveryId = messageId,
    reference?: string,
  ): DelegationResult["status"] {
    const session = this.deps.sessionManager.getSession(sessionId);
    if (!session) return "session_missing";
    if (session.kind !== "agent" || session.state === "terminated") return "target_unavailable";
    if (session.mode === "json") {
      const envelope = buildMessage(
        "user_input",
        sessionId,
        getSeqCounterFor(sessionId).next(),
        { text, messageId },
        "proxy",
      );
      return this.onUserInput(envelope, displayText, reference)
        ? "delivered"
        : "target_unavailable";
    }
    return this.ptyDelegations.deliver(session, { messageId, deliveryId, prompt: text });
  }

  sendPtyInput(sessionId: string, data: string, traceId?: string): boolean {
    const socket = this.deps.terminalSockets.get(sessionId);
    if (!socket?.writable || socket.destroyed || socket.writableEnded) return false;
    socket.write(serializeRawPtyInput(sessionId, data, traceId));
    // An interrupted Claude turn can end without Stop. Allow the next quiet period
    // to finish it unless a later hook confirms that work continued.
    if (isPtyInterruptInput(data)) this.deps.hookEventRouter?.clearSession(sessionId);
    this.ptyDelegations.recordInput(sessionId, data);
    return true;
  }

  onRemoteInputRaw(msg: ControlMessage<"remote_input_raw">): void {
    const { sessionId, data, traceId } = msg;
    if (!sessionId || data === undefined) return;

    if (!this.sendPtyInput(sessionId, data, traceId)) {
      serviceLogger.warn(
        { sessionId, traceId },
        "Raw PTY input dropped: terminal socket unavailable",
      );
      return;
    }
    serviceLogger.info({ sessionId, traceId, bytes: data.length }, "Raw PTY input forwarded");
  }
}
