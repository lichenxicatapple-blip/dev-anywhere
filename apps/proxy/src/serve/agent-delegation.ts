import { randomUUID } from "node:crypto";
import {
  DELEGATION_IDLE_MS,
  serializeControl,
  isDelegationPeerMessage,
  type ControlMessage,
  type RelayControlMessage,
  type DelegationResult,
} from "@dev-anywhere/shared";
import { initiateDelegation, type DelegationCipher } from "../common/delegation-crypto.js";
import type { DeviceIdentity } from "../common/device-identity.js";
import { hasDelegationProof } from "../common/delegation-identity.js";
import type { DelegationContext, DelegationInput } from "../common/service-control.js";
import { DelegationPeers } from "./delegation-peer.js";
import {
  DelegationFileSender,
  attachmentHashes,
  type AttachmentTransfer,
} from "./delegation-file-sender.js";
import {
  DelegationInbox,
  type DelegationHandlers,
  type DelegationRelay,
} from "./delegation-inbox.js";
import { DelegationSource } from "./delegation-sources.js";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import type { SessionManager } from "./session-manager.js";
import { SubagentReplies, type DelegationReplies } from "./delegation-replies.js";

type Status = DelegationResult["status"];
type Send = ControlMessage<"agent_delegate_send">;
type Source = Pick<Send, "sourceSessionId" | "replyTo" | "replyProof">;
type Security = { identity: DeviceIdentity; hashes: string[] };

interface Pending {
  request: Send;
  files: DelegationSource[];
  controller: AbortController;
  context?: DelegationContext;
  timer: NodeJS.Timeout;
  deliveryId?: string;
  exchange?: ReturnType<typeof initiateDelegation>;
  ready?: ControlMessage<"agent_delegate_ready">;
  cipher?: DelegationCipher;
  committing: boolean;
  finish(status: Status, cancel?: boolean): void;
}

/** A single local command can have independent outcomes and deadlines for
 * each recipient. Only this process knows the sender's absolute paths. */
export class AgentDelegation {
  readonly sender = new DelegationFileSender();
  readonly peers: DelegationPeers;
  readonly subagentReplies = new SubagentReplies((reference, text) =>
    this.send({
      destination: { kind: "reply", reference },
      mode: "collaborative",
      files: [],
      text,
    }),
  );
  private readonly pending = new Map<string, Pending>();
  private readonly inbox: DelegationInbox;

  constructor(
    private readonly key: Buffer,
    private readonly sessions: Pick<SessionManager, "getSession">,
    private readonly relay: DelegationRelay,
    private readonly replies: DelegationReplies,
    uploads: FileUploadReceiver,
  ) {
    this.peers = new DelegationPeers(relay, (deliveryId) => {
      this.inbox.reject(deliveryId);
      for (const entry of this.pending.values()) {
        if (entry.deliveryId === deliveryId && !entry.committing)
          entry.finish("transfer_failed", true);
      }
    });
    this.inbox = new DelegationInbox(relay, replies, uploads, (message) =>
      this.localPaths(message),
    );
  }

  get receiver() {
    return this.inbox.receiver;
  }

  private resolve(input: DelegationInput): { source: Source; targets: string[] } {
    const { destination } = input;
    if (destination.kind === "reply") {
      const receipt = this.replies.resolve(destination.reference);
      return {
        source: {
          sourceSessionId: receipt.targetSessionId,
          replyTo: receipt.messageId,
          replyProof: receipt.replyProof,
        },
        targets: [receipt.sourceSessionId],
      };
    }
    if (!("sessionId" in input) || !hasDelegationProof(this.key, input.sessionId, input.proof))
      throw new Error("请在 DEV Anywhere 管理的活跃 Agent 会话内运行此命令");
    const session = this.sessions.getSession(input.sessionId);
    if (session?.kind !== "agent" || session.state === "terminated")
      throw new Error("请在 DEV Anywhere 管理的活跃 Agent 会话内运行此命令");
    return { source: { sourceSessionId: input.sessionId }, targets: [...new Set(destination.ids)] };
  }

