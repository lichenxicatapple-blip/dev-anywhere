import { randomUUID } from "node:crypto";
import { serializeControl, type ControlMessage, type DelegationResult } from "@dev-anywhere/shared";
import { hasDelegationProof } from "../common/delegation-identity.js";
import { serviceLogger } from "../common/logger.js";
import type { DelegationInput } from "../common/service-control.js";
import type { SessionManager } from "./session-manager.js";
import type { DelegationReplies } from "./delegation-replies.js";

type Status = DelegationResult["status"];
type Delivery = ControlMessage<"agent_delegate_deliver">;
type Source = Omit<ControlMessage<"agent_delegate_send">, "type" | "requestId" | "targetSessionId">;

export class AgentDelegation {
  private readonly pending = new Map<string, (status: Status) => void>();

  constructor(
    private readonly key: Buffer,
    private readonly sessions: Pick<SessionManager, "getSession">,
    private readonly sendNow: (message: string) => boolean,
    private readonly replies: DelegationReplies,
  ) {}

  async send(input: DelegationInput): Promise<DelegationResult[]> {
    const { text, destination } = input;
    if (destination.kind === "reply") {
      const receipt = this.replies.resolve(destination.reference);
      return [
        await this.sendTo(receipt.sourceSessionId, {
          sourceSessionId: receipt.targetSessionId,
          text,
          replyTo: receipt.messageId,
          replyProof: receipt.replyProof,
        }),
      ];
    }
    if (
      !("sessionId" in input) ||
      !hasDelegationProof(this.key, input.sessionId, input.proof) ||
      this.sessions.getSession(input.sessionId)?.kind !== "agent"
    ) {
      throw new Error("请在 DEV Anywhere 管理的活跃 Agent 会话内运行此命令");
    }
    const { sessionId } = input;
    return Promise.all(
      [...new Set(destination.ids)].map((target) =>
        this.sendTo(target, { sourceSessionId: sessionId, text }),
      ),
    );
  }

  private sendTo(targetSessionId: string, source: Source): Promise<DelegationResult> {
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const finish = (status: Status) => {
        clearTimeout(timeout);
        this.pending.delete(requestId);
        resolve({
          targetSessionId,
          status,
          ...(status === "delivered" ? { messageId: requestId } : {}),
        });
      };
      const timeout = setTimeout(() => finish("delivery_unknown"), 5_000);
      timeout.unref();
      this.pending.set(requestId, finish);
      if (
        !this.sendNow(
          serializeControl({ type: "agent_delegate_send", requestId, targetSessionId, ...source }),
        )
      ) {
        finish("proxy_offline");
      }
    });
  }

  acknowledge(message: ControlMessage<"agent_delegate_result">): void {
    this.pending.get(message.requestId)?.(message.status);
  }

  disconnect(): void {
    for (const finish of this.pending.values()) finish("delivery_unknown");
  }

  deliver(message: Delivery, submit: (text: string, displayText: string) => Status): void {
    const { requestId, messageId, sourceSessionId, targetSessionId, replyTo, replyProof, text } =
      message;
    const session = this.sessions.getSession(targetSessionId);
    let status: Status = session ? "target_unavailable" : "session_missing";
    if (session?.kind === "agent") {
      try {
        const reference = this.replies.store({
          messageId,
          sourceSessionId,
          targetSessionId,
          replyProof,
        });
        const original = replyTo ? ` · 原消息 ${replyTo.slice(0, 8)}` : "";
        const header = `来自会话 ${sourceSessionId}${original}`;
        status = "delivery_unknown";
        status = submit(
          `${header} · da-delegate 回复编号 ${reference}\n\n${text}`,
          `${header}\n\n${text}`,
        );
      } catch (error) {
        serviceLogger.warn({ targetSessionId, err: error }, "Agent delegation delivery failed");
      }
    }
    this.sendNow(serializeControl({ type: "agent_delegate_ack", requestId, status }));
  }
}
