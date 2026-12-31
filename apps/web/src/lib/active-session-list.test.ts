import { describe, expect, it } from "vitest";
import type { ActiveSessionLayout, SessionInfo } from "@dev-anywhere/shared";
import {
  groupAttention,
  newSessionGroupName,
  projectActiveSessions,
  sessionDrop,
} from "./active-session-list";

const now = Date.UTC(2026, 11, 17);
const overnight = now - 12 * 60 * 60 * 1000;
function agent(
  sessionId: string,
  state: SessionInfo["state"] = "idle",
  lastActive = overnight,
): SessionInfo {
  return {
    sessionId,
    kind: "agent",
    mode: "json",
    provider: "claude",
    state,
    lastActive,
    cwd: "/work/demo/",
  };
}
const layout: ActiveSessionLayout = {
  pinnedSessionIds: ["p"],
  groups: [{ groupId: "g", name: "分组 1", sessionIds: ["b", "a", "c"] }],
  order: [
    { kind: "session", sessionId: "d" },
    { kind: "group", groupId: "g" },
  ],
};

describe("active session projection", () => {
  it("projects all non-terminated agent sessions in layout order while excluding terminals and ended sessions", () => {
    const items = [
      agent("a"),
      agent("b"),
      agent("c"),
      agent("d"),
      agent("p"),
      agent("lunch", "idle", now - 4 * 60 * 60 * 1000),
      agent("working", "working"),
      agent("pending", "waiting_approval"),
      agent("failed", "error"),
      agent("busy", "compacting"),
      agent("end", "terminated"),
      {
        kind: "terminal",
        mode: "pty",
        provider: "claude",
        ptyOwner: "proxy-hosted",
        sessionId: "shell",
        cwd: "/",
        state: "idle",
        lastActive: overnight,
      } as const,
    ];
    const view = projectActiveSessions(items, layout, []);
    expect(view.byId.has("shell")).toBe(false);
    expect(view.byId.has("end")).toBe(false);
    expect(view.layout.pinnedSessionIds).toEqual(["p"]);
    expect(view.layout.groups).toEqual(layout.groups);
    expect(view.layout.order.slice(0, 2)).toEqual([layout.order[1], layout.order[0]]);
    expect(view.ungroupedIds).toEqual(["p", "d", "lunch", "working", "pending", "failed", "busy"]);
    expect(view.membership.get("b")).toBe("g");
  });

  it("replays optimistic edits without mutating the saved layout", () => {
    const items = ["a", "b", "c", "d", "p"].map((id) => agent(id));
    const view = projectActiveSessions(items, layout, [
      {
        kind: "move_session",
        sessionId: "d",
        destination: { kind: "group", groupId: "g", anchor: "a", side: "after" },
      },
      { kind: "move_session", sessionId: "a", destination: { kind: "pinned", side: "after" } },
    ]);
    expect(view.layout.groups[0]?.sessionIds).toEqual(["b", "d", "c"]);
    expect(view.layout.pinnedSessionIds).toEqual(["p", "a"]);
    expect(layout.groups[0]?.sessionIds).toEqual(["b", "a", "c"]);
  });

  it("gives approvals the highest attention and derives group names uniformly from shared POSIX/Windows directory names", () => {
    const a = agent("a");
    const b = agent("b");
    expect(newSessionGroupName(layout, a, { ...b, cwd: "C:\\dev\\demo" })).toBe("demo");
    expect(newSessionGroupName(layout, a)).toBe("demo");
    expect(
      newSessionGroupName(
        {
          ...layout,
          groups: [...layout.groups, { groupId: "g2", name: "demo", sessionIds: ["d"] }],
        },
        a,
      ),
    ).toBe("demo 2");
    expect(newSessionGroupName(layout, a, { ...b, cwd: "/other" })).toBe("分组 2");
    expect(newSessionGroupName(layout, { ...a, cwd: "/" })).toBe("分组 2");
    const long = { ...a, cwd: "/" + "x".repeat(63) + "🌏" };
    expect(newSessionGroupName(layout, long, long)).toBe("x".repeat(63));
    const members = [a];
    expect(groupAttention(members)).toBeUndefined();
    for (const state of ["compacting", "working", "error", "waiting_approval"] as const) {
      members.push(agent(state, state));
      expect(groupAttention(members)).toBe(state);
    }
  });
});

