import { z } from "zod";
import { IdSchema } from "./schemas/id.js";

const groupName = z.string().trim().min(1).max(64);
const topItem = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("group"), groupId: IdSchema }),
  z.strictObject({ kind: z.literal("session"), sessionId: IdSchema }),
]);
export const ActiveSessionLayoutSchema = z.strictObject({
  pinnedSessionIds: z.array(IdSchema),
  pinnedOrder: z.array(topItem).optional(),
  groups: z.array(
    z.strictObject({ groupId: IdSchema, name: groupName, sessionIds: z.array(IdSchema) }),
  ),
  order: z.array(topItem),
});
export type ActiveSessionLayout = z.infer<typeof ActiveSessionLayoutSchema>;
type Item = ActiveSessionLayout["order"][number];
type Group = ActiveSessionLayout["groups"][number];

// Use stable anchors, never indexes into a filtered (collapsed) view.
// Without an anchor, before/after mean the start/end of the destination.
const side = z.enum(["before", "after"]);
const top = z.strictObject({ kind: z.literal("top"), anchor: topItem.optional(), side });
const pinned = z.strictObject({
  kind: z.literal("pinned"),
  anchor: z.union([IdSchema, topItem]).optional(),
  side,
});
const placement = { anchor: IdSchema.optional(), side };
export const ActiveSessionLayoutChangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("move_session"),
    sessionId: IdSchema,
    destination: z.discriminatedUnion("kind", [
      top,
      pinned,
      z.strictObject({ kind: z.literal("group"), groupId: IdSchema, ...placement }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("move_group"),
    groupId: IdSchema,
    destination: z.discriminatedUnion("kind", [top, pinned]),
  }),
  z.strictObject({
    kind: z.literal("create_group"),
    groupId: IdSchema,
    name: groupName,
    sessionId: IdSchema,
    withSessionId: IdSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("rename_group"), groupId: IdSchema, name: groupName }),
  z.strictObject({ kind: z.literal("dissolve_group"), groupId: IdSchema }),
]);
export type ActiveSessionLayoutChange = z.infer<typeof ActiveSessionLayoutChangeSchema>;

const session = (sessionId: string): Item => ({ kind: "session", sessionId });
const group = (groupId: string): Item => ({ kind: "group", groupId });
function sameItem(a: Item, b: Item) {
  return a.kind === "group"
    ? b.kind === "group" && a.groupId === b.groupId
    : b.kind === "session" && a.sessionId === b.sessionId;
}

export function normalizeActiveSessionLayout(
  layout: ActiveSessionLayout | undefined,
  activeAgentIds: Iterable<string>,
): ActiveSessionLayout {
  // Ownership precedence is pinned sessions, grouped sessions, then flat sessions.
  // Set deletion also preserves the input order for new agents that have not been placed yet.
  const remaining = new Set(activeAgentIds);
  const take = (id: string) => remaining.delete(id);
  const pinnedSessionSet = new Set<string>();
  const pinnedSessionIds: string[] = [];
  const takePinnedSession = (id: string) => {
    if (!take(id)) return false;
    pinnedSessionSet.add(id);
    pinnedSessionIds.push(id);
    return true;
  };
  for (const item of layout?.pinnedOrder ?? []) {
    if (item.kind === "session") takePinnedSession(item.sessionId);
  }
  for (const id of layout?.pinnedSessionIds ?? []) {
    takePinnedSession(id);
  }
  const groups = new Map<string, Group>();
  for (const entry of layout?.groups ?? []) {
    const name = entry.name.trim();
    if (!name || name.length > 64 || !entry.groupId || groups.has(entry.groupId)) continue;
    const sessionIds = entry.sessionIds.filter(take);
    if (sessionIds.length) groups.set(entry.groupId, { groupId: entry.groupId, name, sessionIds });
  }
  const placed: Group[] = [];
  const pinnedOrder: Item[] = [];
  const placedPinnedSessions = new Set<string>();
  let hasPinnedGroup = false;
  function placeGroup(id: string, target: Item[], asPinned: boolean) {
    const entry = groups.get(id);
    if (!entry) return;
    groups.delete(id);
    placed.push(entry);
    target.push(group(id));
    if (asPinned) hasPinnedGroup = true;
  }
  for (const item of layout?.pinnedOrder ?? []) {
    if (item.kind === "group") {
      placeGroup(item.groupId, pinnedOrder, true);
    } else if (pinnedSessionSet.has(item.sessionId) && !placedPinnedSessions.has(item.sessionId)) {
      placedPinnedSessions.add(item.sessionId);
      pinnedOrder.push(item);
    }
  }
  for (const id of pinnedSessionIds) {
    if (!placedPinnedSessions.has(id)) {
      placedPinnedSessions.add(id);
      pinnedOrder.push(session(id));
    }
  }
  const order: Item[] = [];
  for (const item of layout?.order ?? []) {
    if (item.kind === "group") placeGroup(item.groupId, order, false);
    else if (take(item.sessionId)) order.push(item);
  }
  for (const id of groups.keys()) placeGroup(id, order, false);
  for (const id of remaining) order.push(session(id));
  const normalizedPinnedSessionIds = pinnedOrder
    .filter((item): item is { kind: "session"; sessionId: string } => item.kind === "session")
    .map((item) => item.sessionId);
  return hasPinnedGroup
    ? { pinnedSessionIds: normalizedPinnedSessionIds, pinnedOrder, groups: placed, order }
    : { pinnedSessionIds: normalizedPinnedSessionIds, groups: placed, order };
}