  async send(input: DelegationInput, context?: DelegationContext): Promise<DelegationResult[]> {
    const { source, targets } = this.resolve(input);
    // Register before opening or hashing attachments. Reply codes and signed
    // references for the same task resolve to the same original message ID.
    const settle = source.replyTo
      ? this.subagentReplies.beginReply(source.sourceSessionId, source.replyTo)
      : undefined;
    let results: DelegationResult[] = [];
    const files: DelegationSource[] = [];
    let security: Security | undefined;
    try {
      try {
        // Only legacy in-memory transports have no device identity API.
        const identity = this.relay.deviceIdentity;
        if ("deviceIdentity" in this.relay && !identity) throw new Error("委派需要已配对的设备");
        for (const path of input.files) {
          context?.signal.throwIfAborted();
          files.push(await DelegationSource.open(path));
        }
        if (identity) {
          security = { identity, hashes: await attachmentHashes(files, targets[0], context) };
        }
      } catch {
        return targets.map((targetSessionId) => ({ targetSessionId, status: "transfer_failed" }));
      }
      const manifest = files.map((file) => file.manifest);
      results = await Promise.all(
        targets.map((targetSessionId) =>
          this.sendTo(
            {
              ...source,
              type: "agent_delegate_send",
              requestId: randomUUID(),
              targetSessionId,
              text: input.text,
              mode: input.mode,
              files: manifest,
            },
            files,
            security,
            context,
          ),
        ),
      );
      return results;
    } finally {
      settle?.(
        results.some(({ status }) => status === "delivered" || status === "delivery_unknown"),
      );
      await Promise.allSettled(files.map((file) => file.close()));
    }
  }

  private sendTo(
    request: Send,
    files: DelegationSource[],
    security: Security | undefined,
    context?: DelegationContext,
  ): Promise<DelegationResult> {
    const { requestId, targetSessionId } = request;
    return new Promise((resolve) => {
      const cancel = () =>
        entry.finish(entry.committing ? "delivery_unknown" : "transfer_failed", true);
      const entry: Pending = {
        request,
        files,
        context,
        controller: new AbortController(),
        committing: false,
        timer: setTimeout(() => entry.finish("target_unavailable", true), 5_000).unref(),
        finish: (status, cancelRemote = false) => {
          if (!this.pending.delete(requestId)) return;
          context?.signal.removeEventListener("abort", cancel);
          clearTimeout(entry.timer);
          entry.controller.abort();
          if (cancelRemote && !entry.committing)
            this.relay.sendRawNow(serializeControl({ type: "agent_delegate_cancel", requestId }));
          resolve({
            targetSessionId,
            status,
            ...(status === "delivered" ? { messageId: requestId } : {}),
          });
        },
      };
      this.pending.set(requestId, entry);
      if (context?.signal.aborted) return entry.finish("transfer_failed");
      context?.signal.addEventListener("abort", cancel, { once: true });
      try {
        if (security) {
          const { identity, hashes } = security;
          if (
            identity !== this.relay.deviceIdentity ||
            identity.proxyId !== this.relay.getProxyId()
          )
            return entry.finish("transfer_failed");
          entry.exchange = initiateDelegation(identity, request, hashes);
        }
        if (!this.relay.sendRawNow(serializeControl(entry.exchange?.init ?? request)))
          entry.finish("proxy_offline");
      } catch {
        entry.finish("transfer_failed");
      }
    });
  }

  private localPaths(message: ControlMessage<"agent_delegate_prepare">): string[] {
    const entry = this.pending.get(message.messageId);
    const request = entry?.request;
    if (
      !entry?.committing ||
      entry.deliveryId !== message.deliveryId ||
      !request ||
      request.targetSessionId !== message.targetSessionId ||
      request.sourceSessionId !== message.sourceSessionId ||
      request.text !== message.text ||
      request.mode !== message.mode ||
      request.replyTo !== message.replyTo ||
      request.files.length !== message.files.length
    )
      throw new Error("找不到本机委派");
    return entry.files.map((file, i) => {
      const { fileName, size, mtimeMs } = message.files[i];
      if (
        fileName !== file.manifest.fileName ||
        size !== file.manifest.size ||
        mtimeMs !== file.manifest.mtimeMs
      )
        throw new Error("委派文件信息不匹配");
      file.verify();
      return file.path;
    });
  }

  private ready(entry: Pending, ready: ControlMessage<"agent_delegate_ready">) {
    if (entry.deliveryId) return;
    entry.deliveryId = ready.deliveryId;
    if (!entry.exchange) {
      if (ready.security) return entry.finish("transfer_failed", true);
      return void this.transfer(entry, ready);
    }
    try {
      const { cipher, payload } = entry.exchange.finish(ready);
      entry.exchange = undefined;
      entry.cipher = cipher;
      entry.ready = ready;
      entry.timer.refresh();
      if (!this.relay.sendRawNow(serializeControl(payload))) entry.finish("proxy_offline");
    } catch {
      entry.finish("transfer_failed", true);
    }
  }

