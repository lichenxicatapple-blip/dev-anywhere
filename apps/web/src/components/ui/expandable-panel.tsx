import { type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export function ExpandablePanel({
  id,
  open,
  className,
  onEscape,
  onExpanded,
  children,
}: {
  id: string;
  open: boolean;
  className: string;
  onEscape?: () => void;
  onExpanded?: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [settledOpen, setSettledOpen] = useState(open);

  useEffect(() => {
    if (!open) setSettledOpen(false);
  }, [open]);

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
      data-open={open ? "true" : "false"}
      style={{ opacity: open ? 1 : 0 }}
      onTransitionEnd={(event) => {
        if (open && event.target === event.currentTarget && event.propertyName === "opacity") {
          setSettledOpen(true);
          onExpanded?.();
        }
      }}
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-[220ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-opacity motion-reduce:duration-150",
        open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
      )}
    >
      <div
        className={cn(
          "flex min-h-0 flex-col justify-end",
          !open
            ? "overflow-hidden"
            : settledOpen
              ? "overflow-visible"
              : "overflow-visible [clip-path:inset(0_-6px_-6px_-6px)]",
        )}
      >
        <div
          className={cn(
            "shrink-0 transition-transform duration-[220ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transform-none motion-reduce:transition-none",
            open ? "translate-y-0" : "-translate-y-1",
            className,
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