describe("drop placement", () => {
  const source = { kind: "session", sessionId: "s" } as const;
  const flat = { kind: "session", sessionId: "x" } as const;
  const group = { kind: "group", groupId: "g" } as const;
  const member = { kind: "member", sessionId: "m", groupId: "g" } as const;
  const pinned = { kind: "pinned", sessionId: "p" } as const;
  it.each([
    [0.249, "before"],
    [0.25, "merge"],
    [0.749, "merge"],
    [0.75, "after"],
  ] as const)("uses quarters only between ordinary ungrouped sessions at %s", (at, indicator) => {
    expect(sessionDrop(source, flat, at)?.indicator).toBe(indicator);
    expect(sessionDrop(source, group, at)?.indicator).toBe("merge");
  });
  it("merges at a flat target and appends on a header, never on its children or pinned rows", () => {
    expect(sessionDrop(source, flat, 0.5)?.action).toEqual({
      kind: "merge",
      sessionId: "s",
      withSessionId: "x",
    });
    expect(sessionDrop(source, group, 0.5)?.action).toMatchObject({
      destination: { kind: "group", groupId: "g", side: "after" },
    });
    for (const [fraction, side] of [
      [0.49, "before"],
      [0.5, "after"],
    ] as const) {
      expect(sessionDrop(source, member, fraction)?.action).toMatchObject({
        destination: { kind: "group", groupId: "g", anchor: "m", side },
      });
      expect(
        sessionDrop({ kind: "pinned", sessionId: "other" }, pinned, fraction)?.action,
      ).toMatchObject({
        destination: { kind: "pinned", anchor: "p", side },
      });
    }
    expect(sessionDrop(source, { kind: "gap", groupId: "g" }, 0)?.action).toMatchObject({
      destination: { kind: "group", groupId: "g", side: "after" },
    });
    expect(sessionDrop(source, { kind: "end" }, 0)?.action).toMatchObject({
      destination: { kind: "top", side: "after" },
    });
    expect(sessionDrop(source, source, 0.5)).toBeNull();
  });
  it("keeps session drags within their pin state and still allows grouping", () => {
    for (const target of [
      flat,
      group,
      member,
      { ...group, pinned: true },
      { kind: "gap", groupId: "g" },
      { kind: "divider" },
      { kind: "end" },
    ] as const) {
      expect(sessionDrop(pinned, target, 0.5)).toBeNull();
    }
    for (const origin of [source, member]) {
      expect(sessionDrop(origin, pinned, 0.95)).toEqual({
        indicator: "before",
        action: {
          kind: "move_session",
          sessionId: origin.sessionId,
          destination: { kind: "top", side: "before" },
        },
      });
    }
    expect(sessionDrop(member, flat, 0.5)).toMatchObject({
      indicator: "after",
      action: { destination: { kind: "top", anchor: flat, side: "after" } },
    });
    expect(sessionDrop(member, { kind: "divider" }, 0.2)?.action).toMatchObject({
      destination: { kind: "top", side: "before" },
    });
    expect(sessionDrop(source, { ...group, pinned: true }, 0.01)?.action).toMatchObject({
      destination: { kind: "group", groupId: "g", side: "after" },
    });
  });

  it("moves groups only relative to other groups, snapping below the last one on all lower targets", () => {
    const other = { kind: "group", groupId: "other" } as const;
    const pinnedGroup = { ...other, pinned: true };
    for (const row of [member, group, { kind: "gap", groupId: "g" }] as const) {
      expect(sessionDrop(other, row, 0.5)?.action).toEqual({
        kind: "move_group",
        groupId: "other",
        destination: { kind: "top", anchor: group, side: "after" },
      });
      expect(sessionDrop(other, { ...row, pinned: true }, 0.2)?.action).toMatchObject({
        destination: { kind: "top", side: "before" },
      });
      expect(sessionDrop(pinnedGroup, row, 0.2)).toBeNull();
      expect(sessionDrop(pinnedGroup, { ...row, pinned: true }, 0.9)?.action).toMatchObject({
        destination: { kind: "pinned", anchor: group, side: "after" },
      });
    }
    for (const row of [flat, pinned, { kind: "divider" }, { kind: "end" }] as const) {
      expect(sessionDrop(pinnedGroup, row, 0.1)).toBeNull();
      expect(sessionDrop(other, row, 0.1)).toEqual({
        indicator: "after",
        action: {
          kind: "move_group",
          groupId: "other",
          destination: { kind: "top", side: "after" },
        },
      });
    }
    expect(sessionDrop(other, other, 0.5)).toBeNull();
  });
});
