import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

const sections = {
  active: "活跃会话",
  terminal: "终端",
  preview: "预览",
  history: "全部会话",
} as const;

export function SessionSectionHeading({
  section,
  count,
  expanded,
  onToggle,
  id,
  action,
}: {
  section: keyof typeof sections;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  id?: string;
  action?: ReactNode;
}) {
  const label = sections[section];
  const canExpand = count > 0;
  return (
    <div className={cn("mt-3 flex w-full items-center first:mt-1")}>
      <h3 id={id} className="min-w-0 flex-1">
        <button
          type="button"
          data-slot={`${section}-section-header`}
          data-expanded={expanded}
          aria-expanded={canExpand ? expanded : undefined}
          disabled={!canExpand}
          onClick={onToggle}
          className="flex min-h-11 w-full items-center gap-1.5 rounded-[8px] px-3 text-left text-[13px] font-medium text-foreground/75 outline-none transition-colors enabled:pointer-fine:hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset md:min-h-8"
        >
          <span>{label}</span>
          {canExpand && (
            <>
              <span className="text-xs font-normal tabular-nums text-muted-foreground">
                {count}
              </span>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                  expanded && "rotate-90",
                )}
              />
            </>
          )}
        </button>
      </h3>
      {action && <div className="shrink-0 pr-3">{action}</div>}
    </div>
  );
}
