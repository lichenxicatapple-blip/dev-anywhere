import { Fragment, useEffect, useRef, useState } from "react";
import { ChevronRight, Folder, FolderOpen, MoreHorizontal, Pin } from "lucide-react";
import type {
  ActiveSessionLayout,
  ActiveSessionLayoutChange,
  SessionInfo,
  RemoteSubagent,
} from "@dev-anywhere/shared";
import { Button } from "@/components/ui/button";
import { CollapsibleSection } from "@/components/ui/collapsible-section";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuPortal,
  DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import { relayClientRef } from "@/hooks/use-relay-setup";
import {
  groupAttention,
  newSessionGroupName,
  projectActiveSessions,
} from "@/lib/active-session-list";
import { createClientUuid } from "@/lib/client-operation-id";
import { cn } from "@/lib/utils";
import { submitSessionLayoutChange } from "@/services/session-layout";
import { useAppStore } from "@/stores/app-store";
import { useSessionStore } from "@/stores/session-store";
import { useSidebarSections } from "@/stores/sidebar-sections";
import { SessionRow, SessionStateDot } from "./session-row";
import { SessionSectionHeading } from "./session-section-heading";
import { useSessionLayoutDrag } from "./use-session-layout-drag";

type Group = ActiveSessionLayout["groups"][number];
type Destination = Extract<ActiveSessionLayoutChange, { kind: "move_session" }>["destination"];

function submit(change: ActiveSessionLayoutChange) {
  submitSessionLayoutChange(relayClientRef, change);
}

