import { type ReactNode, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

export function ExpandablePanel({
  id,
  open,
  className,
  onEscape,
  children,
}: {
  id: string;
  open: boolean;
  className: string;
  onEscape?: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || !onEscape) return;
    // Radix dialogs handle Escape during document capture. Give the focused editor first refusal.
    function handleEscape(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        !(event.target instanceof Node) ||
        !panel.current?.contains(event.target)
      )
        return;
      event.stopPropagation();
      if (event.isComposing) return;
      event.preventDefault();
      onEscape?.();
    }
    window.addEventListener("keydown", handleEscape, true);
    return () => window.removeEventListener("keydown", handleEscape, true);
  }, [open, onEscape]);

  return (
    <div
      ref={panel}
      id={id}
      inert={!open}
      aria-hidden={!open}
      className={cn(
        "grid transition-[grid-template-rows] duration-200 ease-in-out motion-reduce:transition-none",
        open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
      )}
    >
      <div className="flex min-h-0 flex-col justify-end overflow-hidden">
        <div className={cn("shrink-0", className)}>{children}</div>
      </div>
    </div>
  );
}