function insert<T>(
  list: T[],
  item: T,
  position: { side: "before" | "after"; anchor?: T },
  equals: (a: T, b: T) => boolean,
) {
  const { anchor, side } = position;
  const index =
    anchor === undefined
      ? side === "before"
        ? 0
        : list.length
      : list.findIndex((entry) => equals(entry, anchor));
  if (index < 0) return false;
  list.splice(index + Number(anchor !== undefined && side === "after"), 0, item);
  return true;
}

// Called with the current normalized layout by both the optimistic UI and
// the authoritative Proxy. A missing source or anchor is a stale edit.
export function applyActiveSessionLayoutChange(
  layout: ActiveSessionLayout,
  change: ActiveSessionLayoutChange,
): ActiveSessionLayout | null {
  const pinnedOrder: Item[] = layout.pinnedOrder
    ? [...layout.pinnedOrder]
    : layout.pinnedSessionIds.map(session);
  const groups = layout.groups.map((entry) => ({ ...entry, sessionIds: [...entry.sessionIds] }));
  const order = [...layout.order];
  const findGroup = (id: string) => groups.find((entry) => entry.groupId === id);
  const activeIds = [
    ...pinnedOrder.flatMap((item) => (item.kind === "session" ? [item.sessionId] : [])),
    ...groups.flatMap((entry) => entry.sessionIds),
    ...order.flatMap((item) => (item.kind === "session" ? [item.sessionId] : [])),
  ];
  const indexIn = (list: Item[], item: Item) => list.findIndex((entry) => sameItem(entry, item));
  const pinnedAnchor = (anchor: string | Item | undefined): Item | undefined =>
    typeof anchor === "string" ? session(anchor) : anchor;
  const remove = (id: string) => {
    const flat = indexIn(order, session(id));
    if (flat >= 0) order.splice(flat, 1);
    const pin = indexIn(pinnedOrder, session(id));
    if (pin >= 0) pinnedOrder.splice(pin, 1);
    for (const entry of groups) entry.sessionIds = entry.sessionIds.filter((s) => s !== id);
  };
  if (change.kind === "move_session") {
    const { sessionId, destination } = change;
    if (!activeIds.includes(sessionId)) return null;
    remove(sessionId);
    if (destination.kind === "top") {
      if (!insert(order, session(sessionId), destination, sameItem)) return null;
    } else if (destination.kind === "pinned") {
      if (
        !insert(
          pinnedOrder,
          session(sessionId),
          { side: destination.side, anchor: pinnedAnchor(destination.anchor) },
          sameItem,
        )
      )
        return null;
    } else {
      const list = findGroup(destination.groupId)?.sessionIds;
      if (!list || !insert(list, sessionId, destination, (a, b) => a === b)) return null;
    }
  } else if (change.kind === "create_group") {
    const { sessionId, withSessionId, groupId } = change;
    const name = change.name.trim();
    if (
      !name ||
      name.length > 64 ||
      findGroup(groupId) ||
      !activeIds.includes(sessionId) ||
      withSessionId === sessionId
    )
      return null;
    let slot = indexIn(order, session(withSessionId ?? sessionId));
    if (slot < 0) {
      if (withSessionId !== undefined) return null;
      const source = groups.find((entry) => entry.sessionIds.includes(sessionId));
      const sourceTopSlot = source ? indexIn(order, group(source.groupId)) : -1;
      slot = sourceTopSlot >= 0 ? sourceTopSlot + 1 : 0;
    }
    order.splice(slot, 0, group(groupId));
    remove(sessionId);
    if (withSessionId !== undefined) remove(withSessionId);
    groups.push({
      groupId,
      name,
      sessionIds: withSessionId === undefined ? [sessionId] : [withSessionId, sessionId],
    });
  } else {
    const entry = findGroup(change.groupId);
    const topSlot = indexIn(order, group(change.groupId));
    const pinSlot = indexIn(pinnedOrder, group(change.groupId));
    if (!entry || (topSlot < 0 && pinSlot < 0)) return null;
    if (change.kind === "rename_group") {
      const name = change.name.trim();
      if (!name || name.length > 64) return null;
      entry.name = name;
    } else if (change.kind === "dissolve_group") {
      if (pinSlot >= 0) pinnedOrder.splice(pinSlot, 1, ...entry.sessionIds.map(session));
      else order.splice(topSlot, 1, ...entry.sessionIds.map(session));
      entry.sessionIds = [];
    } else {
      if (pinSlot >= 0) pinnedOrder.splice(pinSlot, 1);
      else order.splice(topSlot, 1);
      if (change.destination.kind === "pinned") {
        if (
          !insert(
            pinnedOrder,
            group(change.groupId),
            { side: change.destination.side, anchor: pinnedAnchor(change.destination.anchor) },
            sameItem,
          )
        )
          return null;
      } else if (!insert(order, group(change.groupId), change.destination, sameItem)) {
        return null;
      }
    }
  }
  const pinnedSessionIds = pinnedOrder
    .filter((item): item is { kind: "session"; sessionId: string } => item.kind === "session")
    .map((item) => item.sessionId);
  return normalizeActiveSessionLayout({ pinnedSessionIds, pinnedOrder, groups, order }, activeIds);
}
