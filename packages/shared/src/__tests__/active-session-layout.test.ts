import { describe, expect, it } from "vitest";
import {
  applyActiveSessionLayoutChange as apply,
  normalizeActiveSessionLayout as normalize,
  type ActiveSessionLayout,
} from "../active-session-layout.js";
import {
  RelayControlSchema,
  isClientToProxyRelayControlType,
  isProxyToClientRelayControlType,
} from "../schemas/relay-control.js";

const flat = (sessionId: string) => ({ kind: "session" as const, sessionId });
const group = (groupId: string) => ({ kind: "group" as const, groupId });
const grouped: ActiveSessionLayout = {
  pinnedSessionIds: ["p"],
  groups: [
    { groupId: "g", name: "主组", sessionIds: ["a", "b"] },
    { groupId: "h", name: "次组", sessionIds: ["c"] },
  ],
  order: [group("g"), group("h"), flat("x"), flat("y")],
};

describe("active session layout", () => {
  it("normalizes duplicate, missing, inactive and overlapping entries idempotently", () => {
    const ids = ["a", "b", "p", "x", "added", "new", "a"];
    const next = normalize(
      {
        pinnedSessionIds: ["p", "gone", "p"],
        groups: [
          { groupId: "g", name: "  组 ", sessionIds: ["p", "a", "a", "gone"] },
          { groupId: "g", name: "重复", sessionIds: ["x"] },
          { groupId: "h", name: "二", sessionIds: ["b"] },
          { groupId: "empty", name: "三", sessionIds: ["a"] },
        ],
        order: [
          group("empty"),
          flat("x"),
          flat("a"),
          flat("x"),
          group("g"),
          group("g"),
          flat("gone"),
        ],
      },
      ids,
    );
    expect(next).toEqual({
      pinnedSessionIds: ["p"],
      groups: [
        { groupId: "g", name: "组", sessionIds: ["a"] },
        { groupId: "h", name: "二", sessionIds: ["b"] },
      ],
      order: [group("g"), group("h"), flat("x"), flat("added"), flat("new")],
    });
    expect(normalize(next, [...ids].reverse())).toEqual(next);
  });

  it("migrates mixed v5 lists without losing order within any of the four sections", () => {
    const ids = ["a", "b", "c", "d", "e", "p", "q", "x", "y"];
    const mixed = {
      pinnedSessionIds: ["q", "p"],
      pinnedOrder: [flat("q"), group("j"), flat("p"), group("i")],
      groups: [
        ...grouped.groups,
        { groupId: "i", name: "第三组", sessionIds: ["d"] },
        { groupId: "j", name: "第四组", sessionIds: ["e"] },
      ],
      order: [flat("y"), group("h"), flat("x"), group("g")],
    };
    const next = normalize(mixed, ids);
    expect(next).toEqual({
      pinnedSessionIds: ["q", "p"],
      pinnedOrder: [group("j"), group("i"), flat("q"), flat("p")],
      groups: [...mixed.groups].reverse(),
      order: [group("h"), group("g"), flat("y"), flat("x")],
    });
    expect(normalize(next, ids.reverse())).toEqual(next);
    expect(
      apply(next, {
        kind: "move_group",
        groupId: "i",
        destination: { kind: "pinned", side: "before" },
      })?.pinnedOrder,
    ).toEqual([group("i"), group("j"), flat("q"), flat("p")]);
    expect(
      apply(next, {
        kind: "move_session",
        sessionId: "x",
        destination: { kind: "pinned", side: "before" },
      })?.pinnedOrder,
    ).toEqual([group("j"), group("i"), flat("x"), flat("q"), flat("p")]);
  });

  it("moves across partitions and drops a group only when the last member leaves", () => {
    const moved = apply(grouped, {
      kind: "move_session",
      sessionId: "a",
      destination: { kind: "pinned", side: "after" },
    })!;
    expect(moved.pinnedSessionIds).toEqual(["p", "a"]);
    expect(moved.groups[0]?.sessionIds).toEqual(["b"]);
    const reordered = apply(moved, {
      kind: "move_session",
      sessionId: "a",
      destination: { kind: "pinned", anchor: "p", side: "before" },
    })!;
    expect(reordered.pinnedSessionIds).toEqual(["a", "p"]);
    const unpin = apply(reordered, {
      kind: "move_session",
      sessionId: "a",
      destination: { kind: "top", side: "before" },
    })!;
    expect(unpin.order).toEqual([group("g"), group("h"), flat("a"), flat("x"), flat("y")]);
    const shifted = apply(unpin, {
      kind: "move_session",
      sessionId: "b",
      destination: { kind: "group", groupId: "h", side: "before", anchor: "c" },
    })!;
    expect(shifted.groups).toEqual([{ groupId: "h", name: "次组", sessionIds: ["b", "c"] }]);
    expect(shifted.order).toEqual([group("h"), flat("a"), flat("x"), flat("y")]);
    expect(grouped.groups[0]?.sessionIds).toEqual(["a", "b"]);
  });

  it("creates above loose sessions and sends dissolved members to the lower zone", () => {
    const joined = apply(grouped, {
      kind: "create_group",
      groupId: "i",
      name: "  新组 ",
      sessionId: "x",
      withSessionId: "y",
    })!;
    expect(joined.order).toEqual([group("g"), group("h"), group("i")]);
    expect(joined.groups[2]).toEqual({ groupId: "i", name: "新组", sessionIds: ["y", "x"] });
    const moved = apply(joined, {
      kind: "move_group",
      groupId: "g",
      destination: { kind: "top", anchor: group("i"), side: "after" },
    })!;
    expect(moved.order).toEqual([group("h"), group("i"), group("g")]);
    const named = apply(moved, { kind: "rename_group", groupId: "g", name: "  项目 " })!;
    expect(named.groups[2]?.name).toBe("项目");
    expect(apply(named, { kind: "dissolve_group", groupId: "g" })?.order).toEqual([
      group("h"),
      group("i"),
      flat("a"),
      flat("b"),
    ]);
  });

  it("rejects stale anchors, nested group targets and invalid group names", () => {
    expect(
      apply(grouped, {
        kind: "move_session",
        sessionId: "x",
        destination: { kind: "group", groupId: "h", side: "after", anchor: "a" },
      }),
    ).toBeNull();
    expect(
      apply(grouped, {
        kind: "create_group",
        groupId: "i",
        sessionId: "x",
        name: "组",
        withSessionId: "a",
      }),
    ).toBeNull();
    expect(
      apply(grouped, {
        kind: "move_session",
        sessionId: "gone",
        destination: { kind: "top", side: "before" },
      }),
    ).toBeNull();
    const scope = { proxyId: "p", bindingId: "binding" };
    const change = { kind: "rename_group", groupId: "g", name: " 名称 " };
    const req = { type: "session_layout_update", requestId: "edit", scope, change };
    expect(RelayControlSchema.parse(req)).toMatchObject({ change: { name: "名称" } });
    expect(isClientToProxyRelayControlType("session_layout_update")).toBe(true);
    expect(isProxyToClientRelayControlType("session_layout_update_response")).toBe(true);
    expect(RelayControlSchema.safeParse({ ...req, scope: undefined }).success).toBe(false);
    for (const name of ["   ", "n".repeat(65)])
      expect(RelayControlSchema.safeParse({ ...req, change: { ...change, name } }).success).toBe(
        false,
      );
    expect(
      RelayControlSchema.safeParse({ ...req, change: { ...change, childGroups: [] } }).success,
    ).toBe(false);
    expect(RelayControlSchema.safeParse({ ...req, proxyId: "forged" }).success).toBe(false);
  });

  it("accepts older cross-kind anchors while keeping pinned groups ahead of pinned sessions", () => {
    const pinnedGroup = apply(grouped, {
      kind: "move_group",
      groupId: "g",
      destination: { kind: "pinned", side: "after" },
    })!;
    expect(pinnedGroup.pinnedOrder).toEqual([group("g"), flat("p")]);
    expect(pinnedGroup.pinnedSessionIds).toEqual(["p"]);
    expect(pinnedGroup.order).toEqual([group("h"), flat("x"), flat("y")]);

    const beforePinnedSession = apply(pinnedGroup, {
      kind: "move_group",
      groupId: "g",
      destination: { kind: "pinned", anchor: flat("p"), side: "before" },
    })!;
    expect(beforePinnedSession.pinnedOrder).toEqual([group("g"), flat("p")]);

    const renamed = apply(beforePinnedSession, {
      kind: "rename_group",
      groupId: "g",
      name: "置顶项目",
    })!;
    expect(renamed.groups.find((entry) => entry.groupId === "g")?.name).toBe("置顶项目");

    const sessionBeforeGroup = apply(renamed, {
      kind: "move_session",
      sessionId: "x",
      destination: { kind: "pinned", anchor: group("g"), side: "before" },
    })!;
    expect(sessionBeforeGroup.pinnedOrder).toEqual([group("g"), flat("x"), flat("p")]);
    expect(sessionBeforeGroup.pinnedSessionIds).toEqual(["x", "p"]);

    const dissolved = apply(sessionBeforeGroup, {
      kind: "dissolve_group",
      groupId: "g",
    })!;
    expect(dissolved.pinnedOrder).toBeUndefined();
    expect(dissolved.pinnedSessionIds).toEqual(["a", "b", "x", "p"]);

    const unpinned = apply(renamed, {
      kind: "move_group",
      groupId: "g",
      destination: { kind: "top", side: "before" },
    })!;
    expect(unpinned.pinnedOrder).toBeUndefined();
    expect(unpinned.order[0]).toEqual(group("g"));
  });
});
