import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { nanoid } from "nanoid";
import {
  type ControlMessage,
  type RelayControlMessage,
  type RemoteSubagent,
  type SubagentAction,
  type SubagentOperation,
  type SubagentResult,
  type SubagentSnapshot,
} from "@dev-anywhere/shared";
import { hasDelegationProof } from "../common/delegation-identity.js";
import { effectivePermission } from "../common/subagent-permissions.js";
import type { SubagentInput, SubagentReply } from "../common/service-control.js";
import { serviceLogger } from "../common/logger.js";
import type { SubagentReplies } from "./delegation-replies.js";
import type { RelayConnection } from "./relay-connection.js";
import type { SessionInfo } from "./session-manager.js";
import { digest, type SubagentEntry, SubagentJournal } from "./subagent-journal.js";
import { failed, SubagentLink } from "./subagent-link.js";
import { sameRelation, SubagentTarget, type TargetDeps } from "./subagent-target.js";

interface Deps extends TargetDeps {
  path: string;
  relay: RelayConnection;
  name: string;
  key: Buffer;
  subagentReplies?: Pick<SubagentReplies, "closed">;
  ptyConnected(id: string): boolean;
}
type Create = Extract<SubagentAction, { kind: "create" }>;
type Failure = Extract<SubagentResult, { kind: "error" }>;
const errors: Record<string, string> = {
  invalid_identity: "请在已绑定的活跃主控会话内执行",
  subagent_depth_exceeded: "子会话不能再派生会话",
  permission_unresolved: "无法确认主会话的启动权限",
  permission_unmappable: "目标 Agent 无法安全继承该权限",
  cross_proxy_untrusted_relay: "跨机编排需要 Relay 同时启用两端鉴权",
  quota_exceeded: "每个主控最多同时保留八个子会话",
  request_conflict: "该请求 ID 已用于其他参数",
  unsupported: "当前连接不支持子会话编排",
  invalid_cwd: "请提供目标机上可用的绝对工作目录",
  forbidden: "只能关闭本会话创建的子会话",
  proxy_offline: "开发机离线",
  child_busy: "子会话仍在运行，确认后可用 --force 关闭",
  worker_start_failed: "子会话启动失败，请检查目标机的 Agent 配置",
};
function errorReply(requestId: string, { code, retryable }: Failure): SubagentReply {
  return {
    requestId,
    code,
    retryable,
    error: errors[code] ?? "未能确认子会话状态，请用相同请求 ID 对账",
  };
}

function parentName(session: SessionInfo) {
  // Unlike a user-assigned title, a PTY title or the default cwd may contain private data.
  return (session.nameLocked && session.name?.trim().slice(0, 256)) || session.id.slice(0, 8);
}

export class Subagents {
  private readonly journal: SubagentJournal;
  private readonly target: SubagentTarget;
  private readonly link: SubagentLink;
  private readonly inflight = new Map<string, Promise<SubagentResult>>();
  private readonly confirmed = new Map<string, string>();
  private revision = 0;

  constructor(private readonly deps: Deps) {
    this.journal = new SubagentJournal(deps.path);
    this.link = new SubagentLink(deps.relay, {
      operation: (source, op) => this.target.operation(source, op),
      receive: (source, child) => this.receive(source, child),
      reconcile: () => this.reconcile(),
    });
    this.target = new SubagentTarget(deps, this.journal, (entry) => {
      if (entry.parentProxyId !== deps.proxyId) this.link.push(entry.parentProxyId, entry.child);
    });
    deps.sessions.subagents = {
      reconnected: (id) => {
        const parent = this.deps.sessions.getSession(id);
        if (parent)
          for (const entry of this.owned(parent)) this.background(this.syncIfOnline(entry));
      },
      changed: (id) => this.observe(() => this.changed(id)),
      removing: (id, user) => this.observe(() => this.removing(id, user)),
      summaries: () => this.summaries(),
    };
  }

  restore() {
    for (const entry of this.journal.entries.values()) {
      if (entry.child.status === "closed") continue;
      this.target.restore(entry);
      if (entry.parentProxyId === this.deps.proxyId && !this.liveParent(entry)) this.cascade(entry);
    }
    this.reconcile();
  }

