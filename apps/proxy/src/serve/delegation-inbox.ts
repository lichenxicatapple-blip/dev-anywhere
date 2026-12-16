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
type Handlers = Pick<RelayInputHandlers, "checkDelegation" | "onDelegation">;

function format(message: Prepare, paths: string[], reference: string) {
  const { sourceSessionId, replyTo, mode, text } = message;
  const original = replyTo ? ` · 原消息 ${replyTo.slice(0, 8)}` : "";
  const header = `来自会话 ${sourceSessionId}${original} · ${mode === "directive" ? "命令模式" : "协作模式"}`;
  const body = paths.map((path) => `\n- ${path}`).join("") + (text ? `\n\n${text}` : "");
  return { prompt: `${header} · da-delegate 回复编号 ${reference}${body}`, display: header + body };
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

  prepare(message: Prepare, handlers: Handlers): void {
    const { deliveryId, targetProxyId, sourceProxyId, targetSessionId, messageId, files } = message;
    if (this.pending.has(deliveryId)) return;
    if (
      targetProxyId !== this.relay.getProxyId() ||
      this.completed.has(messageId) ||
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
    handlers: Handlers,
  ): void {
    const entry = this.pending.get(deliveryId);
    const previous = this.completed.get(requestId);
    if (!entry || entry.message.messageId !== requestId) {
      if (previous?.deliveryId === deliveryId) this.acknowledge(deliveryId, previous.status);
      return;
    }
    clearTimeout(entry.timer);
    this.pending.delete(deliveryId);
    const { message } = entry;
    const {
      messageId,
      sourceSessionId,
      targetSessionId,
      replyProof,
      sourceProxyId,
      targetProxyId,
      files,
    } = message;
    const unavailable = handlers.checkDelegation(targetSessionId);
    let status: Status = unavailable ?? "target_unavailable";
    if (!previous && !unavailable && targetProxyId === this.relay.getProxyId()) {
      try {
        status = "transfer_failed";
        const paths =
          sourceProxyId === targetProxyId
            ? this.localPaths(message)
            : files.length
              ? this.receiver.paths(deliveryId)
              : [];
        if (paths.some((path) => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(path)))
          throw new Error("委派附件路径无效");
        status = "target_unavailable";
        const reference = this.replies.store({
          messageId,
          sourceSessionId,
          targetSessionId,
          replyProof,
        });
        const { prompt, display } = format(message, paths, reference);
        // From the first possible socket write onwards, an exception does
        // not prove non-delivery. Never delete files the agent may be using.
        status = "delivery_unknown";
        status = handlers.onDelegation(targetSessionId, prompt, display, messageId);
      } catch (err) {
        serviceLogger.warn({ targetSessionId, err }, "Agent delegation delivery failed");
      }
    }
    const keep = status === "delivered" || status === "delivery_unknown";
    if (keep) {
      this.completed.set(messageId, { deliveryId, status });
      if (this.completed.size > 4096) this.completed.delete(this.completed.keys().next().value!);
    }
    void this.receiver.release(deliveryId, !keep);
    this.acknowledge(deliveryId, status);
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
