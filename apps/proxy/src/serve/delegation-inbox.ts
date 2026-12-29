import {
  DELEGATION_IDLE_MS,
  serializeControl,
  type ControlMessage,
  type DelegationResult,
} from "@dev-anywhere/shared";
import { answerDelegation, type DelegationCipher } from "../common/delegation-crypto.js";
import { serviceLogger } from "../common/logger.js";
import { DelegationFileReceiver } from "./delegation-file-receiver.js";
import type { DelegationReplies } from "./delegation-replies.js";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import type { RelayConnection } from "./relay-connection.js";
import type { RelayInputHandlers } from "./relay-input-handlers.js";

type Prepare = ControlMessage<"agent_delegate_prepare">;
type Status = DelegationResult["status"];
type Pending = { timer: NodeJS.Timeout } & (
  | { exchange: ReturnType<typeof answerDelegation> }
  | { message: Prepare; cipher?: DelegationCipher }
);
export type DelegationRelay = Pick<RelayConnection, "sendRawNow" | "getProxyId"> &
  Partial<Pick<RelayConnection, "deviceIdentity">>;
export type DelegationHandlers = Pick<
  RelayInputHandlers,
  "checkDelegation" | "onDelegation" | "queuedDeliveryId"
>;

function format(message: Prepare, paths: string[], encrypted: boolean) {
  const { sourceSessionId, replyTo, mode, text } = message;
  const original = replyTo ? ` · 原消息 ${replyTo.slice(0, 8)}` : "";
  const header = `来自会话 ${sourceSessionId}${original} · ${mode === "directive" ? "命令模式" : "协作模式"}`;
  const body = paths.map((path) => `\n- ${path}`).join("") + (text ? `\n\n${text}` : "");
  return {
    prompt: (reference: string) => `${header} · da-delegate 回复编号 ${reference}${body}`,
    // JSON agents echo displayText to Relay as a separate user_input.
    // The complete prompt (including local paths) belongs only to the worker.
    display: encrypted ? header : header + body,
  };
}

/** Preparation has no session side effects. Only a commit for a still
 * writable target may allocate a reply code and submit a single prompt. */
export class DelegationInbox {
  readonly receiver: DelegationFileReceiver;
  private readonly pending = new Map<string, Pending>();
  private readonly completed = new Map<
    string,
    { deliveryId: string; status: Status; proof?: string }
  >();

  constructor(
    private readonly relay: DelegationRelay,
    private readonly replies: DelegationReplies,
    uploads: FileUploadReceiver,
    private readonly localPaths: (message: Prepare) => string[],
  ) {
    this.receiver = new DelegationFileReceiver(uploads, (id) => this.reject(id));
  }

  private acknowledge(deliveryId: string, status: Status, proof?: string) {
    this.relay.sendRawNow(
      serializeControl({ type: "agent_delegate_ack", deliveryId, status, proof }),
    );
  }

  reject(deliveryId: string) {
    const entry = this.pending.get(deliveryId);
    if (!entry) return;
    const proof = "message" in entry ? entry.cipher?.proof("result:transfer_failed") : undefined;
    this.abort(deliveryId);
    this.acknowledge(deliveryId, "transfer_failed", proof);
  }

  prepare(
    message: Prepare | ControlMessage<"agent_delegate_challenge">,
    handlers: DelegationHandlers,
  ): void {
    const { deliveryId, targetProxyId, targetSessionId, messageId } = message;
    if (this.pending.has(deliveryId)) return;
    if (
      targetProxyId !== this.relay.getProxyId() ||
      this.completed.has(messageId) ||
      handlers.queuedDeliveryId(messageId) !== undefined ||
      (message.type === "agent_delegate_prepare" && !message.text && !message.files.length)
    )
      return this.acknowledge(deliveryId, "target_unavailable");
    const unavailable = handlers.checkDelegation(targetSessionId);
    if (unavailable) return this.acknowledge(deliveryId, unavailable);
    const timer = setTimeout(() => this.reject(deliveryId), DELEGATION_IDLE_MS + 1_000).unref();
    try {
      let answer;
      if (message.type === "agent_delegate_challenge") {
        const identity = this.relay.deviceIdentity;
        if (!identity) throw new Error("委派缺少设备身份");
        const exchange = answerDelegation(identity, message);
        this.pending.set(deliveryId, { exchange, timer });
        answer = exchange.answer;
      } else {
        if ("deviceIdentity" in this.relay) throw new Error("拒绝明文委派");
        this.install(message, timer);
      }
      if (
        !this.relay.sendRawNow(
          serializeControl({ type: "agent_delegate_prepared", deliveryId, answer }),
        )
      )
        this.abort(deliveryId);
    } catch {
      clearTimeout(timer);
      this.abort(deliveryId);
      this.acknowledge(deliveryId, "transfer_failed");
    }
  }

  accept(payload: ControlMessage<"agent_delegate_payload">) {
    const { deliveryId, requestId } = payload;
    const entry = this.pending.get(deliveryId);
    if (!entry || !("exchange" in entry)) return;
    try {
      const { cipher } = entry.exchange;
      const { message, hashes } = entry.exchange.accept(payload);
      this.install(message, entry.timer, { cipher, hashes });
      const proof = cipher.proof("accepted");
      if (
        !this.relay.sendRawNow(
          serializeControl({ type: "agent_delegate_accepted", deliveryId, requestId, proof }),
        )
      )
        this.abort(deliveryId);
    } catch {
      this.reject(deliveryId);
    }
  }

  private install(
    message: Prepare,
    timer: NodeJS.Timeout,
    security?: { cipher: DelegationCipher; hashes: string[] },
  ) {
    const { deliveryId, sourceProxyId, targetProxyId, files } = message;
    this.pending.set(deliveryId, { message, timer, cipher: security?.cipher });
    if (sourceProxyId !== targetProxyId && files.length) {
      this.receiver.prepare(message, () => this.pending.get(deliveryId)?.timer.refresh(), security);
    }
  }

  commit(
    { deliveryId, requestId, proof }: ControlMessage<"agent_delegate_commit">,
    handlers: DelegationHandlers,
  ): void {
    const entry = this.pending.get(deliveryId);
    if (entry && "exchange" in entry) return this.reject(deliveryId);
    if (entry && entry.message.messageId !== requestId) return;
    if (entry) {
      if (entry.cipher ? !entry.cipher.authentic("commit", proof) : !!proof)
        return this.reject(deliveryId);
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
      return this.acknowledge(
        deliveryId,
        same ? previous.status : "target_unavailable",
        same && "proof" in previous ? previous.proof : undefined,
      );
    }
    if (!entry) return;
    const status = this.submit(entry.message, handlers, !!entry.cipher);
    const receipt = entry.cipher?.proof("result:" + status);
    const keep = status === "delivered" || status === "delivery_unknown";
    if (keep) {
      this.completed.set(requestId, { deliveryId, status, proof: receipt });
      if (this.completed.size > 4096) this.completed.delete(this.completed.keys().next().value!);
    }
    void this.receiver.release(deliveryId, !keep);
    this.acknowledge(deliveryId, status, receipt);
  }

  private submit(message: Prepare, handlers: DelegationHandlers, encrypted: boolean): Status {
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
      const { prompt, display } = format(message, paths, encrypted);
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
        // A reply (including a system receipt) must never request another receipt.
        message.replyTo ? undefined : reference,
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
