import { createHash, randomInt } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  toolErrorOutput,
  type ControlMessage,
  type DelegationResult,
  type SubagentCloseReason,
} from "@dev-anywhere/shared";
import {
  readDelegationReceipt,
  signDelegationReceipt,
  type Receipt,
} from "../common/delegation-identity.js";
import { serviceLogger } from "../common/logger.js";
import type { SessionInfo } from "./session-manager.js";

const replyIdPattern = /^[A-Z0-9]{6}$/i;
const isFsError = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException).code === code;

export class DelegationReplies {
  constructor(
    private readonly key: Buffer,
    private readonly directory: string,
  ) {}

  store(receipt: Receipt): string {
    const reference = signDelegationReceipt(this.key, receipt);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (;;) {
      const code = randomInt(36 ** 6)
        .toString(36)
        .toUpperCase()
        .padStart(6, "0");
      const directory = join(this.directory, code);
      try {
        mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (isFsError(error, "EEXIST")) continue;
        throw error;
      }
      writeFileSync(join(directory, "receipt"), reference, { flag: "wx", mode: 0o600 });
      return code;
    }
  }

  // Only used for a freshly allocated local code after definite non-delivery.
  discardUnused(code: string): void {
    if (!replyIdPattern.test(code)) return;
    const directory = join(this.directory, code);
    unlinkSync(join(directory, "receipt"));
    rmdirSync(directory);
  }

  resolve(reference: string): Receipt {
    if (!replyIdPattern.test(reference)) return readDelegationReceipt(this.key, reference);
    const directory = join(this.directory, reference.toUpperCase());
    const files = list(directory);
    if (files.length === 0) throw new Error("本机找不到这个回复编号");
    if (files.length > 1) throw new Error("这个旧回复编号有多个匹配，请让原发送方重新发消息");
    return readDelegationReceipt(this.key, readFileSync(join(directory, files[0]), "utf8"));
  }

  importLegacy(dataDir: string): void {
    for (const sessionId of list(dataDir)) {
      if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) continue;
      const legacy = join(dataDir, sessionId, "delegation-replies");
      for (const code of list(legacy)) {
        if (!replyIdPattern.test(code)) continue;
        const reference = readFileSync(join(legacy, code), "utf8");
        try {
          if (readDelegationReceipt(this.key, reference).targetSessionId !== sessionId) continue;
        } catch {
          continue;
        }
        const directory = join(this.directory, code.toUpperCase());
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const digest = createHash("sha256").update(reference).digest("hex");
        try {
          writeFileSync(join(directory, digest), reference, { flag: "wx", mode: 0o600 });
        } catch (error) {
          if (!isFsError(error, "EEXIST")) throw error;
        }
      }
    }
  }
}

function list(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return [];
    throw error;
  }
}

const MAX_PENDING_PER_CHILD = 32;
type TurnResult = ControlMessage<"turn_result">;
type PendingReply = {
  messageId: string;
  reference: string;
  turn: number;
  inFlight: number;
  fallback?: string;
};
type Child = {
  instanceId: string;
  submitted: number;
  finished: number;
  pending: Map<string, PendingReply>;
};

function turnReceipt({ isError, success, result }: TurnResult): string {
  if (isError || !success) {
    const error = toolErrorOutput(result)?.replace(/\s+/gu, " ") || "未提供错误详情";
    const summary = Array.from(error).slice(0, 240).join("");
    return `[系统回执] 子会话本轮执行异常中断（${summary}），未调用 da-delegate reply。`;
  }
  return "[系统回执] 子会话已完成当前轮次并回到空闲，但未调用 da-delegate reply 回传结果；如需获取结论可继续发消息追问或关闭该子会话。";
}

/** Only the live target Proxy owns these obligations. The durable reply codes
 * stay usable for later manual replies even after a worker has exited. */
export class SubagentReplies {
  private readonly children = new Map<string, Child>();

  constructor(
    private readonly send: (reference: string, text: string) => Promise<DelegationResult[]>,
  ) {}

  hasRoom(session: SessionInfo): boolean {
    const child = this.children.get(session.id);
    return (
      !child ||
      child.instanceId !== session.instanceId ||
      child.pending.size < MAX_PENDING_PER_CHILD
    );
  }

  // Count every input, including web prompts and already answered turns. Removing
  // an obligation early must never advance the next assignment to an earlier turn.
  submitted(session: SessionInfo, task?: { messageId: string; reference: string }) {
    const { id, instanceId, parentSessionId } = session;
    if (!parentSessionId || !instanceId) return;
    let child = this.children.get(id);
    if (child?.instanceId !== instanceId) {
      child = { instanceId, submitted: 0, finished: 0, pending: new Map() };
      this.children.set(id, child);
    }
    const turn = ++child.submitted;
    if (task) child.pending.set(task.messageId, { ...task, turn, inFlight: 0 });
  }

  beginReply(sessionId: string, messageId: string) {
    const child = this.children.get(sessionId);
    const reply = child?.pending.get(messageId);
    if (!child || !reply) return;
    reply.inFlight++;
    return (delivered: boolean) => {
      if (child.pending.get(messageId) !== reply) return;
      reply.inFlight--;
      if (delivered) child.pending.delete(messageId);
      else if (reply.fallback) this.finish(child, reply, reply.fallback);
    };
  }

  turnResult(session: SessionInfo, result: TurnResult) {
    const child = this.children.get(session.id);
    if (!child || child.instanceId !== session.instanceId || child.finished === child.submitted)
      return;
    const turn = ++child.finished;
    for (const reply of child.pending.values())
      if (reply.turn === turn) return this.finish(child, reply, turnReceipt(result));
  }

  closed(sessionId: string, instanceId: string, reason: SubagentCloseReason) {
    const child = this.children.get(sessionId);
    if (child?.instanceId !== instanceId) return;
    this.children.delete(sessionId);
    if (reason !== "exited" && reason !== "user_terminated") {
      child.pending.clear();
      return;
    }
    const text = `[系统回执] 子会话已终止（原因：${reason}），未调用 da-delegate reply。`;
    for (const reply of child.pending.values()) this.finish(child, reply, text);
  }

  private finish(child: Child, reply: PendingReply, text: string) {
    if (reply.inFlight) {
      reply.fallback ??= text;
      return;
    }
    // Consume before calling send, which re-enters beginReply synchronously.
    child.pending.delete(reply.messageId);
    void this.notify(reply, text);
  }

  private async notify({ reference, messageId }: PendingReply, text: string) {
    try {
      const [result] = await this.send(reference, text);
      if (result.status !== "delivered")
        serviceLogger.warn(
          { messageId, status: result.status },
          "Subagent receipt delivery unconfirmed",
        );
    } catch {
      serviceLogger.warn({ messageId }, "Subagent receipt delivery failed");
    }
  }
}
