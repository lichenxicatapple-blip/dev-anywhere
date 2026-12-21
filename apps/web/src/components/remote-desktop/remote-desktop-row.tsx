import { useRemoteDesktopClient } from "./remote-desktop-binding";
import { useId, useRef } from "react";
import { Monitor, MoreHorizontal } from "lucide-react";
import { useMatch, useNavigate } from "react-router";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/toast";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";
import {
  selectRemoteDesktopSession,
  useRemoteDesktopStore,
  type RemoteDesktopStatus,
} from "@/stores/remote-desktop-store";

const STATUS_STYLE: Record<
  Exclude<RemoteDesktopStatus, "idle">,
  { dot: string; text: string; label: string }
> = {
  setup_required: {
    dot: "bg-[var(--color-status-warning)]",
    text: "text-[var(--color-status-warning)]",
    label: "待开启共享",
  },
  auth: {
    dot: "bg-[var(--color-status-warning)]",
    text: "text-[var(--color-status-warning)]",
    label: "等待验证",
  },
  connecting: {
    dot: "bg-[var(--color-status-working)] animate-pulse",
    text: "text-[var(--color-status-working)]",
    label: "连接中",
  },
  streaming: {
    dot: "bg-[var(--color-status-success)]",
    text: "text-[var(--color-status-success)]",
    label: "已连接",
  },
  paused: {
    dot: "bg-[var(--color-status-success)]/55 ring-1 ring-[var(--color-status-success)]/60",
    text: "text-muted-foreground",
    label: "后台保活",
  },
  reconnecting: {
    dot: "bg-[var(--color-status-warning)] animate-pulse",
    text: "text-[var(--color-status-warning)]",
    label: "重连中",
  },
  error: {
    dot: "bg-[var(--color-status-error)]",
    text: "text-[var(--color-status-error)]",
    label: "已中断",
  },
};

export function RemoteDesktopSection() {
  const headingId = useId();
  const navigate = useNavigate();
  const selected = Boolean(useMatch("/remote-desktop"));
  const selectedProxyId = useAppStore((s) => s.selectedProxyId);
  const selectedProxyName = useAppStore((s) => s.selectedProxyName);
  const session = useRemoteDesktopStore((s) => selectRemoteDesktopSession(s, selectedProxyId));
  const client = useRemoteDesktopClient();
  const disconnect = useRemoteDesktopStore((s) => s.disconnect);
  const menuOpenedByPointerRef = useRef(false);

  if (!selectedProxyId || !session) return null;

  const statusKey = session.status as Exclude<RemoteDesktopStatus, "idle">;
  const style = STATUS_STYLE[statusKey];
  const hostLabel = selectedProxyName ?? selectedProxyId;
  const transportLabel =
    session.status === "streaming" || session.status === "paused"
      ? session.transport === "p2p"
        ? "局域网直连"
        : "Relay 中继"
      : "屏幕共享";

  function handleOpen() {
    if (!selectedProxyId) return;
    navigate("/remote-desktop");
  }

  function handleDisconnect() {
    if (!selectedProxyId) return;
    if (client) client.disconnect();
    else disconnect(selectedProxyId);
    toast.info("已断开远程桌面连接", { duration: 1800 });
    if (selected) {
      navigate("/sessions");
    }
  }

  return (
    <section data-slot="remote-desktop-section" aria-labelledby={headingId}>
      <div className="mt-2 flex w-full items-center bg-[#688396]/12">
        <h3
          id={headingId}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-1.5 px-4 text-left text-sm font-semibold text-foreground md:min-h-8"
        >
          <span>远程桌面</span>
        </h3>
      </div>

      <ul role="list" className="flex w-full min-w-0 flex-col">
        <li
          className={cn(
            "relative flex min-h-[44px] w-full min-w-0 items-center px-4 py-2 transition-colors hover:bg-accent",
            selected && "dev-sidebar-active-row",
          )}
          data-slot="remote-desktop-row"
          data-status={session.status}
          data-selected={selected}
        >
          {selected ? (
            <span
              className="dev-sidebar-active-indicator absolute bottom-0 left-0 top-0 w-[2px]"
              aria-hidden="true"
            />
          ) : null}

          <button
            type="button"
            data-slot="remote-desktop-row-select"
            onClick={handleOpen}
            aria-pressed={selected}
            className="flex min-h-11 min-w-0 flex-1 flex-col justify-center gap-1 overflow-hidden rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
          >
            <span className="flex w-full min-w-0 items-center gap-1.5">
              <span
                className={cn("inline-block size-2 shrink-0 rounded-full", style.dot)}
                role="status"
                aria-label={`远程桌面状态：${style.label}`}
              />
              <span className="min-w-0 flex-1 truncate text-sm font-normal" title={hostLabel}>
                {hostLabel}
              </span>
            </span>
            <span className="flex h-5 w-full min-w-0 items-center gap-1 overflow-hidden pr-7 text-xs leading-5">
              <Monitor className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 truncate text-muted-foreground">{transportLabel}</span>
              <span className="shrink-0 text-muted-foreground/60" aria-hidden="true">
                ·
              </span>
              <span className={cn("shrink-0", style.text)}>{style.label}</span>
            </span>
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className="group/menu absolute bottom-0 right-0 size-11 shrink-0 items-end justify-end pb-1.5 pr-2.5 text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:border-transparent focus-visible:ring-0 dark:hover:bg-transparent md:bottom-1.5 md:right-2.5 md:h-6 md:w-7 md:items-center md:justify-center md:p-0"
                aria-label="远程桌面操作"
                data-slot="remote-desktop-row-menu-trigger"
                onPointerDown={() => {
                  menuOpenedByPointerRef.current = true;
                }}
                onKeyDown={() => {
                  menuOpenedByPointerRef.current = false;
                }}
                onClick={(event) => event.stopPropagation()}
              >
                <span className="inline-flex h-6 w-7 items-center justify-center rounded-md transition-colors group-focus-visible/menu:ring-2 group-focus-visible/menu:ring-ring/75 md:group-hover/menu:bg-accent md:dark:group-hover/menu:bg-accent/50">
                  <MoreHorizontal className="size-4" aria-hidden="true" />
                </span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              data-slot="remote-desktop-row-menu"
              onCloseAutoFocus={(event) => {
                if (menuOpenedByPointerRef.current) {
                  menuOpenedByPointerRef.current = false;
                  event.preventDefault();
                }
              }}
            >
              <DropdownMenuItem
                variant="destructive"
                data-slot="remote-desktop-row-disconnect-item"
                onSelect={(event) => {
                  event.stopPropagation();
                  handleDisconnect();
                }}
              >
                断开连接
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </li>
      </ul>
    </section>
  );
}