function OrganizeMenu({
  sessionId,
  pinned,
  groupId,
  groups,
  onCreate,
}: {
  sessionId: string;
  pinned: boolean;
  groupId?: string;
  groups: Group[];
  onCreate: () => void;
}) {
  const move = (destination: Destination) =>
    submit({ kind: "move_session", sessionId, destination });
  const targets = groups.filter((group) => group.groupId !== groupId);
  return (
    <>
      <DropdownMenuItem onSelect={() => move({ kind: pinned ? "top" : "pinned", side: "before" })}>
        {pinned ? "取消置顶" : "置顶"}
      </DropdownMenuItem>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={!targets.length}>移至分组</DropdownMenuSubTrigger>
        <DropdownMenuPortal>
          <DropdownMenuSubContent className="max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto">
            {targets.map((group) => (
              <DropdownMenuItem
                key={group.groupId}
                onSelect={() => move({ kind: "group", groupId: group.groupId, side: "after" })}
              >
                <span className="max-w-48 truncate">{group.name}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuPortal>
      </DropdownMenuSub>
      {groupId && (
        <DropdownMenuItem onSelect={() => move({ kind: "top", side: "before" })}>
          移出分组
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onSelect={onCreate}>新建分组</DropdownMenuItem>
    </>
  );
}

function GroupTitle({
  group,
  members,
  pinned,
  collapsed,
  onToggle,
  editing,
  onEdit,
}: {
  group: Group;
  members: ReadonlyArray<Pick<SessionInfo, "state">>;
  pinned: boolean;
  collapsed: boolean;
  onToggle: () => void;
  editing: boolean;
  onEdit: (value: boolean) => void;
}) {
  const { groupId, name } = group;
  const attention = collapsed && groupAttention(members);
  const menuOpenedByPointerRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const baselineNameRef = useRef(name);
  const dirtyRef = useRef(false);
  const cancelledRef = useRef(false);

  useEffect(() => {
    if (!editing) return;
    baselineNameRef.current = name;
    dirtyRef.current = false;
    cancelledRef.current = false;
    // Only reset baseline when entering edit mode; remote renames while editing are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  useEffect(() => {
    if (!editing || dirtyRef.current) return;
    baselineNameRef.current = name;
    if (inputRef.current && inputRef.current.value !== name) {
      inputRef.current.value = name;
      inputRef.current.select();
    }
  }, [editing, name]);

  if (editing)
    return (
      <div className="bg-muted/70 px-2 py-1 dark:bg-secondary">
        <input
          ref={inputRef}
          type="text"
          enterKeyHint="done"
          data-slot="session-group-name"
          aria-label="分组名称"
          className="w-full min-w-0 select-text rounded-sm border border-input bg-transparent px-2 py-1 text-base outline-none focus-visible:ring-1 focus-visible:ring-ring md:text-sm"
          autoFocus
          defaultValue={name}
          maxLength={64}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            dirtyRef.current = event.currentTarget.value !== baselineNameRef.current;
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape" || event.key === "Enter") {
              event.stopPropagation();
              event.preventDefault();
              if (event.key === "Escape") {
                cancelledRef.current = true;
                dirtyRef.current = false;
                event.currentTarget.value = name;
              }
              event.currentTarget.blur();
            }
          }}
          onBlur={(event) => {
            const next = event.currentTarget.value.trim();
            const shouldCommit = !cancelledRef.current && dirtyRef.current;
            cancelledRef.current = false;
            dirtyRef.current = false;
            onEdit(false);
            if (shouldCommit && next && next !== name) {
              submit({ kind: "rename_group", groupId, name: next });
            }
          }}
        />
      </div>
    );
  const FolderIcon = collapsed ? Folder : FolderOpen;
  return (
    <div
      className="relative bg-muted/70 dark:bg-secondary"
      data-layout-row="group"
      data-layout-group={groupId}
      data-layout-pinned={pinned ? "true" : undefined}
    >
      <button
        type="button"
        data-slot="session-group-toggle"
        aria-expanded={!collapsed}
        onClick={onToggle}
        className="flex min-h-11 w-full min-w-0 items-center gap-1.5 py-2 pl-2 pr-11 text-left text-sm text-foreground outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:min-h-9 md:pr-8"
      >
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
            !collapsed && "rotate-90",
          )}
        />
        <FolderIcon
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 stroke-[1.7] transition-colors",
            collapsed
              ? "fill-muted-foreground/20 text-muted-foreground"
              : "fill-primary/20 text-primary",
          )}
        />
        <span data-layout-label="" className="min-w-0 flex-1 truncate font-medium" title={name}>
          {name}
        </span>
        {pinned && <Pin className="size-3.5 shrink-0 text-primary/90" aria-label="已置顶" />}
        {attention && <SessionStateDot state={attention} />}
        <span className="min-w-5 shrink-0 rounded-full bg-foreground/[0.08] px-1.5 text-center text-[11px] font-medium leading-4 tabular-nums text-foreground/70">
          {group.sessionIds.length}
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className="group/gmenu absolute top-1/2 right-0 size-11 -translate-y-1/2 justify-end pr-px text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:border-transparent focus-visible:ring-0 dark:hover:bg-transparent md:right-px md:h-6 md:w-7 md:justify-center md:p-0"
            aria-label="分组操作"
            data-slot="session-group-menu-trigger"
            onPointerDown={() => {
              menuOpenedByPointerRef.current = true;
            }}
            onKeyDown={() => {
              menuOpenedByPointerRef.current = false;
            }}
          >
            <span className="inline-flex h-6 w-7 items-center justify-center rounded-md transition-colors group-focus-visible/gmenu:ring-2 group-focus-visible/gmenu:ring-ring/75 md:group-hover/gmenu:bg-accent md:dark:group-hover/gmenu:bg-accent/50">
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          data-slot="session-group-menu"
          onCloseAutoFocus={(event) => {
            if (
              menuOpenedByPointerRef.current ||
              document.activeElement?.matches('[data-slot="session-group-name"]')
            ) {
              menuOpenedByPointerRef.current = false;
              event.preventDefault();
            }
          }}
        >
          <DropdownMenuItem
            onSelect={() =>
              submit({
                kind: "move_group",
                groupId,
                destination: { kind: pinned ? "top" : "pinned", side: "before" },
              })
            }
          >
            {pinned ? "取消置顶" : "置顶"}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onEdit(true)}>重命名</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => submit({ kind: "dissolve_group", groupId })}>
            解散分组
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export function ActiveSessionList({
  sessions,
  activeSessionId,
  now,
  onOpen,
  onRename,
  onTerminate,
}: {
  sessions: SessionInfo[];
  activeSessionId: string | null;
  now: number;
  onOpen: (id: string, mode: SessionInfo["mode"], remote?: RemoteSubagent) => void;
  onRename: (session: SessionInfo) => void;
  onTerminate: (session: SessionInfo | RemoteSubagent) => void;
}) {
  const saved = useSessionStore((state) => state.sessionLayout);
  const edits = useSessionStore((state) => state.pendingLayoutChanges);
  const proxyId = useAppStore((state) => state.selectedProxyId);
  const { sections, toggleSection, setGroupCollapsed } = useSidebarSections(proxyId);
  const [editing, setEditing] = useState<string | null>(null);
  const remote = useSessionStore((state) => state.remoteSubagents);
  const [expandedParents, setExpandedParents] = useState<ReadonlySet<string>>(new Set());
  const { layout, pinned, pinnedGroups, byId, ungroupedIds, membership, branches, standalone } =
    projectActiveSessions(sessions, saved, edits, proxyId, remote);
  const urgent = (child: SessionInfo | RemoteSubagent) =>
    child.sessionId === activeSessionId ||
    child.state === "waiting_approval" ||
    child.state === "error";
  const reveal = new Set([...branches].filter(([, list]) => list.some(urgent)).map(([id]) => id));
  // Folding an automatically revealed path only dismisses this particular
  // selection/alert. Never overwrite the user's saved sidebar preferences.
  const attention = [...branches.values()].flat().concat(standalone).filter(urgent);
  const revealKey = JSON.stringify([
    proxyId,
    attention.map((child) => [
      child.sessionId,
      child.sessionId === activeSessionId,
      child.state,
      child.approvalSince,
    ]),
  ]);
  const [temporary, setTemporary] = useState<{ key: string; folded: Set<string> } | null>(null);
  if (temporary && temporary.key !== revealKey) setTemporary(null);
  function toggleTemporary(id: string) {
    const folded = new Set(temporary?.folded);
    if (!folded.delete(id)) folded.add(id);
    setTemporary({ key: revealKey, folded });
  }
  const revealActive = attention.length > 0;
  const activeOpen = revealActive ? !temporary?.folded.has("active") : sections.active;
  const count = byId.size + standalone.length;

  function childRow(child: SessionInfo | RemoteSubagent, branch?: "last" | "middle") {
    const remote = "relationId" in child;
    return (
      <SessionRow
        key={remote ? child.relationId : child.sessionId}
        branch={branch}
        session={child}
        now={now}
        selected={!remote && child.sessionId === activeSessionId}
        onClick={() =>
          remote ? onOpen(child.sessionId, "json", child) : onOpen(child.sessionId, child.mode)
        }
        onRename={remote ? undefined : () => onRename(child)}
        onTerminate={() => onTerminate(child)}
      />
    );
  }

  function createGroup(sessionId: string, withSessionId?: string) {
    const first = byId.get(sessionId);
    const other = withSessionId ? byId.get(withSessionId) : undefined;
    if (!first || (withSessionId && !other)) return;
    const groupId = createClientUuid();
    submit({
      kind: "create_group",
      groupId,
      name: newSessionGroupName(layout, first, other),
      sessionId,
      withSessionId,
    });
    setGroupCollapsed(groupId, false);
    setEditing(groupId);
  }
  const onPointerDown = useSessionLayoutDrag((action) => {
    if (action.kind === "merge") createGroup(action.sessionId, action.withSessionId);
    else submit(action);
  });

  function row(id: string) {
    const session = byId.get(id)!;
    const groupId = membership.get(id);
    const placement = {
      pinned: pinned.has(id),
      groupId,
      groupPinned: groupId ? pinnedGroups.has(groupId) : false,
    };
    const children = branches.get(id);
    const expanded = reveal.has(id)
      ? !temporary?.folded.has(`parent:${id}`)
      : expandedParents.has(id);
    const childAttention = !expanded && children ? groupAttention(children) : undefined;
    return (
      <Fragment key={`session:${id}`}>
        <SessionRow
          expander={
            children && (
              <button
                type="button"
                data-slot="subagent-toggle"
                data-subagent="toggle"
                aria-label={`${expanded ? "收起" : "展开"} ${children.length} 个子会话`}
                aria-expanded={expanded}
                className={cn(
                  "group/subtoggle -mb-2 inline-flex min-h-11 min-w-11 shrink-0 items-end justify-end self-end pb-1.5 text-xs tabular-nums text-muted-foreground outline-none focus-visible:ring-0 md:-mb-0.5 md:mr-7 md:h-6 md:min-h-0 md:min-w-0 md:items-center md:pb-0",
                  groupId ? "mr-9" : "mr-8",
                )}
                onClick={() =>
                  reveal.has(id)
                    ? toggleTemporary(`parent:${id}`)
                    : setExpandedParents((current) => {
                        const next = new Set(current);
                        if (expanded) next.delete(id);
                        else next.add(id);
                        return next;
                      })
                }
              >
                <span className="inline-flex h-6 items-center justify-center gap-1 rounded-md px-1.5 transition-colors group-hover/subtoggle:bg-foreground/[0.06] group-hover/subtoggle:text-foreground group-focus-visible/subtoggle:ring-2 group-focus-visible/subtoggle:ring-ring/75">
                  {childAttention && <SessionStateDot state={childAttention} />}
                  {children.length}
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      "size-3.5 transition-transform motion-reduce:transition-none",
                      expanded && "rotate-90",
                    )}
                  />
                </span>
              </button>
            )
          }
          session={session}
          selected={id === activeSessionId}
          now={now}
          onClick={() => onOpen(id, session.mode)}
          onRename={() => onRename(session)}
          onTerminate={() => onTerminate(session)}
          organize={{
            ...placement,
            menu: (
              <OrganizeMenu
                {...placement}
                sessionId={id}
                groups={layout.groups}
                onCreate={() => createGroup(id)}
              />
            ),
          }}
        />
        {expanded &&
          children?.map((child, i) =>
            childRow(child, i === children.length - 1 ? "last" : "middle"),
          )}
      </Fragment>
    );
  }
  function renderGroup(group: Group) {
    const { groupId, sessionIds: ids } = group;
    const revealed = ids.some((id) => reveal.has(id));
    const folded = revealed
      ? !!temporary?.folded.has(`group:${groupId}`)
      : sections.collapsedGroups.includes(groupId);
    const groupPinned = pinnedGroups.has(groupId);
    return (
      <li
        key={`group:${groupId}`}
        data-layout-block=""
        data-layout-row="gap"
        data-layout-group={groupId}
        data-layout-pinned={groupPinned ? "true" : undefined}
        className="relative min-w-0 px-2 pb-1.5"
      >
        <div
          data-layout-card=""
          className="overflow-hidden rounded-[10px] border border-border/90 bg-card shadow-xs"
        >
          <GroupTitle
            group={group}
            members={ids.flatMap((id) => [byId.get(id)!, ...(branches.get(id) ?? [])])}
            pinned={groupPinned}
            collapsed={folded}
            editing={editing === groupId}
            onEdit={(edit) => setEditing(edit ? groupId : null)}
            onToggle={() =>
              revealed ? toggleTemporary(`group:${groupId}`) : setGroupCollapsed(groupId, !folded)
            }
          />
          <CollapsibleSection open={!folded}>
            <ul className="min-w-0 border-t border-border/80">{ids.map(row)}</ul>
          </CollapsibleSection>
        </div>
      </li>
    );
  }

  return (
    <div
      data-slot="active-session-list"
      className="w-full min-w-0 select-none"
      onPointerDown={onPointerDown}
      onDragStart={(event) => event.preventDefault()}
    >
      <SessionSectionHeading
        section="active"
        count={count}
        expanded={activeOpen}
        onToggle={() => (revealActive ? toggleTemporary("active") : toggleSection("active"))}
      />
      {count === 0 ? (
        <div className="px-4 py-3 text-sm text-muted-foreground/70" data-slot="active-empty">
          暂无活跃会话
        </div>
      ) : (
        <CollapsibleSection open={activeOpen}>
          <ul
            role="list"
            className={cn("flex w-full min-w-0 flex-col", layout.groups.length > 0 && "pt-1.5")}
          >
            {layout.groups.map(renderGroup)}
            {layout.groups.length > 0 && ungroupedIds.length + standalone.length > 0 && (
              <li
                data-slot="ungrouped-session-label"
                data-layout-row="divider"
                className="flex items-center gap-2 px-3 py-1 text-[11px] font-medium text-muted-foreground/85"
              >
                未分组会话
                <span className="min-w-0 flex-1 border-t border-border/60" aria-hidden="true" />
              </li>
            )}
            {ungroupedIds.map(row)}
            {standalone.map((session) => childRow(session))}
            <li data-layout-row="end" aria-hidden="true" className="h-2" />
          </ul>
        </CollapsibleSection>
      )}
    </div>
  );
}
