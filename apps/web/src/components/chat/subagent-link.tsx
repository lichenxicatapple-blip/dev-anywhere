import { useNavigate } from "react-router";
import { useShallow } from "zustand/react/shallow";
import type { SessionInfo } from "@dev-anywhere/shared";
import { useMediaQuery } from "@/hooks/use-media-query";
import { isLocalChild } from "@/lib/active-session-list";
import { openRelatedSession } from "@/services/proxy-navigation";
import { useAppStore } from "@/stores/app-store";
import { useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";

export function SubagentLink({ session }: { session: SessionInfo }) {
  const navigate = useNavigate();
  const proxyId = useAppStore((s) => s.selectedProxyId);
  const available = useAppStore((s) => s.connected && s.proxyOnline && !s.proxySwitchTarget);
  const collapsed = useAppStore((s) => s.sidebarCollapsed);
  const desktop = useMediaQuery("(min-width: 768px)");
  const local = useSessionStore(
    useShallow((s) =>
      s.sessions
        .filter(isLocalChild)
        .filter(
          (child) =>
            child.parentProxyId === proxyId &&
            child.parentSessionId === session.sessionId &&
            child.state !== "terminated",
        ),
    ),
  );
  const pending = useChatStore(
    useShallow((s) =>
      local.filter((child) =>
        s.bySessionId[child.sessionId]?.pendingApprovals.some((a) => a.status === "pending"),
      ),
    ),
  );
  const remote = useSessionStore((s) => s.remoteSubagents);
  if (!proxyId) return null;
  if (isLocalChild(session)) {
    return (
      <button
        type="button"
        data-slot="subagent-parent-link"
        className="block max-w-full truncate rounded-sm text-xs leading-5 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        disabled={!available}
        onClick={() =>
          void openRelatedSession(
            navigate,
            session.parentProxyId ?? proxyId,
            session.parentSessionId,
            session.parentMode ?? "json",
          )
        }
      >
        ↳ {session.parentName || session.parentSessionId.slice(0, 8)}
      </button>
    );
  }
  if ((desktop && !collapsed) || !available) return null;
  const waiting = [
    ...local.filter((c) => c.state === "waiting_approval" || pending.includes(c)),
    ...remote.filter(
      (c) =>
        c.parentSessionId === session.sessionId &&
        c.proxyOnline &&
        !c.closing &&
        c.state === "waiting_approval",
    ),
  ].sort((a, b) => (a.approvalSince ?? Infinity) - (b.approvalSince ?? Infinity));
  const first = waiting[0];
  if (!first) return null;
  return (
    <button
      type="button"
      data-slot="subagent-approval-link"
      className="block max-w-full truncate rounded-sm text-xs leading-5 text-[var(--color-status-warning)] hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() =>
        void openRelatedSession(
          navigate,
          "proxyId" in first ? first.proxyId : proxyId,
          first.sessionId,
          "json",
          "proxyName" in first ? first.proxyName : undefined,
        )
      }
    >
      {waiting.length === 1 ? "子会话待审批" : `${waiting.length} 个子会话待审批`}
    </button>
  );
}
