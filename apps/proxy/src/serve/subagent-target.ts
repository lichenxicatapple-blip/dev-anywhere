import { homedir } from "node:os";
import {
  providerValues,
  type ProviderId,
  type SubagentOperation,
  type SubagentRelation,
  type SubagentCloseReason,
  type SubagentResult,
} from "@dev-anywhere/shared";
import { detectAgentCliStatus } from "../providers/index.js";
import { effectivePermission } from "../common/subagent-permissions.js";
import { digest, type SubagentEntry, type SubagentJournal } from "./subagent-journal.js";
import { failed } from "./subagent-link.js";
import type { SessionManager } from "./session-manager.js";
import type { RelaySessionCreateHandler } from "./relay-session-create-handler.js";

type Create = Extract<SubagentOperation, { kind: "create" }>;

export interface ClosedChildHistoryInfo {
  provider: ProviderId;
  nativeSessionId: string;
  devAnywhereSessionId: string;
  cwd: string;
  workerPid?: number;
  reason: SubagentCloseReason;
}

export interface TargetDeps {
  proxyId: string;
  sessions: SessionManager;
  creator: Pick<RelaySessionCreateHandler, "createFreshJsonAgent" | "cancelFreshJsonAgent">;
  canSend(id: string): boolean;
  terminate(id: string): boolean;
  pendingSince(id: string): number | undefined;
  publishRoutes(): number | undefined;
  broadcast(): void;
  getProviderEnv(): NodeJS.ProcessEnv;
  onChildClosed?: (info: ClosedChildHistoryInfo) => void;
}

export function sameRelation(a: SubagentRelation, b: SubagentRelation) {
  return (
    a.relationId === b.relationId &&
    a.parentInstanceId === b.parentInstanceId &&
    a.parentSessionId === b.parentSessionId &&
    a.sessionId === b.sessionId &&
    a.requestId === b.requestId
  );
}

// The target is the only writer of child revisions. Local children share a
// journal entry with the parent, so there is no echo or second quota slot.
export class SubagentTarget {
  private readonly launches = new Map<string, Promise<SubagentResult>>();
  constructor(
    private readonly deps: TargetDeps,
    private readonly journal: SubagentJournal,
    private readonly push: (entry: SubagentEntry) => void,
  ) {}

  describe(): Extract<SubagentResult, { kind: "target" }> {
    const installed = detectAgentCliStatus(this.deps.getProviderEnv());
    return {
      kind: "target",
      platform: process.platform,
      home: homedir(),
      providers: providerValues.filter((provider) => installed[provider]?.available),
    };
  }

  private owns(entry: SubagentEntry) {
    const { sessionId, relationId, parentSessionId } = entry.child.relation;
    const session = this.deps.sessions.getSession(sessionId);
    return (
      session?.instanceId === relationId &&
      session.parentSessionId === parentSessionId &&
      session.parentProxyId === entry.parentProxyId &&
      session.mode === "json"
    );
  }

  restore(entry: SubagentEntry) {
    if (entry.targetProxyId !== this.deps.proxyId || entry.child.status === "closed") return;
    if (!this.owns(entry)) {
      this.closed(
        entry,
        entry.closing ?? (entry.child.status === "starting" ? "start_failed" : "exited"),
      );
    } else if (entry.closing) {
      this.stop(entry, entry.closing, true);
    } else this.changed(entry, true);
  }

  private snapshot(entry: SubagentEntry): SubagentResult {
    if (entry.child.status !== "ready") return { kind: "snapshot", child: entry.child };
    const { sessionId } = entry.child.relation;
    if (!this.owns(entry) || !this.deps.canSend(sessionId))
      return failed("worker_unavailable", true);
    const syncSeq = this.deps.publishRoutes();
    this.deps.broadcast();
    if (!syncSeq) return failed("route_unconfirmed", true);
    return { kind: "snapshot", child: entry.child, syncSeq };
  }

  async operation(source: string, op: SubagentOperation): Promise<SubagentResult> {
    if (op.kind === "targets") return this.describe();
    if (op.kind === "barrier") return failed("unsupported");
    const { relation: r } = op;
    let entry = this.journal.entries.get(r.relationId);
    if (
      entry &&
      (!sameRelation(r, entry.child.relation) ||
        entry.parentProxyId !== source ||
        entry.targetProxyId !== this.deps.proxyId)
    )
      return failed("forbidden");
    if (op.kind === "close") {
      if (!entry) return failed("session_missing");
      return this.stop(entry, op.reason, op.force);
    }
    if (!entry && op.kind === "reconcile") return failed("session_missing");
    if (!entry && op.kind === "create") {
      if (
        source === this.deps.proxyId ||
        !/^[\w-]{21}$/.test(r.sessionId) ||
        this.deps.sessions.getRuntimeSession(r.sessionId)
      )
        return failed("session_conflict");
      const siblings = [...this.journal.entries.values()].filter(
        (e) =>
          e.parentProxyId === source && e.child.relation.parentInstanceId === r.parentInstanceId,
      );
      if (siblings.some((e) => e.child.relation.requestId === r.requestId))
        return failed("request_conflict");
      if (siblings.filter((e) => e.child.status !== "closed").length >= 8)
        return failed("quota_exceeded");
      try {
        if (effectivePermission(op.provider, op.permission, op.provider, false) !== op.permission)
          return failed("permission_unmappable");
      } catch {
        return failed("permission_unmappable");
      }
      entry = {
        parentProxyId: source,
        targetProxyId: this.deps.proxyId,
        targetName: this.deps.proxyId,
        parent: op.parent,
        provider: op.provider,
        effectivePermission: op.permission,
        fingerprint: digest([op.provider, op.permission, op.cwd, op.name]),
        child: { relation: r, revision: 0, status: "starting", state: "idle", name: op.name },
      };
      this.journal.save(entry);
    }
    if (!entry) return failed("session_missing");
    if (
      source !== this.deps.proxyId &&
      op.kind === "create" &&
      entry.fingerprint !== digest([op.provider, op.permission, op.cwd, op.name])
    )
      return failed("request_conflict");
    if (entry.child.status === "closed") return this.snapshot(entry);
    if (op.parent.revision > entry.parent.revision) {
      this.journal.save(entry, { parent: op.parent });
    }
    if (
      this.owns(entry) &&
      this.deps.sessions.updateParent(r.sessionId, entry.parent.name, entry.parent.mode)
    )
      this.deps.broadcast();
    const launching = this.launches.get(r.relationId);
    if (launching) return launching;
    // A worker may already exist if committing its ready snapshot failed.
    if (entry.child.status === "starting" && this.owns(entry) && this.deps.canSend(r.sessionId))
      this.changed(entry, true);
    if (entry.child.status !== "starting" || op.kind !== "create") return this.snapshot(entry);
    const job = this.launch(source, entry, op).finally(() => this.launches.delete(r.relationId));
    this.launches.set(r.relationId, job);
    return job;
  }

