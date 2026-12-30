import type { SessionInfo } from "@dev-anywhere/shared";
import { showBrowserNotification } from "@/lib/browser-notifications";
import { chatRoute } from "@/lib/chat-route";
import { formatSessionName, formatUnlockedTerminalPathName } from "@/lib/format-session-name";
import { useAppStore } from "@/stores/app-store";
import { createProxyContext } from "./proxy-context";

const BUSY_SESSION_STATES = new Set<SessionInfo["state"]>(["working", "compacting"]);

export function isBusyToIdleTransition(
  previous: Pick<SessionInfo, "state" | "lastActive">,
  nextState: SessionInfo["state"],
  nextLastActive: number,
): boolean {
  if (!BUSY_SESSION_STATES.has(previous.state) || nextState !== "idle") return false;
  return previous.lastActive === undefined || nextLastActive >= previous.lastActive;
}

function sessionNotificationLabel(session: SessionInfo, homePath: string): string {
  const terminalPath = formatUnlockedTerminalPathName(session, homePath);
  if (terminalPath) return terminalPath;
  const formatted = formatSessionName(session.name ?? session.cwd, homePath);
  return formatted === "New Session" ? session.sessionId.slice(0, 8) : formatted;
}

export async function notifySessionIdleTransition(
  previous: SessionInfo,
  nextState: SessionInfo["state"],
  nextLastActive: number,
  ctx = createProxyContext(),
): Promise<boolean> {
  if (!isBusyToIdleTransition(previous, nextState, nextLastActive)) return false;

  if (!useAppStore.getState().sessionIdleNotificationsEnabled) return false;

  const { selectedProxyId, selectedProxyName } = ctx.connection.getState();
  const path = chatRoute(previous.sessionId, previous.mode, selectedProxyId);
  const url = new URL(`/#${path}`, window.location.origin).toString();
  const label = sessionNotificationLabel(previous, ctx.file.getState().homePath);
  const body = selectedProxyName ? `${label} · ${selectedProxyName}` : label;

  return showBrowserNotification({
    title: "会话已空闲",
    body,
    tag: `dev-anywhere-session-idle:${selectedProxyId ?? "unknown"}:${previous.sessionId}:${nextLastActive}`,
    url,
  });
}