  disconnect() {
    this.confirmed.clear();
    this.link.disconnect();
  }

  handle(message: RelayControlMessage) {
    if (message.type === "subagent_close") return this.webClose(message);
    this.background(this.link.handle(message));
  }

  // Observers must never interrupt a permission decision or a real process exit.
  private observe(change: () => void) {
    try {
      change();
    } catch {
      serviceLogger.warn("Failed to persist subagent lifecycle update");
    }
  }

  private background(job: Promise<unknown>) {
    void job.catch(() => serviceLogger.warn("Failed to reconcile subagent relationship"));
  }

  private liveParent(entry: SubagentEntry) {
    const r = entry.child.relation;
    const session = this.deps.sessions.getRuntimeSession(r.parentSessionId);
    return (
      session?.instanceId === r.parentInstanceId &&
      !("state" in session && session.state === "terminated")
    );
  }

  private owned(parent: SessionInfo) {
    return [...this.journal.entries.values()].filter(
      (entry) =>
        entry.parentProxyId === this.deps.proxyId &&
        entry.child.relation.parentSessionId === parent.id &&
        entry.child.relation.parentInstanceId === parent.instanceId,
    );
  }

  async execute({ requestId, sessionId, proof, action }: SubagentInput): Promise<SubagentReply> {
    const parent = this.deps.sessions.getSession(sessionId);
    const fail = (code: string, retryable = false) =>
      errorReply(requestId, failed(code, retryable));
    if (
      !parent?.instanceId ||
      parent.kind !== "agent" ||
      parent.state === "terminated" ||
      !hasDelegationProof(this.deps.key, sessionId, proof)
    )
      return fail("invalid_identity");
    if (parent.parentSessionId) return fail("subagent_depth_exceeded");
    if (parent.mode === "pty" && !this.deps.ptyConnected(sessionId))
      return fail("permission_unresolved");
    if (parent.mode === "json" && !this.deps.canSend(sessionId)) return fail("invalid_identity");
    const records = this.owned(parent);
    if (action.kind === "list") {
      await Promise.all(records.map((entry) => this.syncIfOnline(entry)));
      return {
        requestId,
        children: records
          .filter((e) => action.all || e.child.status !== "closed")
          .map((e) => this.describe(e)),
      };
    }
    if (action.kind === "targets") return this.targets(action.proxyId, requestId);
    if (action.kind === "close") {
      const entry = records.find((e) => e.child.relation.sessionId === action.sessionId);
      if (!entry) return fail("forbidden");
      if (entry.child.status === "closed") return { ...this.describe(entry), requestId };
      const result = await this.close(entry, "closed", action.force);
      return result.kind === "error"
        ? errorReply(requestId, result)
        : { ...this.describe(entry), requestId };
    }
    const proxyId = action.proxyId ?? this.deps.proxyId;
    const remote = proxyId !== this.deps.proxyId;
    if (remote && !this.link.trusted) return fail("cross_proxy_untrusted_relay");
    const cwd = action.cwd ?? (remote ? undefined : parent.cwd);
    if (!cwd || cwd !== cwd.trim() || (!posix.isAbsolute(cwd) && !win32.isAbsolute(cwd)))
      return fail("invalid_cwd");
    const fingerprint = digest([proxyId, action.provider, action.cwd, action.name, action.plan]);
    let entry = records.find((e) => e.child.relation.requestId === requestId);
    if (entry && entry.fingerprint !== fingerprint) return fail("request_conflict");
    if (entry && (entry.child.status === "closed" || entry.closing)) return this.describe(entry);
    if (!this.link.supported) return fail("unsupported");
    const peer = this.link.peers.get(proxyId);
    if (remote && !peer) return fail("proxy_offline", true);
    if (peer && !peer.supported) return fail("unsupported");
    // Synchronous claim: all retries observe the reservation before the first await.
    if (!entry && records.filter((e) => e.child.status !== "closed").length >= 8)
      return fail("quota_exceeded");
    if (!entry || entry.child.status === "starting") {
      let permission: SubagentEntry["effectivePermission"];
      try {
        permission = effectivePermission(
          parent.provider,
          parent.spawnCeiling,
          action.provider,
          action.plan,
        );
      } catch (error) {
        return fail(error instanceof Error ? error.message : "permission_unresolved");
      }
      // A reattached terminal may have tightened its ceiling since the first attempt.
      if (entry && entry.effectivePermission !== permission) return fail("permission_unmappable");
      entry ??= this.reserve(
        requestId,
        parent,
        proxyId,
        peer?.name ?? this.deps.name,
        action,
        fingerprint,
        permission,
      );
    }
    const { relationId } = entry.child.relation;
    let job = this.inflight.get(relationId);
    if (!job) {
      job = this.create(entry, cwd).finally(() => this.inflight.delete(relationId));
      this.inflight.set(relationId, job);
    }
    const result = await job;
    if (result.kind === "error") return errorReply(requestId, result);
    if (!this.liveParent(entry)) return fail("parent_unavailable");
    if (!entry.closing && entry.child.status !== "closed" && this.status(entry) !== "ready")
      return fail("route_unconfirmed", true);
    return this.describe(entry);
  }

