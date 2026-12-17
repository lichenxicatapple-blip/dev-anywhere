import {
  applyActiveSessionLayoutChange,
  normalizeActiveSessionLayout,
  type ActiveSessionLayout,
  type ActiveSessionLayoutChange,
  type SessionInfo,
} from "@dev-anywhere/shared";

const attention = ["waiting_approval", "error", "working", "compacting"] as const;

export function groupAttention(members: SessionInfo[]) {
  return attention.find((state) => members.some((session) => session.state === state));
}

function directoryName(cwd: string) {
  const name = cwd.split(/[\\/]/).filter(Boolean).at(-1)?.trim();
  return name && !/^(?:[a-z]:|\.{1,2}|~)$/i.test(name) ? name : "";
}

export function newSessionGroupName(
  layout: ActiveSessionLayout,
  first: SessionInfo,
  other?: SessionInfo,
) {
  const directory = directoryName(first.cwd);
  if (directory && other && directory === directoryName(other.cwd)) {
    // Keep the same UTF-16 limit as the form and schema without a dangling surrogate.
    return directory
      .slice(0, 64)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trim();
  }
  const used = new Set(layout.groups.map((group) => group.name));
  let n = 1;
  while (used.has(`分组 ${n}`)) n++;
  return `分组 ${n}`;
}

// Sessions arrive with the same display state used by the row.
export function projectActiveSessions(
  sessions: SessionInfo[],
  saved: ActiveSessionLayout | undefined,
  edits: ActiveSessionLayoutChange[],
) {
  const byId = new Map(
    sessions
      .filter((s) => s.kind === "agent" && s.state !== "terminated")
      .map((s) => [s.sessionId, s]),
  );
  let layout = normalizeActiveSessionLayout(saved, byId.keys());
  for (const change of edits) layout = applyActiveSessionLayoutChange(layout, change) ?? layout;
  const pinned = new Set(layout.pinnedSessionIds);
  const pinnedOrder: ActiveSessionLayout["order"] =
    layout.pinnedOrder ??
    layout.pinnedSessionIds.map((sessionId) => ({ kind: "session", sessionId }));
  const pinnedGroups = new Set(
    pinnedOrder.flatMap((item) => (item.kind === "group" ? [item.groupId] : [])),
  );
  const groups = new Map(layout.groups.map((group) => [group.groupId, group]));
  const membership = new Map<string, string>();
  for (const group of layout.groups) {
    for (const id of group.sessionIds) membership.set(id, group.groupId);
  }
  return { layout, byId, pinned, pinnedOrder, pinnedGroups, groups, membership };
}

export type DragSource = ActiveSessionLayout["order"][number];
export type DropTarget =
  | { kind: "session"; sessionId: string }
  | { kind: "group"; groupId: string; pinned?: boolean }
  | { kind: "pinned"; sessionId: string }
  | { kind: "member"; sessionId: string; groupId: string; pinned?: boolean }
  | { kind: "gap"; groupId: string; pinned?: boolean }
  | { kind: "pin" }
  | { kind: "end" };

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
  const middle = fraction >= 0.25 && fraction < 0.75;
  if (target.kind === "pin") {
    return source.kind === "group"
      ? {
          indicator: "merge",
          action: {
            kind: "move_group",
            groupId: source.groupId,
            destination: { kind: "pinned", side: "after" },
          },
        }
      : {
          indicator: "merge",
          action: {
            kind: "move_session",
            sessionId: source.sessionId,
            destination: { kind: "pinned", side: "after" },
          },
        };
  }
  if (target.kind === "member" || target.kind === "pinned") {
    if (source.kind === "group") {
      if (target.kind === "pinned") {
        return {
          indicator: side,
          action: {
            kind: "move_group",
            groupId: source.groupId,
            destination: {
              kind: "pinned",
              anchor: { kind: "session", sessionId: target.sessionId },
              side,
            },
          },
        };
      }
      return sessionDrop(
        source,
        { kind: "group", groupId: target.groupId, pinned: target.pinned },
        fraction,
      );
    }
    if (target.sessionId === source.sessionId) return null;
    const placement = { anchor: target.sessionId, side } as const;
    return {
      indicator: side,
      action: {
        kind: "move_session",
        sessionId: source.sessionId,
        destination:
          target.kind === "member"
            ? { kind: "group", groupId: target.groupId, ...placement }
            : { kind: "pinned", ...placement },
      },
    };
  }
  if (source.kind === "session") {
    const { sessionId } = source;
    if (target.kind === "session") {
      if (target.sessionId === sessionId) return null;
      if (middle)
        return {
          indicator: "merge",
          action: { kind: "merge", sessionId, withSessionId: target.sessionId },
        };
    }
    if (target.kind === "group" && middle)
      return {
        indicator: "merge",
        action: {
          kind: "move_session",
          sessionId,
          destination: { kind: "group", groupId: target.groupId, side: "after" },
        },
      };
  }
  const anchor =
    target.kind === "gap" || target.kind === "group"
      ? ({ kind: "group", groupId: target.groupId } as const)
      : target.kind === "end"
        ? undefined
        : target;
  if (source.kind === "group" && anchor?.kind === "group" && anchor.groupId === source.groupId)
    return null;
  const targetPinned = (target.kind === "group" || target.kind === "gap") && Boolean(target.pinned);
  const resolvedSide = target.kind === "gap" || target.kind === "end" ? "after" : side;
  const destination = targetPinned
    ? ({ kind: "pinned", anchor, side: resolvedSide } as const)
    : ({ kind: "top", anchor, side: resolvedSide } as const);
  return {
    indicator: destination.side,
    action:
      source.kind === "group"
        ? { kind: "move_group", groupId: source.groupId, destination }
        : { kind: "move_session", sessionId: source.sessionId, destination },
  };
}
