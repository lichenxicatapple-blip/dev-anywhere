import {
  applyActiveSessionLayoutChange,
  normalizeActiveSessionLayout,
  type ActiveSessionLayout,
  type ActiveSessionLayoutChange,
  type SessionInfo,
  type RemoteSubagent,
} from "@dev-anywhere/shared";

const attention = ["waiting_approval", "error", "working", "compacting"] as const;

export function groupAttention(members: ReadonlyArray<Pick<SessionInfo, "state">>) {
  return attention.find((state) => members.some((session) => session.state === state));
}

function directoryName(cwd: string) {
  const name = cwd.split(/[\\/]/).filter(Boolean).at(-1)?.trim();
  return name && !/^(?:[a-z]:|\.{1,2}|~)$/i.test(name) ? name : "";
}

function trimGroupName(value: string) {
  // Keep the same UTF-16 limit as the form and schema without a dangling surrogate.
  return value
    .slice(0, 64)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trim();
}

export function newSessionGroupName(
  layout: ActiveSessionLayout,
  first: SessionInfo,
  other?: SessionInfo,
) {
  const used = new Set(layout.groups.map((group) => group.name));
  const directory = directoryName(first.cwd);
  if (directory && (!other || directory === directoryName(other.cwd))) {
    const base = trimGroupName(directory);
    if (base) {
      if (!used.has(base)) return base;
      let n = 2;
      for (;;) {
        const suffix = ` ${n}`;
        const candidate = `${trimGroupName(base.slice(0, Math.max(1, 64 - suffix.length)))}${suffix}`;
        if (!used.has(candidate)) return candidate;
        n++;
      }
    }
  }
  let n = 1;
  while (used.has(`分组 ${n}`)) n++;
  return `分组 ${n}`;
}

type LocalChild = Extract<SessionInfo, { mode: "json" }> & { parentSessionId: string };
type ChildRow = LocalChild | RemoteSubagent;

export function isLocalChild(session: SessionInfo): session is LocalChild {
  return session.mode === "json" && !!session.parentSessionId;
}

// Sessions arrive with the same display state used by the row.
export function projectActiveSessions(
  sessions: SessionInfo[],
  saved: ActiveSessionLayout | undefined,
  edits: ActiveSessionLayoutChange[],
  proxyId?: string | null,
  remote: RemoteSubagent[] = [],
) {
  const byId = new Map(
    sessions
      .filter((s) => s.kind === "agent" && s.state !== "terminated" && !isLocalChild(s))
      .map((s) => [s.sessionId, s]),
  );
  // Child sessions never become layout items. A target machine still shows
  // its own child even during handover or when the parent lives elsewhere.
  const branches = new Map<string, ChildRow[]>();
  const standalone: LocalChild[] = [];
  const add = (child: ChildRow) => {
    const list = branches.get(child.parentSessionId) ?? [];
    list.push(child);
    branches.set(child.parentSessionId, list);
  };
  for (const session of sessions) {
    if (!isLocalChild(session) || session.state === "terminated") continue;
    if (
      (!session.parentProxyId || session.parentProxyId === proxyId) &&
      byId.has(session.parentSessionId)
    )
      add(session);
    else standalone.push(session);
  }
  for (const child of remote) {
    if (
      child.proxyId !== proxyId &&
      child.state !== "terminated" &&
      byId.has(child.parentSessionId)
    )
      add(child);
  }

  let layout = normalizeActiveSessionLayout(saved, byId.keys());
  for (const change of edits) layout = applyActiveSessionLayoutChange(layout, change) ?? layout;
  const pinned = new Set(layout.pinnedSessionIds);
  const pinnedGroups = new Set(
    layout.pinnedOrder?.flatMap((item) => (item.kind === "group" ? [item.groupId] : [])),
  );
  const ungroupedIds = [...layout.pinnedSessionIds];
  for (const item of layout.order) {
    if (item.kind === "session") ungroupedIds.push(item.sessionId);
  }
  const membership = new Map<string, string>();
  for (const group of layout.groups) {
    for (const id of group.sessionIds) membership.set(id, group.groupId);
  }
  return { layout, byId, pinned, pinnedGroups, ungroupedIds, membership, branches, standalone };
}

export type DropTarget =
  | { kind: "session"; sessionId: string }
  | { kind: "group"; groupId: string; pinned?: boolean }
  | { kind: "pinned"; sessionId: string }
  | { kind: "member"; sessionId: string; groupId: string; pinned?: boolean }
  | { kind: "gap"; groupId: string; pinned?: boolean }
  | { kind: "divider" }
  | { kind: "end" };

export type DragSource = Extract<DropTarget, { kind: "session" | "pinned" | "member" | "group" }>;

export type DropAction =
  | ActiveSessionLayoutChange
  | { kind: "merge"; sessionId: string; withSessionId: string };

export function sessionDrop(
  source: DragSource,
  target: DropTarget,
  fraction: number,
): {
  indicator: "before" | "after" | "merge";
  action: DropAction;
} | null {
  const side = fraction < 0.5 ? "before" : "after";
  if (source.kind === "group") {
    const { groupId } = source;
    if (!("groupId" in target)) {
      if (source.pinned) return null;
      return {
        indicator: "after",
        action: { kind: "move_group", groupId, destination: { kind: "top", side: "after" } },
      };
    }
    if (groupId === target.groupId || (source.pinned && !target.pinned)) return null;
    if (!source.pinned && target.pinned) {
      return {
        indicator: "before",
        action: { kind: "move_group", groupId, destination: { kind: "top", side: "before" } },
      };
    }
    const anchor = { kind: "group", groupId: target.groupId } as const;
    const placement = target.kind === "gap" ? "after" : side;
    return {
      indicator: placement,
      action: {
        kind: "move_group",
        groupId,
        destination: { kind: source.pinned ? "pinned" : "top", anchor, side: placement },
      },
    };
  }

  const { sessionId } = source;
  if (source.kind === "pinned" && target.kind !== "pinned") return null;
  if (source.kind !== "pinned" && target.kind === "pinned") {
    return {
      indicator: "before",
      action: { kind: "move_session", sessionId, destination: { kind: "top", side: "before" } },
    };
  }
  if (target.kind === "group" || target.kind === "gap") {
    return {
      indicator: "merge",
      action: {
        kind: "move_session",
        sessionId,
        destination: { kind: "group", groupId: target.groupId, side: "after" },
      },
    };
  }
  if (target.kind === "end" || target.kind === "divider") {
    const placement = target.kind === "end" ? "after" : "before";
    return {
      indicator: placement,
      action: { kind: "move_session", sessionId, destination: { kind: "top", side: placement } },
    };
  }
  if (target.sessionId === sessionId) return null;
  if (
    source.kind === "session" &&
    target.kind === "session" &&
    fraction >= 0.25 &&
    fraction < 0.75
  ) {
    return {
      indicator: "merge",
      action: { kind: "merge", sessionId, withSessionId: target.sessionId },
    };
  }
  const destination =
    target.kind === "member"
      ? ({ kind: "group", groupId: target.groupId, anchor: target.sessionId, side } as const)
      : target.kind === "pinned"
        ? ({ kind: "pinned", anchor: target.sessionId, side } as const)
        : ({ kind: "top", anchor: target, side } as const);
  return { indicator: side, action: { kind: "move_session", sessionId, destination } };
}
