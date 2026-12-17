import { useEffect, useRef, useState } from "react";
import { ChevronRight, Folder, FolderOpen, MoreHorizontal, Pin } from "lucide-react";
import type {
  ActiveSessionLayout,
  ActiveSessionLayoutChange,
  SessionInfo,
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
import { useSessionStore } from "@/stores/session-store";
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
  groupPinned,
  groups,
  onCreate,
}: {
  sessionId: string;
  pinned: boolean;
  groupId?: string;
  groupPinned?: boolean;
  groups: Group[];
  onCreate: () => void;
}) {
  const move = (destination: Destination) =>
    submit({ kind: "move_session", sessionId, destination });
  const targets = groups.filter((group) => group.groupId !== groupId);
  return (
    <>
      <DropdownMenuItem
        onSelect={() =>
          move(pinned ? { kind: "top", side: "before" } : { kind: "pinned", side: "after" })
        }
      >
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
        <DropdownMenuItem
          onSelect={() =>
            move(
              groupPinned
                ? { kind: "top", side: "before" }
                : { kind: "top", anchor: { kind: "group", groupId }, side: "after" },
            )
          }
        >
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
  members: SessionInfo[];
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
      <div className="px-4 pt-2 pb-1">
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
      className="relative"
      data-layout-row="group"
      data-layout-group={groupId}
      data-layout-pinned={pinned ? "true" : undefined}
    >
      <button
        type="button"
        data-slot="session-group-toggle"
        aria-expanded={!collapsed}
        onClick={onToggle}
        className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left text-sm text-foreground/90 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:min-h-[36px]"
      >
        <FolderIcon
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 transition-colors",
            collapsed ? "text-muted-foreground" : "text-primary/85",
          )}
        />
        <span data-layout-label="" className="truncate font-medium" title={name}>
          {name}
        </span>
        {pinned && <Pin className="size-3.5 shrink-0 text-muted-foreground" aria-label="已置顶" />}
        <span className="min-w-3 flex-1 border-t border-border/70" aria-hidden="true" />
        {attention && <SessionStateDot state={attention} />}
        <span className="mr-11 text-xs tabular-nums text-muted-foreground md:mr-6">
          {group.sessionIds.length}
        </span>
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
            !collapsed && "rotate-90",
          )}
        />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className="group/gmenu absolute top-1/2 right-9 size-11 -translate-y-1/2 text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:border-transparent focus-visible:ring-0 dark:hover:bg-transparent md:size-6"
            aria-label="分组操作"
            data-slot="session-group-menu-trigger"
            onPointerDown={() => {
              menuOpenedByPointerRef.current = true;
            }}
            onKeyDown={() => {
              menuOpenedByPointerRef.current = false;
            }}
          >
            <span className="inline-flex size-6 items-center justify-center rounded-md transition-colors group-focus-visible/gmenu:ring-2 group-focus-visible/gmenu:ring-ring/75 md:group-hover/gmenu:bg-accent md:dark:group-hover/gmenu:bg-accent/50">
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
                destination: pinned
                  ? { kind: "top", side: "before" }
                  : { kind: "pinned", side: "after" },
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
  onOpen: (id: string, mode: SessionInfo["mode"]) => void;
  onRename: (session: SessionInfo) => void;
  onTerminate: (session: SessionInfo) => void;
}) {
  const saved = useSessionStore((state) => state.sessionLayout);
  const edits = useSessionStore((state) => state.pendingLayoutChanges);
  const [expanded, setExpanded] = useState(true);
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const [editing, setEditing] = useState<string | null>(null);
  const { layout, pinned, pinnedOrder, pinnedGroups, byId, groups, membership } =
    projectActiveSessions(sessions, saved, edits);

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
    return (
      <SessionRow
        key={`session:${id}`}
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
    );
  }
  function renderItem(item: ActiveSessionLayout["order"][number]) {
    if (item.kind === "session") return row(item.sessionId);
    const group = groups.get(item.groupId)!;
    const { groupId, sessionIds: ids } = group;
    const folded = collapsed.has(groupId);
    const groupPinned = pinnedGroups.has(groupId);
    return (
      <li key={`group:${groupId}`} data-layout-block="" className="relative min-w-0">
        <GroupTitle
          group={group}
          members={ids.map((id) => byId.get(id)!)}
          pinned={groupPinned}
          collapsed={folded}
          editing={editing === groupId}
          onEdit={(edit) => setEditing(edit ? groupId : null)}
          onToggle={() =>
            setCollapsed((prev) => {
              const next = new Set(prev);
              if (!next.delete(groupId)) next.add(groupId);
              return next;
            })
          }
        />
        <CollapsibleSection open={!folded}>
          <ul className="ml-[18px] min-w-0 border-l-2 border-border/80 pl-0.5">{ids.map(row)}</ul>
        </CollapsibleSection>
        <div
          aria-hidden="true"
          data-layout-row="gap"
          data-layout-group={groupId}
          data-layout-pinned={groupPinned ? "true" : undefined}
          className="h-1.5"
        />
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
        count={byId.size}
        expanded={expanded}
        onToggle={() => setExpanded((prev) => !prev)}
      />
      {byId.size === 0 ? (
        <div className="px-4 py-3 text-sm text-muted-foreground/70" data-slot="active-empty">
          暂无活跃会话
        </div>
      ) : (
        <CollapsibleSection open={expanded}>
          <ul role="list" className="flex w-full min-w-0 flex-col">
            {[...pinnedOrder, ...layout.order].map(renderItem)}
            <li data-layout-row="end" aria-hidden="true" className="h-2" />
          </ul>
        </CollapsibleSection>
      )}
    </div>
  );
}
