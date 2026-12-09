import { randomUUID } from "node:crypto";
import { serializeControl, type ControlMessage, type DelegationResult } from "@dev-anywhere/shared";
import {
  hasDelegationProof,
  resolveDelegationReply,
  storeDelegationReplyId,
} from "../common/delegation-identity.js";
import { serviceLogger } from "../common/logger.js";
import { sessionPaths } from "../common/paths.js";
import type { DelegationInput } from "../common/service-control.js";
import type { SessionManager } from "./session-manager.js";

type Status = DelegationResult["status"];
type Delivery = ControlMessage<"agent_delegate_deliver">;
type Source = Omit<ControlMessage<"agent_delegate_send">, "type" | "requestId" | "targetSessionId">;

export class AgentDelegation {
  private readonly pending = new Map<string, (status: Status) => void>();

  constructor(
    private readonly key: Buffer,
    private readonly sessions: Pick<SessionManager, "getSession">,
    private readonly sendNow: (message: string) => boolean,
    private readonly sessionDirectory = (sessionId: string) => sessionPaths(sessionId).dir,
  ) {}

  async send(input: DelegationInput): Promise<DelegationResult[]> {
    const { sessionId, proof, text, destination } = input;
    if (
      !hasDelegationProof(this.key, sessionId, proof) ||
      this.sessions.getSession(sessionId)?.kind !== "agent"
    ) {
      throw new Error("请在 DEV Anywhere 管理的活跃 Agent 会话内运行此命令");
    }
    if (destination.kind === "reply") {
      const receipt = resolveDelegationReply(
        this.key,
        destination.reference,
        sessionId,
        this.sessionDirectory(sessionId),
      );
      return [
        await this.sendTo(receipt.sourceSessionId, {
          sourceSessionId: sessionId,
          text,
          replyTo: receipt.messageId,
        }),
      ];
    }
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
    const { requestId, messageId, sourceSessionId, targetSessionId, replyTo, text } = message;
    const session = this.sessions.getSession(targetSessionId);
    let status: Status = session ? "target_unavailable" : "session_missing";
    if (session?.kind === "agent") {
      try {
        const reference = storeDelegationReplyId(
          this.key,
          { messageId, sourceSessionId, targetSessionId },
          this.sessionDirectory(targetSessionId),
        );
        const original = replyTo ? ` · 原消息 ${replyTo.slice(0, 8)}` : "";
        const header = `来自会话 ${sourceSessionId}${original}`;
        status = "delivery_unknown";
        status = submit(
          `${header} · 用 da-delegate 回复 ${reference}\n\n${text}`,
          `${header}\n\n${text}`,
        );
      } catch (error) {
        serviceLogger.warn({ targetSessionId, err: error }, "Agent delegation delivery failed");
      }
    }
    this.sendNow(serializeControl({ type: "agent_delegate_ack", requestId, status }));
  }
}