  private async transfer(
    entry: Pending,
    { deliveryId, requestId, targetProxyId }: ControlMessage<"agent_delegate_ready">,
  ) {
    const {
      controller: { signal },
      request: { targetSessionId },
      context,
      files,
    } = entry;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(
      () => entry.finish("transfer_failed", true),
      DELEGATION_IDLE_MS,
    ).unref();
    const cross = targetProxyId !== this.relay.getProxyId() && files.length > 0;
    const peer = cross ? this.peers.offer(deliveryId, entry.cipher) : undefined;
    let waitedMs = 0;
    try {
      context?.progress({ targetSessionId, phase: "prepared" });
      if (cross) {
        for (const [index, file] of files.entries()) {
          let confirmed = 0;
          const transfer: AttachmentTransfer = {
            deliveryId,
            index,
            file,
            signal,
            cipher: entry.cipher,
            throttled(elapsedMs) {
              if (signal.aborted) return;
              waitedMs += elapsedMs;
              entry.timer.refresh();
              context?.progress({ targetSessionId, phase: "throttled", index, waitedMs });
            },
            written(offset) {
              if (signal.aborted || offset <= confirmed) return;
              confirmed = offset;
              entry.timer.refresh();
              context?.progress({ targetSessionId, phase: "written", index, offset });
            },
          };
          if (!peer || !(await peer.send(transfer))) {
            signal.throwIfAborted();
            file.verify();
            await this.sender.send(transfer);
          }
          signal.throwIfAborted();
          entry.timer.refresh();
          context?.progress({
            targetSessionId,
            phase: "published",
            index,
            offset: file.manifest.size,
          });
        }
      }
      signal.throwIfAborted();
      for (const file of files) file.verify();
      clearTimeout(entry.timer);
      entry.committing = true;
      entry.timer = setTimeout(() => entry.finish("delivery_unknown"), 5_000).unref();
      if (
        !this.relay.sendRawNow(
          serializeControl({
            type: "agent_delegate_commit",
            deliveryId,
            requestId,
            proof: entry.cipher?.proof("commit"),
          }),
        )
      )
        return entry.finish("transfer_failed");
      context?.progress({ targetSessionId, phase: "committing" });
    } catch {
      entry.finish(entry.committing ? "delivery_unknown" : "transfer_failed", true);
    } finally {
      peer?.close(false);
    }
  }

  handle(message: RelayControlMessage, handlers: DelegationHandlers) {
    if (isDelegationPeerMessage(message)) return this.peers.handle(message, this.receiver);
    switch (message.type) {
      case "agent_delegate_ready": {
        const entry = this.pending.get(message.requestId);
        if (entry) this.ready(entry, message);
        break;
      }
      case "agent_delegate_accepted": {
        const entry = this.pending.get(message.requestId);
        if (!entry?.ready || entry.deliveryId !== message.deliveryId) return;
        if (!entry.cipher?.authentic("accepted", message.proof))
          return entry.finish("transfer_failed", true);
        const ready = entry.ready;
        entry.ready = undefined;
        void this.transfer(entry, ready);
        break;
      }
      case "agent_delegate_result": {
        const entry = this.pending.get(message.requestId);
        if (!entry) return;
        if (!entry.committing && message.status === "delivered" && (entry.exchange || entry.cipher))
          return entry.finish("transfer_failed", true);
        // After commit a forged negative receipt could prompt a duplicate retry.
        if (
          entry.committing &&
          entry.cipher &&
          !entry.cipher.authentic("result:" + message.status, message.proof)
        )
          return entry.finish("delivery_unknown");
        entry.finish(message.status);
        break;
      }
      case "agent_delegate_pacing":
        this.sender.handle(message);
        this.receiver.paced(message);
        break;
      case "agent_delegate_payload":
        this.inbox.accept(message);
        break;
      case "agent_delegate_challenge":
      case "agent_delegate_prepare":
        this.inbox.prepare(message, handlers);
        break;
      case "agent_delegate_commit":
        this.inbox.commit(message, handlers);
        break;
      case "agent_delegate_abort":
        this.inbox.abort(message.deliveryId);
        break;
    }
  }

  disconnect(): void {
    for (const entry of this.pending.values())
      entry.finish(
        entry.committing
          ? "delivery_unknown"
          : entry.deliveryId
            ? "transfer_failed"
            : "proxy_offline",
      );
    this.peers.disconnect();
    this.inbox.disconnect();
  }
}