  private async launch(source: string, entry: SubagentEntry, op: Create): Promise<SubagentResult> {
    const id = op.relation.sessionId;
    try {
      await this.deps.creator.createFreshJsonAgent(source, op);
    } catch (err) {
      if (entry.closing) {
        this.closed(entry, entry.closing);
        return this.snapshot(entry);
      }
      this.closed(entry, "start_failed");
      return failed(
        err instanceof Error && err.message === "invalid_cwd"
          ? "invalid_cwd"
          : "worker_start_failed",
      );
    }
    if (entry.closing) return this.stop(entry, entry.closing, true);
    if (!this.owns(entry) || !this.deps.canSend(id)) {
      if (this.owns(entry)) this.deps.terminate(id);
      this.closed(entry, "start_failed");
      return failed("worker_start_failed");
    }
    this.deps.sessions.updateParent(id, entry.parent.name, entry.parent.mode);
    this.changed(entry, true);
    return this.snapshot(entry);
  }

  changed(entry: SubagentEntry, publish = false) {
    if (!this.owns(entry) || entry.child.status === "closed" || entry.closing) return;
    const id = entry.child.relation.sessionId;
    const session = this.deps.sessions.getSession(id)!;
    const approvalSince = this.deps.pendingSince(id);
    session.approvalSince = approvalSince;
    const state = approvalSince !== undefined ? "waiting_approval" : session.state;
    const name = session.name?.trim().slice(0, 256) || entry.provider;
    if (
      !publish &&
      (entry.child.status !== "ready" ||
        (entry.child.state === state &&
          entry.child.name === name &&
          entry.child.approvalSince === approvalSince))
    )
      return;
    this.journal.save(entry, {
      child: {
        ...entry.child,
        name,
        state,
        approvalSince,
        status: "ready",
        revision: entry.child.revision + 1,
      },
    });
    if (!publish) {
      this.push(entry);
      this.deps.broadcast();
    }
  }

  private stop(
    entry: SubagentEntry,
    reason: NonNullable<SubagentEntry["closing"]>,
    force: boolean,
  ): SubagentResult {
    const id = entry.child.relation.sessionId;
    if (entry.child.status === "closed") return this.snapshot(entry);
    if (
      !force &&
      (entry.child.state !== "idle" ||
        this.deps.pendingSince(id) !== undefined ||
        entry.child.status !== "ready")
    )
      return failed("child_busy", true);
    if (!entry.closing) this.journal.save(entry, { closing: reason });
    if (this.owns(entry)) {
      if (!this.deps.terminate(id)) return failed("close_failed", true);
    } else if (this.launches.has(entry.child.relation.relationId)) {
      this.deps.creator.cancelFreshJsonAgent(id);
      this.journal.save(entry, {
        child: { ...entry.child, status: "closing", revision: entry.child.revision + 1 },
      });
      return this.snapshot(entry);
    }
    this.closed(entry, reason);
    return this.snapshot(entry);
  }

  closed(entry: SubagentEntry, reason: SubagentCloseReason) {
    if (entry.child.status === "closed") return;
    const closeReason = entry.closing ?? reason;
    const wasIdle = entry.child.status === "ready" && entry.child.state === "idle";
    const session = this.deps.sessions.getSession(entry.child.relation.sessionId);
    const ownsSession = Boolean(session && this.owns(entry) && session.provider === entry.provider);
    const nativeSessionId = ownsSession
      ? (session?.historySessionId ?? session?.claudeSessionId)
      : undefined;
    this.journal.save(entry, {
      child: {
        ...entry.child,
        status: "closed",
        state: "terminated",
        closeReason,
        approvalSince: undefined,
        revision: entry.child.revision + 1,
      },
      closing: undefined,
    });
    if (nativeSessionId && session && wasIdle && closeReason === "closed") {
      queueMicrotask(() =>
        this.deps.onChildClosed?.({
          provider: entry.provider,
          nativeSessionId,
          devAnywhereSessionId: session.id,
          cwd: session.cwd,
          ...(session.pid > 0 ? { workerPid: session.pid } : {}),
          reason: closeReason,
        }),
      );
    }
    // SessionManager removes the writer and republishes routes synchronously.
    queueMicrotask(() => this.push(entry));
  }
}
