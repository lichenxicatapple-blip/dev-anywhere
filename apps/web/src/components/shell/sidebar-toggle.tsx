import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";

function SidebarArrows({ expand }: { expand: boolean }) {
  return (
    <svg
      viewBox="0 0 20 20"
      className="dev-sidebar-arrows size-4"
      data-direction={expand ? "expand" : "collapse"}
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <g transform={expand ? undefined : "rotate(180 10 10)"}>
        <path d="M5 5.5 9.5 10 5 14.5" strokeOpacity="0.45" />
        <path d="M11 5.5 15.5 10 11 14.5" strokeOpacity="1" />
      </g>
    </svg>
  );
}

export function SidebarToggle({ placement }: { placement: "sidebar" | "header" | "corner" }) {
  const collapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggle = useAppStore((s) => s.toggleSidebarCollapsed);
  const expand = placement !== "sidebar";
  if (expand && !collapsed) return null;
  const label = expand ? "展开侧边栏" : "收起侧边栏";
  return (
    <Tooltip delayDuration={500}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-slot={expand ? "sidebar-expand-trigger" : "sidebar-collapse-trigger"}
          onClick={toggle}
          className={cn(
            "dev-sidebar-toggle group hidden size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:inline-flex",
            expand && "dev-sidebar-expand-trigger",
            placement === "corner" && "absolute left-4 top-[calc(env(safe-area-inset-top)+0.5rem)]",
          )}
        >
          <SidebarArrows expand={expand} />
        </button>
      </TooltipTrigger>
      <TooltipContent
        side={expand ? "bottom" : "top"}
        sideOffset={8}
        hideArrow
        className="border border-border/80 bg-card/95 px-2.5 py-1 text-muted-foreground shadow-sm backdrop-blur"
      >
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
