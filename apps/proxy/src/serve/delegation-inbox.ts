import {
  DELEGATION_IDLE_MS,
  serializeControl,
  type ControlMessage,
  type DelegationResult,
} from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import { DelegationFileReceiver } from "./delegation-file-receiver.js";
import type { DelegationReplies } from "./delegation-replies.js";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import type { RelayConnection } from "./relay-connection.js";
import type { RelayInputHandlers } from "./relay-input-handlers.js";

type Prepare = ControlMessage<"agent_delegate_prepare">;
type Status = DelegationResult["status"];
export type DelegationHandlers = Pick<
  RelayInputHandlers,
  "checkDelegation" | "onDelegation" | "queuedDeliveryId"
>;

function format(message: Prepare, paths: string[]) {
  const { sourceSessionId, replyTo, mode, text } = message;
  const original = replyTo ? ` · 原消息 ${replyTo.slice(0, 8)}` : "";
  const header = `来自会话 ${sourceSessionId}${original} · ${mode === "directive" ? "命令模式" : "协作模式"}`;
  const body = paths.map((path) => `\n- ${path}`).join("") + (text ? `\n\n${text}` : "");
  return {
    prompt: (reference: string) => `${header} · da-delegate 回复编号 ${reference}${body}`,
    display: header + body,
  };
}

/** Preparation has no session side effects. Only a commit for a still
 * writable target may allocate a reply code and submit a single prompt. */
export class DelegationInbox {
  readonly receiver: DelegationFileReceiver;
  private readonly pending = new Map<string, { message: Prepare; timer: NodeJS.Timeout }>();
  private readonly completed = new Map<string, { deliveryId: string; status: Status }>();

  constructor(
    private readonly relay: Pick<RelayConnection, "sendRawNow" | "getProxyId">,
    private readonly replies: DelegationReplies,
    uploads: FileUploadReceiver,
    private readonly localPaths: (message: Prepare) => string[],
  ) {
    this.receiver = new DelegationFileReceiver(uploads);
  }

  private acknowledge(deliveryId: string, status: Status) {
    this.relay.sendRawNow(serializeControl({ type: "agent_delegate_ack", deliveryId, status }));
  }

  prepare(message: Prepare, handlers: DelegationHandlers): void {
    const { deliveryId, targetProxyId, sourceProxyId, targetSessionId, messageId, files } = message;
    if (this.pending.has(deliveryId)) return;
    if (
      targetProxyId !== this.relay.getProxyId() ||
      this.completed.has(messageId) ||
      handlers.queuedDeliveryId(messageId) !== undefined ||
      (!message.text && !files.length)
    )
      return this.acknowledge(deliveryId, "target_unavailable");
    const unavailable = handlers.checkDelegation(targetSessionId);
    if (unavailable) return this.acknowledge(deliveryId, unavailable);
    const timer = setTimeout(() => {
      this.abort(deliveryId);
      this.acknowledge(deliveryId, "transfer_failed");
    }, DELEGATION_IDLE_MS + 1_000).unref();
    this.pending.set(deliveryId, { message, timer });
    if (sourceProxyId !== targetProxyId && files.length) {
      this.receiver.prepare(message, () => this.pending.get(deliveryId)?.timer.refresh());
    }
    if (!this.relay.sendRawNow(serializeControl({ type: "agent_delegate_prepared", deliveryId })))
      this.abort(deliveryId);
  }

  commit(
    { deliveryId, requestId }: ControlMessage<"agent_delegate_commit">,
    handlers: DelegationHandlers,
  ): void {
    const entry = this.pending.get(deliveryId);
    if (entry && entry.message.messageId !== requestId) return;
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(deliveryId);
    }
    // The in-memory commit cache may have been lost across daemon handover.
    // A queued prompt already owns its reply code and any published files.
    const queued = handlers.queuedDeliveryId(requestId);
    const previous =
      this.completed.get(requestId) ??
      (queued === undefined ? undefined : { deliveryId: queued, status: "delivered" as const });
    if (previous) {
      const same = previous.deliveryId === deliveryId;
      if (entry) void this.receiver.release(deliveryId, !same);
      return this.acknowledge(deliveryId, same ? previous.status : "target_unavailable");
    }
    if (!entry) return;
    const status = this.submit(entry.message, handlers);
    const keep = status === "delivered" || status === "delivery_unknown";
    if (keep) {
      this.completed.set(requestId, { deliveryId, status });
      if (this.completed.size > 4096) this.completed.delete(this.completed.keys().next().value!);
    }
    void this.receiver.release(deliveryId, !keep);
    this.acknowledge(deliveryId, status);
  }

  private submit(message: Prepare, handlers: DelegationHandlers): Status {
    const {
      deliveryId,
      messageId,
      sourceSessionId,
      targetSessionId,
      replyProof,
      sourceProxyId,
      targetProxyId,
      files,
    } = message;
    const unavailable = handlers.checkDelegation(targetSessionId);
    if (unavailable) return unavailable;
    if (targetProxyId !== this.relay.getProxyId()) return "target_unavailable";
    let status: Status = "transfer_failed";
    try {
      const paths =
        sourceProxyId === targetProxyId
          ? this.localPaths(message)
          : files.length
            ? this.receiver.paths(deliveryId)
            : [];
      if (paths.some((path) => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(path)))
        throw new Error("委派附件路径无效");
      status = "target_unavailable";
      const { prompt, display } = format(message, paths);
      // Check the complete prompt including local paths with a placeholder
      // occupying exactly the six ASCII bytes of the real reply code.
      const rejected = handlers.checkDelegation(targetSessionId, {
        messageId,
        deliveryId,
        prompt: prompt("000000"),
      });
      if (rejected) return rejected;
      const reference = this.replies.store({
        messageId,
        sourceSessionId,
        targetSessionId,
        replyProof,
      });
      // From the first possible socket write onwards, an exception does
      // not prove non-delivery. Never delete files the agent may be using.
      status = "delivery_unknown";
      status = handlers.onDelegation(
        targetSessionId,
        prompt(reference),
        display,
        messageId,
        deliveryId,
      );
      if (status === "target_unavailable") this.replies.discardUnused(reference);
    } catch {
      serviceLogger.warn({ targetSessionId, status }, "Agent delegation delivery failed");
    }
    return status;
  }

  abort(deliveryId: string) {
    const entry = this.pending.get(deliveryId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(deliveryId);
    void this.receiver.release(deliveryId, true);
  }

  disconnect() {
    for (const id of this.pending.keys()) this.abort(id);
  }
}
