import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

const sections = {
  active: { label: "活跃会话", tint: "bg-[#7089a6]/12" },
  terminal: { label: "终端", tint: "bg-[#548c80]/12" },
  preview: { label: "预览", tint: "bg-[#9983aa]/12" },
  history: { label: "全部会话", tint: "bg-[#a28d68]/12" },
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
  const { label, tint } = sections[section];
  const canExpand = count > 0;
  return (
    <div className={cn("mt-2 flex w-full items-center", tint)}>
      <h3 id={id} className="min-w-0 flex-1">
        <button
          type="button"
          data-slot={`${section}-section-header`}
          data-expanded={expanded}
          aria-expanded={canExpand ? expanded : undefined}
          disabled={!canExpand}
          onClick={onToggle}
          className="flex min-h-11 w-full items-center gap-1.5 px-4 text-left text-sm font-semibold text-foreground outline-none transition-colors enabled:hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset md:min-h-8"
        >
          <span>{label}</span>
          {canExpand && (
            <>
              <span className="font-normal tabular-nums text-foreground/70">· {count}</span>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0 text-foreground/70 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                  expanded && "rotate-90",
                )}
              />
            </>
          )}
        </button>
      </h3>
      {action && <div className="shrink-0 pr-4">{action}</div>}
    </div>
  );
}