  private reserve(
    requestId: string,
    parent: SessionInfo,
    proxyId: string,
    targetName: string,
    action: Create,
    fingerprint: string,
    permission: SubagentEntry["effectivePermission"],
  ) {
    const entry: SubagentEntry = {
      parentProxyId: this.deps.proxyId,
      targetProxyId: proxyId,
      targetName: targetName.slice(0, 256),
      parent: { name: parentName(parent), mode: parent.mode, revision: 1 },
      provider: action.provider,
      effectivePermission: permission,
      fingerprint,
      child: {
        relation: {
          relationId: randomUUID(),
          requestId,
          parentSessionId: parent.id,
          parentInstanceId: parent.instanceId!,
          sessionId: nanoid(),
        },
        revision: 0,
        status: "starting",
        state: "idle",
        name: action.name,
      },
    };
    this.journal.save(entry);
    return entry;
  }

  private async create(entry: SubagentEntry, cwd: string): Promise<SubagentResult> {
    const { relation } = entry.child;
    const remote = entry.targetProxyId !== this.deps.proxyId;
    const op: SubagentOperation =
      entry.child.status === "ready"
        ? { kind: "reconcile", relation, parent: entry.parent }
        : {
            kind: "create",
            relation,
            parent: entry.parent,
            provider: entry.provider,
            cwd,
            name: entry.child.name,
            permission: entry.effectivePermission,
          };
    const response = await this.send(entry, op);
    if (response.kind === "error") {
      if (!response.retryable && entry.child.status === "starting")
        this.target.closed(entry, "start_failed");
      return response;
    }
    if (response.kind !== "snapshot") return failed("route_unconfirmed", true);
    if (!remote && response.child.status === "ready")
      return this.confirmLocal(entry, response.syncSeq);
    return response;
  }

  private async confirmLocal(entry: SubagentEntry, syncSeq?: number) {
    const connection = this.deps.relay.subagentConnection;
    if (!syncSeq || !connection) return failed("route_unconfirmed", true);
    const { relation } = entry.child;
    const reply = await this.link.request(entry.targetProxyId, {
      kind: "barrier",
      relation,
      syncSeq,
    });
    if (reply.kind === "routed" && connection === this.deps.relay.subagentConnection)
      this.confirmed.set(relation.relationId, connection.id);
    return reply;
  }

  private async targets(filter: string | undefined, requestId: string): Promise<SubagentReply> {
    const local = this.deps.proxyId;
    const options = [
      { proxyId: local, name: this.deps.name, supported: this.link.supported },
      ...[...this.link.peers.values()].filter((p) => p.proxyId !== local && this.link.trusted),
    ];
    const targets = await Promise.all(
      options
        .filter((p) => !filter || p.proxyId === filter)
        .map(async (p) => {
          const base = { proxyId: p.proxyId, name: p.name, current: p.proxyId === local };
          if (!p.supported) return { ...base, status: "unsupported" };
          const result =
            p.proxyId === local
              ? this.target.describe()
              : await this.link.request(p.proxyId, { kind: "targets" });
          if (result.kind !== "target")
            return { ...base, status: result.kind === "error" ? result.code : "unsupported" };
          return {
            ...base,
            status: "ready",
            platform: result.platform,
            home: result.home,
            providers: result.providers,
          };
        }),
    );
    return { requestId, targets };
  }

