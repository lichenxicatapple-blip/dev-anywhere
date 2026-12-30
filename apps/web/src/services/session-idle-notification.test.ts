import type { SessionInfo } from "@dev-anywhere/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { showBrowserNotification } = vi.hoisted(() => ({
  showBrowserNotification: vi.fn(),
}));

vi.mock("@/lib/browser-notifications", () => ({
  showBrowserNotification,
}));

import { isBusyToIdleTransition, notifySessionIdleTransition } from "./session-idle-notification";
import { useAppStore } from "@/stores/app-store";
import { useFileStore } from "@/stores/file-store";
import { ProxyStoreScope } from "@/stores/proxy-store";
import { createProxyContext } from "./proxy-context";
import { createSessionMessageHandler } from "./session-dispatcher";
import { createChatMessageHandler } from "./chat-dispatcher";

function makeSession(overrides: Partial<Pick<SessionInfo, "state">> = {}): SessionInfo {
  return {
    sessionId: "session-1",
    kind: "agent",
    name: "/home/dev/projects/sample-app/",
    cwd: "/home/dev/projects/sample-app/",
    state: "working",
    mode: "pty",
    provider: "codex",
    ptyOwner: "proxy-hosted",
    lastActive: 100,
    ...overrides,
  };
}

describe("session idle notifications", () => {
  beforeEach(() => {
    useFileStore.setState({ homePath: "/home/dev" });
    localStorage.clear();
    showBrowserNotification.mockReset();
    showBrowserNotification.mockResolvedValue(true);
    useAppStore.setState({
      selectedProxyId: "proxy-1",
      selectedProxyName: "Work Mac",
      sessionIdleNotificationsEnabled: false,
    });
  });

  it("recognizes only fresh busy-to-idle transitions", () => {
    expect(isBusyToIdleTransition(makeSession(), "idle", 101)).toBe(true);
    expect(isBusyToIdleTransition(makeSession({ state: "compacting" }), "idle", 101)).toBe(true);
    expect(isBusyToIdleTransition(makeSession({ state: "idle" }), "idle", 101)).toBe(false);
    expect(isBusyToIdleTransition(makeSession({ state: "waiting_approval" }), "idle", 101)).toBe(
      false,
    );
    expect(isBusyToIdleTransition(makeSession(), "error", 101)).toBe(false);
    expect(isBusyToIdleTransition(makeSession(), "idle", 99)).toBe(false);
  });

  it("does nothing while the setting is off", async () => {
    await expect(notifySessionIdleTransition(makeSession(), "idle", 101)).resolves.toBe(false);

    expect(showBrowserNotification).not.toHaveBeenCalled();
  });

  it("shows a notification with the session and proxy context when enabled", async () => {
    useAppStore.setState({ sessionIdleNotificationsEnabled: true });

    await expect(notifySessionIdleTransition(makeSession(), "idle", 101)).resolves.toBe(true);

    expect(showBrowserNotification).toHaveBeenCalledTimes(1);
    expect(showBrowserNotification).toHaveBeenCalledWith({
      title: "会话已空闲",
      body: "~/projects/sample-app · Work Mac",
      tag: "dev-anywhere-session-idle:proxy-1:session-1:101",
      url: "http://localhost:3000/#/chat/session-1?mode=pty&proxy=proxy-1",
    });
  });

  it.each([
    ["working", "session_status"],
    ["compacting", "session_status"],
    ["working", "session_list"],
    ["compacting", "turn_result"],
  ] as const)(
    "notifies once for a background %s session via %s using its own home and machine",
    (state, source) => {
      useAppStore.setState({ sessionIdleNotificationsEnabled: true });
      const scope = new ProxyStoreScope();
      const ctx = createProxyContext(scope);
      try {
        ctx.connection.getState().setProxy("machine & 2", "Background");
        ctx.file.getState().setHomePath("/remote");
        const session = {
          ...makeSession({ state }),
          sessionId: "session/2",
          name: "/remote/project",
          cwd: "/remote/project",
        };
        ctx.session.getState().setSessions([session]);
        const dispatch = createSessionMessageHandler(ctx);
        const envelope = {
          seq: 3,
          source: "proxy" as const,
          version: "1.0" as const,
          timestamp: 101,
        };
        const idle = {
          ...envelope,
          type: "session_status" as const,
          sessionId: session.sessionId,
          payload: { sessionId: session.sessionId, state: "idle" as const, lastActive: 101 },
        };
        if (source === "session_list") {
          dispatch({
            ...envelope,
            type: "session_list",
            payload: { sessions: [{ ...session, state: "idle", lastActive: 101 }] },
          });
        } else if (source === "turn_result") {
          const now = vi.spyOn(Date, "now").mockReturnValue(101);
          try {
            createChatMessageHandler(
              null,
              ctx,
            )({
              type: "turn_result",
              sessionId: session.sessionId,
              success: true,
              isError: false,
              result: "",
            });
          } finally {
            now.mockRestore();
          }
        } else dispatch(idle);
        expect(showBrowserNotification).toHaveBeenCalledOnce();
        dispatch(idle);
        expect(showBrowserNotification).toHaveBeenCalledOnce();
        expect(showBrowserNotification).toHaveBeenCalledWith({
          title: "会话已空闲",
          body: "~/project · Background",
          tag: "dev-anywhere-session-idle:machine & 2:session/2:101",
          url: "http://localhost:3000/#/chat/session%2F2?mode=pty&proxy=machine%20%26%202",
        });
        expect(useAppStore.getState().selectedProxyId).toBe("proxy-1");
      } finally {
        scope.dispose();
      }
    },
  );
});