  private status(entry: SubagentEntry): NonNullable<SubagentReply["status"]> {
    if (entry.child.status === "closed") return "closed";
    if (entry.closing) return "closing";
    if (entry.targetProxyId === this.deps.proxyId) {
      const connection = this.deps.relay.subagentConnection;
      if (
        entry.child.status === "ready" &&
        (!connection || this.confirmed.get(entry.child.relation.relationId) !== connection.id)
      )
        return "offline_pending";
    } else {
      const peer = this.link.peers.get(entry.targetProxyId);
      if (
        !peer?.supported ||
        (entry.child.status === "ready" &&
          this.confirmed.get(entry.child.relation.relationId) !== peer.generation)
      )
        return "offline_pending";
    }
    return entry.child.status;
  }

  private describe(entry: SubagentEntry): NonNullable<SubagentReply["children"]>[number] {
    const { relation, closeReason, state, name } = entry.child;
    return {
      requestId: relation.requestId,
      sessionId: relation.sessionId,
      proxyId: entry.targetProxyId,
      provider: entry.provider,
      mode: "json",
      effectivePermission: entry.effectivePermission,
      status: this.status(entry),
      state,
      name,
      closeReason,
    };
  }

  private async send(entry: SubagentEntry, operation: SubagentOperation) {
    if (entry.targetProxyId === this.deps.proxyId)
      return this.target.operation(this.deps.proxyId, operation);
    const response = await this.link.request(entry.targetProxyId, operation);
    if (response.kind === "snapshot") this.receive(entry.targetProxyId, response.child);
    return response;
  }

  private receive(source: string, child: SubagentSnapshot) {
    const entry = this.journal.entries.get(child.relation.relationId);
    if (
      !entry ||
      entry.parentProxyId !== this.deps.proxyId ||
      entry.targetProxyId !== source ||
      !sameRelation(entry.child.relation, child.relation) ||
      entry.child.status === "closed" ||
      child.revision < entry.child.revision
    )
      return;
    const peer = this.link.peers.get(source);
    if (!peer?.supported) return;
    if (child.revision > entry.child.revision)
      this.journal.save(entry, {
        child,
        closing: child.status === "closed" ? undefined : entry.closing,
      });
    this.confirmed.set(child.relation.relationId, peer.generation);
    this.deps.broadcast();
  }

  private async close(
    entry: SubagentEntry,
    reason: NonNullable<SubagentEntry["closing"]>,
    force: boolean,
  ) {
    const remote = entry.targetProxyId !== this.deps.proxyId;
    if (remote && !this.link.trusted) return failed("cross_proxy_untrusted_relay");
    if (force) {
      if (!entry.closing) {
        this.journal.save(entry, { closing: reason });
        this.deps.broadcast();
      }
      if (remote && !this.link.peers.get(entry.targetProxyId)?.supported)
        return { kind: "snapshot", child: entry.child } as const;
    }
    const response = await this.send(entry, {
      kind: "close",
      relation: entry.child.relation,
      reason,
      force,
    });
    if (response.kind === "error" && response.code === "session_missing") {
      this.target.closed(entry, reason);
      this.deps.broadcast();
      return { kind: "snapshot", child: entry.child } as const;
    }
    return response;
  }

  private webClose(message: ControlMessage<"subagent_close">) {
    const entry = this.journal.entries.get(message.relationId);
    if (
      !entry ||
      entry.parentProxyId !== this.deps.proxyId ||
      entry.targetProxyId === this.deps.proxyId ||
      entry.child.relation.parentSessionId !== message.parentSessionId ||
      !this.liveParent(entry) ||
      entry.child.status === "closed" ||
      entry.closing
    )
      return;
    this.background(this.close(entry, "user_terminated", true));
  }

  private cascade(entry: SubagentEntry) {
    if (entry.child.status === "closed") return;
    const reason = entry.closing ?? "parent_terminated";
    if (!entry.closing) this.journal.save(entry, { closing: reason });
    this.background(this.close(entry, reason, true));
  }

  private removing(id: string, user: boolean) {
    const session = this.deps.sessions.getRuntimeSession(id);
    if (!session?.instanceId) return;
    const reason = user ? "user_terminated" : "exited";
    // Parent-initiated stops use the same process termination path as a web
    // close. The target records the intent before it asks the worker to stop.
    const closing = this.journal.entries.get(session.instanceId)?.closing;
    this.deps.subagentReplies?.closed(id, session.instanceId, closing ?? reason);
    for (const entry of this.journal.entries.values()) {
      const r = entry.child.relation;
      if (
        entry.targetProxyId === this.deps.proxyId &&
        r.sessionId === id &&
        session.instanceId === r.relationId
      )
        this.target.closed(entry, reason);
      if (
        entry.parentProxyId === this.deps.proxyId &&
        r.parentSessionId === id &&
        r.parentInstanceId === session.instanceId
      )
        this.cascade(entry);
    }
  }

  changed(id: string) {
    const session = this.deps.sessions.getSession(id);
    if (!session) return;
    for (const entry of this.journal.entries.values()) {
      if (entry.child.status === "closed") continue;
      if (entry.targetProxyId === this.deps.proxyId && entry.child.relation.sessionId === id)
        this.target.changed(entry);
      if (
        entry.parentProxyId === this.deps.proxyId &&
        entry.child.relation.parentSessionId === id &&
        this.liveParent(entry) &&
        entry.parent.name !== parentName(session)
      ) {
        this.journal.save(entry, {
          parent: {
            mode: session.mode,
            name: parentName(session),
            revision: entry.parent.revision + 1,
          },
        });
        this.background(this.reconcileOne(entry));
      }
    }
  }

  private async reconcileOne(entry: SubagentEntry) {
    if (entry.closing) return this.close(entry, entry.closing, true);
    if (!this.liveParent(entry)) return this.cascade(entry);
    const response = await this.send(entry, {
      kind: "reconcile",
      relation: entry.child.relation,
      parent: entry.parent,
    });
    if (
      response.kind === "snapshot" &&
      response.child.status === "ready" &&
      entry.targetProxyId === this.deps.proxyId
    )
      await this.confirmLocal(entry, response.syncSeq);
    if (
      response.kind === "error" &&
      response.code === "session_missing" &&
      !this.inflight.has(entry.child.relation.relationId)
    ) {
      this.target.closed(entry, entry.child.status === "starting" ? "start_failed" : "exited");
      this.deps.broadcast();
    }
  }

  private async syncIfOnline(entry: SubagentEntry) {
    if (
      !this.link.supported ||
      entry.parentProxyId !== this.deps.proxyId ||
      entry.child.status === "closed"
    )
      return;
    const local = entry.targetProxyId === this.deps.proxyId;
    if (!local && !this.link.peers.get(entry.targetProxyId)?.supported) return;
    if (
      !entry.closing &&
      this.liveParent(entry) &&
      (this.inflight.has(entry.child.relation.relationId) || this.status(entry) === "ready")
    )
      return;
    await this.reconcileOne(entry);
  }

  private reconcile() {
    this.deps.broadcast();
    for (const entry of this.journal.entries.values()) this.background(this.syncIfOnline(entry));
  }

  private summaries() {
    const remoteSubagents: RemoteSubagent[] = [];
    if (this.link.trusted)
      for (const entry of this.journal.entries.values()) {
        const { relation, state, name, approvalSince, status } = entry.child;
        if (
          entry.parentProxyId !== this.deps.proxyId ||
          entry.targetProxyId === this.deps.proxyId ||
          status === "closed" ||
          status === "starting" ||
          !this.liveParent(entry)
        )
          continue;
        const peer = this.link.peers.get(entry.targetProxyId);
        remoteSubagents.push({
          relationId: relation.relationId,
          sessionId: relation.sessionId,
          parentSessionId: relation.parentSessionId,
          provider: entry.provider,
          name,
          state,
          approvalSince,
          proxyId: entry.targetProxyId,
          proxyName: peer?.name || entry.targetName,
          proxyOnline:
            !!peer?.supported && this.confirmed.get(relation.relationId) === peer.generation,
          closing: !!entry.closing || status === "closing",
        });
      }
    return { remoteSubagents, subagentRevision: ++this.revision };
  }
}
